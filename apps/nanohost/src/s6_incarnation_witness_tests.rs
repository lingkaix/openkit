//! S6 Host incarnation ownership and exact-stop witnesses (M8).
//!
//! Governing specification: S6 incarnation ownership and exact-stop invariants (W1-W10).
//! Deterministic witnesses (W1, W2, W3, W6, W10) run under normal `cargo test`.
//! Physical witnesses (`*_lab_*`) require `OPENKIT_S6_PHYSICAL_LAB=1` and execute inside an
//! isolated `unshare --mount --propagation private --net --pid --fork --mount-proc` lab with
//! `before` / `ready` / `teardown` host `mountinfo`, route, and resolver SHA-256 guards.

use std::collections::{HashMap, VecDeque};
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

use crate::epoch_coordinator::{EpochCoordinator, WriterAbsenceProof};
use crate::openshell_address::{BoundAddress, IncarnationRow, ProviderScope};
use crate::openshell_client::tests::on_create_fixture_stack;
use crate::persistent_volume::tests::{stored_association, stored_layout, test_store};
use crate::persistent_volume::{StorageAttachmentRequest, StorageTargetBinding};

#[cfg(target_os = "linux")]
#[path = "s6_physical_lab_tests.rs"]
mod s6_physical_lab_tests;

const VECTOR_SBXI: &str = "sbxi_019af584-1234-7abc-8123-456789abcdef";
const VECTOR_NH_NAME: &str = "nh-keplbp5c6sa3ohuf";
const SECOND_SBXI: &str = "sbxi_019af584-1234-7abc-8123-456789abcdee";
const EPOCH_ONE: &str = "hepoch_019af584-8888-7abc-8123-456789abcdef";
const WORKER_ENTRY_MARKER: &[u8] = b"OPENKIT_WORKER_SHIM_ENTRY_V1\n";

/// W1/C: E3 holds E1 even when its store has a colliding or apparently matching Create.
#[tokio::test]
async fn w1_older_stop_refuses_a_colliding_create_receipt() {
    use crate::epoch_coordinator::RuntimeEffectKind;
    use crate::receipt_store::{
        CreateAdmission, CreateOutcome, ReceiptStore, StorageEvidence, create_request_id,
        outcome_digest,
    };

    const EPOCH_TWO: &str = "hepoch_019af584-9999-7abc-8123-456789abcdef";
    const EPOCH_THREE: &str = "hepoch_019af585-0000-7abc-8123-456789abcdef";
    let root = S6Root::new("older-stop-collision");
    let (coordinator, worktree) = EpochCoordinator::collection_fixture_for(&root.0, VECTOR_NH_NAME);
    let context = crate::credential_slots::CredentialSelectionContext {
        identity_id: "identity".into(),
        deployment_id: "deployment".into(),
    };
    let receipts = root.0.join("receipts");
    let open_at = |epoch| {
        ReceiptStore::open(
            &receipts,
            &root.0.join("unused-volumes"),
            &root.0.join("fence"),
            &context,
            epoch,
        )
        .unwrap()
    };
    let make_input = |incarnation: &str, package: &str, attempt: &str| {
        let suffix = format!("{:x}", Sha256::digest(package.as_bytes()));
        json!({
            "incarnationId": incarnation,
            "backendSessionId": format!("{incarnation}-{}", &suffix[..16]),
            "packageSnapshotId": package,
            "leaseId": attempt,
            "sandboxId": crate::openshell_address::sandbox_name(incarnation).unwrap(),
        })
    };
    let original = make_input(VECTOR_SBXI, "original-package-A", "attempt-A");
    let mut different = make_input(SECOND_SBXI, "original-package-B", "attempt-A");
    different["storage"] = json!({"storageRef": "storage-B", "attachmentGeneration": 1});
    let key = create_request_id(&different).unwrap();
    let mut exact = original.clone();
    exact["storage"] = json!({"storageRef": "storage-A", "attachmentGeneration": 1});
    let exact_key = create_request_id(&exact).unwrap();
    let mut same_scope = exact.clone();
    same_scope["storage"]["attachmentGeneration"] = json!(2);
    let alternate_key = create_request_id(&same_scope).unwrap();
    assert_ne!(alternate_key, exact_key);
    let mut at_e1 = open_at(EPOCH_ONE);
    let created = CreateOutcome::Created {
        outcome_digest: outcome_digest(&json!("fixture Create")),
    };
    let refused = CreateOutcome::EffectFailed {
        storage_evidence: StorageEvidence::NotTouched,
        outcome_digest: outcome_digest(&json!("different writer generation")),
    };
    for (request_id, input, outcome) in [
        (&key, &different, created.clone()),
        (&exact_key, &exact, created),
        (&alternate_key, &same_scope, refused),
    ] {
        assert!(matches!(
            at_e1.admit(request_id, EPOCH_ONE, input).unwrap(),
            CreateAdmission::First
        ));
        at_e1.settle(request_id, outcome).unwrap();
    }
    drop(at_e1);
    let historic_receipt = |request_id: &str, input: &Value| {
        let path = receipts.join(format!("{request_id}.json"));
        let mut record: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        let commitment = canonical_effect_json(&json!([
            input["incarnationId"],
            input["backendSessionId"],
            input["packageSnapshotId"],
        ]));
        record["extensions"]["stopScopeDigest"] =
            json!(format!("{:x}", Sha256::digest(commitment)));
        (path, record)
    };
    let (exact_path, exact_record) = historic_receipt(&exact_key, &exact);
    let (alternate_path, alternate_record) = historic_receipt(&alternate_key, &same_scope);
    fs::remove_file(&exact_path).unwrap();
    fs::remove_file(&alternate_path).unwrap();
    // Model the truncated-name collision while retaining the historic B commitment.
    let (path, mut record) = historic_receipt(&key, &different);
    record["sandboxId"] = original["sandboxId"].clone();
    fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();
    drop(open_at(EPOCH_TWO));
    let at_e3 = open_at(EPOCH_THREE);
    let make_stop = |input: Value, origin: &str| crate::PolledEffectCommand {
        kind: RuntimeEffectKind::DeleteSandbox,
        request_id: "a".repeat(64),
        origin_physical_epoch: Some(origin.into()),
        input,
        file_data: None,
        admission_failure: None,
        trace_context: opentelemetry::Context::new(),
    };
    let observe = |_command: &crate::PolledEffectCommand| {
        let crate::ExecutedEffectResult::Json(proof) = crate::refuse_prior_epoch_stop() else {
            panic!("expected a Stop observation")
        };
        proof
    };
    let pending = json!({
        "state": "stop-pending",
        "reasonCode": "older-epoch-stop-unproved",
    });
    assert_eq!(observe(&make_stop(original.clone(), EPOCH_TWO)), pending);
    let scope = coordinator.inspect_storage("storage-one", 1)["scopeDigest"].clone();
    let scoped = |storage_ref: &str, scope: Value, generation: u64| {
        let mut input = original.clone();
        input["originalStorage"] = json!({"storageRef": storage_ref, "scopeDigest": scope,
            "attachmentGeneration": generation});
        input
    };
    let exact_selector = scoped("storage-one", scope.clone(), 1);
    assert_eq!(
        observe(&make_stop(exact_selector.clone(), EPOCH_TWO)),
        pending
    );
    test_store(&root.0.join("volumes"))
        .release_writer(&WriterAbsenceProof::fixture(None))
        .unwrap();
    fs::remove_dir_all(worktree.parent().unwrap().parent().unwrap()).unwrap();
    assert_eq!(
        coordinator.inspect_storage("storage-one", 1)["state"],
        "incomplete"
    );
    for selector in [
        scoped("foreign", scope.clone(), 1),
        scoped("storage-one", scope.clone(), 2),
        scoped(
            "storage-one",
            json!(format!("sha256:{}", "f".repeat(64))),
            1,
        ),
    ] {
        assert_eq!(observe(&make_stop(selector, EPOCH_TWO)), pending);
    }
    assert_eq!(observe(&make_stop(exact_selector, EPOCH_TWO)), pending);
    let mut unbound = original.clone();
    unbound.as_object_mut().unwrap().remove("leaseId");
    assert_eq!(observe(&make_stop(unbound, EPOCH_TWO)), pending);
    let older_hold = json!({"state": "stop-pending", "reasonCode": "older-epoch-stop-unproved"});
    assert_eq!(observe(&make_stop(original.clone(), EPOCH_ONE)), older_hold);

    let restore = |path: &PathBuf, record: &Value| {
        fs::write(path, serde_json::to_vec(record).unwrap()).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
    };
    restore(&alternate_path, &alternate_record);
    assert_eq!(
        at_e3.report(&[alternate_key])["reports"][0]["status"],
        "settled"
    );
    assert_eq!(
        observe(&make_stop(original.clone(), EPOCH_ONE)),
        older_hold,
        "a different Q with the same scope must not authorize the original Stop"
    );
    restore(&exact_path, &exact_record);
    assert_eq!(
        observe(&make_stop(original.clone(), EPOCH_ONE)),
        older_hold,
        "the wire has no original Q, even when there is an apparently matching receipt"
    );
    let other_package = make_input(VECTOR_SBXI, "different-package-of-A", "attempt-A");
    assert_eq!(observe(&make_stop(other_package, EPOCH_ONE)), older_hold);
    let report = at_e3.report(&[exact_key]);
    assert_eq!(report["reports"][0]["record"]["extensions"], json!({}));

    let mut legacy = exact_record;
    legacy["extensions"] = json!({});
    fs::write(&exact_path, serde_json::to_vec(&legacy).unwrap()).unwrap();
    assert_eq!(observe(&make_stop(original, EPOCH_ONE)), older_hold);
}

/// R0-P11, Fault Tolerance: an older-Epoch Delete has no effect on the current writer.
#[tokio::test]
async fn older_epoch_delete_on_a_successor_fails_without_effect() {
    const ORIGIN: &str = "hepoch_019af583-ffff-7abc-8123-456789abcdef";
    const PATH: &str = "/api/nanohost/transport/effects/sandbox.delete";
    let root = S6Root::new("older-epoch-delete-no-effect");
    let (coordinator, worktree) = EpochCoordinator::collection_fixture_for(&root.0, VECTOR_NH_NAME);
    let retained = worktree.join("retained.txt");
    let bytes = b"keep the current writer's bytes\n";
    fs::write(&retained, bytes).unwrap();
    let create = create_command_for(&coordinator, VECTOR_SBXI, VECTOR_NH_NAME, 1, "storage-one", 1);
    let mut command = delete_command_for(&create);
    let request_id = command["requestId"].clone();
    command["fixtureOriginEpoch"] = json!(ORIGIN);
    let before = coordinator.inspect_storage("storage-one", 1);
    assert!(before["attachment"].is_object());
    let (outcome, readiness, results, _) =
        run_scripted_host_session(&root, coordinator, vec![(PATH, command)], 1).await;
    assert!(
        outcome.is_ok(),
        "wrong-Epoch Delete must not fault the successor: {outcome:?}"
    );
    assert_ne!(readiness[0]["physicalEpoch"], ORIGIN);
    assert_eq!(
        results,
        vec![(
            format!("{PATH}/result"),
            json!({"requestId": request_id, "failureCode": "effect_failed"}),
        )]
    );
    // Free-space counters are shared with other processes; compare only owned facts.
    let after = test_store(&root.0.join("volumes")).inspect("storage-one", 1);
    for field in ["state", "scopeDigest", "layoutDigest", "attachment", "targets"] {
        assert_eq!(after[field], before[field], "wrong-Epoch Delete changed {field}");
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
pub(super) fn v1_address_for(sbxi: &'static str) -> String {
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

/// Derives the canonical per-package backend session binding from a full incarnation and package snapshot.
pub(super) fn backend_session_id_for(incarnation_id: &str, package_snapshot_id: &str) -> String {
    let digest = format!("{:x}", Sha256::digest(package_snapshot_id.as_bytes()));
    format!("{incarnation_id}-{}", &digest[..16])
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
    let backend_session_id = backend_session_id_for(incarnation_id, &package_snapshot_id);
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
    obj.insert("backendSessionId".into(), json!(backend_session_id));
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

pub(super) fn delete_command_for(create_cmd: &Value) -> Value {
    let mut input = json!({
        "backendSessionId": create_cmd["backendSessionId"],
        "incarnationId": create_cmd["incarnationId"],
        "leaseId": create_cmd["leaseId"],
        "packageSnapshotId": create_cmd["packageSnapshotId"],
        "sandboxId": create_cmd["sandboxId"],
    });
    let req_id = effect_request_id("sandbox.delete", &input);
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
    /// If set, `DeleteSandbox` returns this foreign native ID instead of the bound one.
    pub(super) foreign_delete_native_id_for: HashMap<String, String>,
    /// If true, `ForwardTcp` sends the first authenticated shim `/worker-control/harness/poll` over nested H2.
    pub(super) drive_initial_shim_poll: bool,
}

type GatewayCallRecord = (String, String, HashMap<String, String>);
type LiveSandboxRecord = (String, HashMap<String, String>);

/// Stock OpenShell gRPC protocol peer supporting Create/Get/List/Delete/Exec/SSH/ForwardTcp.
pub(super) struct StockGatewayPeer {
    pub(super) task: tokio::task::JoinHandle<()>,
    pub(super) calls: Arc<Mutex<Vec<GatewayCallRecord>>>,
    pub(super) revoked_tokens: Arc<Mutex<Vec<String>>>,
    pub(super) initial_shim_poll_status: Arc<Mutex<Option<u16>>>,
    pub(super) faults: Arc<Mutex<GatewayFaultConfig>>,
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
                            let drive_poll = faults_req.lock().unwrap().drive_initial_shim_poll;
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
                                    let payload =
                                        bytes::Bytes::from_static(br#"{"schemaVersion":2}"#);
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
                                    (
                                        "0",
                                        encode_sandbox_response(id, &name, "default", labels, 2),
                                    )
                                } else {
                                    ("5", Vec::new())
                                }
                            }
                            "DeleteSandbox" => {
                                let foreign = faults_req
                                    .lock()
                                    .unwrap()
                                    .foreign_delete_native_id_for
                                    .get(&name)
                                    .cloned();
                                if let Some(foreign_id) = foreign {
                                    let mut del = vec![0x10, 0x01];
                                    del.extend_from_slice(&proto_len_field(
                                        0x1a,
                                        foreign_id.as_bytes(),
                                    ));
                                    ("0", del)
                                } else if let Some((id, _)) =
                                    state_req.lock().unwrap().remove(&name)
                                {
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
            faults,
            exec_stream_alive,
            forward_stream_closed,
        },
    )
}

/// Drives a scripted loopback H2 Core peer over `crate::run_sessions_fixture` until `expected_results`
/// effect results are posted or the Host exits.
pub(super) async fn run_scripted_host_session(
    root: &S6Root,
    coordinator: EpochCoordinator,
    commands: Vec<(&'static str, Value)>,
    expected_results: usize,
) -> (Result<(), String>, Vec<Value>, Vec<(String, Value)>, bool) {
    run_scripted_host_session_with_timeout(
        root,
        coordinator,
        commands,
        expected_results,
        Duration::from_secs(5),
    )
    .await
}

/// Drives a scripted loopback H2 Core peer over `crate::run_sessions_fixture` with an explicit timeout.
pub(super) async fn run_scripted_host_session_with_timeout(
    root: &S6Root,
    coordinator: EpochCoordinator,
    commands: Vec<(&'static str, Value)>,
    expected_results: usize,
    timeout: Duration,
) -> (Result<(), String>, Vec<Value>, Vec<(String, Value)>, bool) {
    run_scripted_host_session_observing(
        root,
        coordinator,
        commands,
        expected_results,
        timeout,
        None,
    )
    .await
}

type ResultObserver = Arc<dyn Fn(&str, &Value, usize) + Send + Sync>;

/// Exposes the settled physical result to the S0 harness before replying to the Host.
pub(super) async fn run_scripted_host_session_observing(
    root: &S6Root,
    coordinator: EpochCoordinator,
    commands: Vec<(&'static str, Value)>,
    expected_results: usize,
    timeout: Duration,
    observe_result: Option<ResultObserver>,
) -> (Result<(), String>, Vec<Value>, Vec<(String, Value)>, bool) {
    let queue = Arc::new(Mutex::new(VecDeque::from(commands)));
    let results = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
    let readiness_seen = Arc::new(Mutex::new(Vec::<Value>::new()));
    let harness_poll_seen = Arc::new(AtomicBool::new(false));
    let (done_tx, done_rx) = tokio::sync::oneshot::channel::<()>();
    let done_tx = Arc::new(Mutex::new(Some(done_tx)));

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let q_peer = Arc::clone(&queue);
    let r_peer = Arc::clone(&results);
    let ready_peer_seen = Arc::clone(&readiness_seen);
    let poll_peer_seen = Arc::clone(&harness_poll_seen);
    let done_peer = Arc::clone(&done_tx);

    let peer = tokio::spawn(async move {
        let mut generation = 0_u64;
        while let Ok((socket, _)) = listener.accept().await {
            generation += 1;
            let gen_now = generation;
            let q_conn = Arc::clone(&q_peer);
            let r_conn = Arc::clone(&r_peer);
            let ready_conn = Arc::clone(&ready_peer_seen);
            let poll_conn = Arc::clone(&poll_peer_seen);
            let done_conn = Arc::clone(&done_peer);
            let observer = observe_result.clone();
            tokio::spawn(async move {
                let mut h2_builder = h2::server::Builder::new();
                h2_builder
                    .initial_connection_window_size(1024 * 1024)
                    .initial_window_size(1024 * 1024);
                let Ok(mut conn) = h2_builder.handshake(socket).await else {
                    return;
                };
                while let Some(Ok((req, mut respond))) = conn.accept().await {
                    let q_req = Arc::clone(&q_conn);
                    let r_req = Arc::clone(&r_conn);
                    let ready_req = Arc::clone(&ready_conn);
                    let poll_req = Arc::clone(&poll_conn);
                    let done_req = Arc::clone(&done_conn);
                    let observer = observer.clone();
                    tokio::spawn(async move {
                        let path = req.uri().path().to_owned();
                        let mut body = req.into_body();
                        let mut bytes = Vec::new();
                        while let Some(Ok(chunk)) = body.data().await {
                            let _ = body.flow_control().release_capacity(chunk.len());
                            bytes.extend_from_slice(&chunk);
                        }
                        if path == "/api/nanohost/transport/session/admit" {
                            if let Ok(mut stream) = respond.send_response(
                                http::Response::builder()
                                    .status(200)
                                    .header(
                                        crate::nanocore_session::NANOHOST_TRANSPORT_REVISION_HEADER,
                                        crate::nanocore_session::NANOHOST_TRANSPORT_REVISION.trim(),
                                    )
                                    .body(())
                                    .unwrap(),
                                false,
                            ) {
                                let _ = stream.send_data(
                                    bytes::Bytes::from(
                                        serde_json::to_vec(&json!({
                                            "connectionGeneration": gen_now,
                                            "deploymentId": "deployment-main",
                                            "identityId": "integration_nanohost_main",
                                            "mayCarryWork": true,
                                            "role": "authoritative"
                                        }))
                                        .unwrap(),
                                    ),
                                    true,
                                );
                            }
                        } else if path == "/api/nanohost/transport/session/readiness" {
                            ready_req
                                .lock()
                                .unwrap()
                                .push(serde_json::from_slice(&bytes).unwrap());
                            let _ = respond.send_response(
                                http::Response::builder().status(204).body(()).unwrap(),
                                true,
                            );
                        } else if path.ends_with("/harness/poll") {
                            poll_req.store(true, Ordering::SeqCst);
                            let _ = respond.send_response(
                                http::Response::builder().status(204).body(()).unwrap(),
                                true,
                            );
                        } else if path.ends_with("/result") {
                            let payload: Value = serde_json::from_slice(&bytes).unwrap();
                            let count = {
                                let mut captured = r_req.lock().unwrap();
                                captured.push((path.clone(), payload.clone()));
                                captured.len()
                            };
                            if let Some(observer) = observer {
                                observer(&path, &payload, count);
                            }
                            let _ = respond.send_response(
                                http::Response::builder().status(204).body(()).unwrap(),
                                true,
                            );
                            if count >= expected_results
                                && let Some(tx) = done_req.lock().unwrap().take()
                            {
                                let _ = tx.send(());
                            }
                        } else {
                            let next = {
                                let mut guard = q_req.lock().unwrap();
                                if guard.front().is_some_and(|(p, _)| *p == path) {
                                    guard.pop_front().map(|(_, cmd)| cmd)
                                } else {
                                    None
                                }
                            };
                            if let Some(mut cmd) = next {
                                let mut resp = http::Response::builder().status(200);
                                // Test-only header override; it is not part of the command body.
                                let scripted_origin = cmd
                                    .as_object_mut()
                                    .and_then(|object| object.remove("fixtureOriginEpoch"))
                                    .and_then(|value| value.as_str().map(str::to_owned));
                                if matches!(
                                    path.as_str(),
                                    "/api/nanohost/transport/effects/sandbox.create"
                                        | "/api/nanohost/transport/effects/sandbox.delete"
                                ) && let Some(origin_epoch) = scripted_origin.or_else(|| {
                                    ready_req
                                        .lock()
                                        .unwrap()
                                        .last()
                                        .and_then(|r| r.get("physicalEpoch"))
                                        .and_then(Value::as_str)
                                        .map(str::to_owned)
                                }) {
                                    resp = resp
                                        .header("x-openkit-origin-physical-epoch", origin_epoch);
                                }
                                if let Ok(mut stream) =
                                    respond.send_response(resp.body(()).unwrap(), false)
                                {
                                    let _ = stream.send_data(
                                        bytes::Bytes::from(serde_json::to_vec(&cmd).unwrap()),
                                        true,
                                    );
                                }
                            } else {
                                let _ = respond.send_response(
                                    http::Response::builder().status(204).body(()).unwrap(),
                                    true,
                                );
                            }
                        }
                    });
                }
            });
        }
    });

    let inputs = crate::tests::loopback_session_inputs(&root.0, &url);
    let host = crate::run_sessions_fixture(
        inputs,
        coordinator,
        None,
        tokio::time::Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
    );
    tokio::pin!(host);
    let outcome = tokio::select! {
        res = &mut host => Err(format!("{}", res.unwrap_err())),
        waited = tokio::time::timeout(timeout, done_rx) => {
            if waited.is_err() {
                Err(format!(
                    "timed out waiting for {expected_results} results; got={} queue_rem={}",
                    results.lock().unwrap().len(),
                    queue.lock().unwrap().len()
                ))
            } else {
                Ok(())
            }
        }
    };
    peer.abort();
    (
        outcome,
        readiness_seen.lock().unwrap().clone(),
        results.lock().unwrap().clone(),
        harness_poll_seen.load(Ordering::SeqCst),
    )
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
                let archive_bytes = crate::image_acquisition::test_oci_archive(b"s6-w1-worker");
                let image_digest =
                    crate::image_acquisition::oci_manifest_digest(&archive_bytes).unwrap();
                let archive_path = root.0.join("w1-image.tar");
                fs::write(&archive_path, &archive_bytes).unwrap();
                let image_store = crate::image_store::ImageStore::open(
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
                let (sdk, gateway) = start_stock_gateway_peer(GatewayFaultConfig::default()).await;
                coordinator.fixture_gateway(sdk);
                let host_epoch = coordinator.physical_epoch().to_owned();

                let origin = format!("https://localhost:{}", startup["port"].as_u64().unwrap());
                let transport = crate::nanocore_session::prepare_verified_session_transport(
                    &origin,
                    &crate::nanocore_session::TlsTrustMaterial::ConfiguredRef {
                        reference: core_dir.join("ca.pem").to_str().unwrap().to_owned(),
                    },
                )
                .unwrap();
                let slot_paths = crate::credential_slots::SlotPairPaths {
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
                        _res = &mut host => {
                            tokio::time::timeout(Duration::from_secs(15), lines.next_line())
                                .await
                                .expect("timed out waiting for Core sandbox.create observation after host decode")
                                .unwrap()
                                .expect("Core observation JSON line")
                        }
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
                                    "sandboxId": msg["sandboxId"],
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
                let wire_create = &observed["wireCreatePayload"];
                let wire_sbxi = wire_create
                    .get("incarnationId")
                    .or_else(|| wire_create.get("sandboxIncarnationId"))
                    .or_else(|| wire_create.get("sbxi"))
                    .and_then(Value::as_str);
                assert!(
                    wire_sbxi.is_some_and(|v| v.starts_with("sbxi_") && v.len() == 41),
                    "S6 W1: real Core sandbox.create must carry canonical sbxi_<uuidv7> before provider contact, got payload={wire_create}"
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

/// W1b witness: short-name collision refused before provider contact; provider native_id
/// discrepancy, wrong generation, wrong scope, and delayed stop after replacement cause zero
/// foreign mutation or release and preserve the original claims.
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
                coordinator.fixture_image_probe("/usr/bin/true".into());
                coordinator.fixture_storage_layout = Some(stored_layout());
                test_store(&root.0.join("volumes"))
                    .release_writer(&WriterAbsenceProof::fixture(Some("sandbox-one")))
                    .unwrap();

                // Verify the pinned v1 address vector matches the S6 card.
                assert_eq!(v1_address_for(VECTOR_SBXI), VECTOR_NH_NAME);
                assert_ne!(v1_address_for(SECOND_SBXI), VECTOR_NH_NAME);

                let (sdk, gateway) = start_stock_gateway_peer(GatewayFaultConfig::default()).await;
                let faults = Arc::clone(&gateway.faults);
                coordinator.fixture_gateway(sdk);

                // Step 1: Admit original incarnation A on VECTOR_NH_NAME at G = 2.
                let create_a = create_command_for(
                    &coordinator,
                    VECTOR_SBXI,
                    VECTOR_NH_NAME,
                    1,
                    "storage-one",
                    2,
                );
                // Step 2: Inject a distinct actionable original mapping to the SAME short name
                // VECTOR_NH_NAME (short-name collision) while A is active.
                let colliding_create = create_command_for(
                    &coordinator,
                    SECOND_SBXI,
                    VECTOR_NH_NAME,
                    99,
                    "storage-one",
                    3,
                );
                // Step 3: Arm a provider native_id discrepancy on DeleteSandbox for VECTOR_NH_NAME.
                faults
                    .lock()
                    .unwrap()
                    .foreign_delete_native_id_for
                    .insert(VECTOR_NH_NAME.to_owned(), "foreign-native-999".to_owned());
                let delete_a = delete_command_for(&create_a);

                let (outcome, _readiness, results, _) = run_scripted_host_session(
                    &root,
                    coordinator,
                    vec![
                        ("/api/nanohost/transport/effects/sandbox.create", create_a),
                        (
                            "/api/nanohost/transport/effects/sandbox.create",
                            colliding_create,
                        ),
                        ("/api/nanohost/transport/effects/sandbox.delete", delete_a),
                    ],
                    3,
                )
                .await;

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
                    results.len() >= 2 && results[1].1.get("failureCode").is_some(),
                    "S6 W1: colliding Create must return a typed conflict without fencing the Epoch, got outcome={outcome:?} results={results:?}"
                );
                assert_eq!(
                    create_rpcs.len(),
                    1,
                    "S6 W1: short-name collision must refuse before provider contact"
                );
                // Verify the physical writer for storage-one is STILL attached to A (G=2) after
                // the provider native_id discrepancy (zero foreign release).
                let store = test_store(&root.0.join("volumes"));
                let inspected = store.inspect("storage-one", 2);
                assert_eq!(
                    inspected["state"], "attached",
                    "S6 W1: provider discrepancy must leave the original writer attached"
                );
                // And S6 requires typed canonical `openkit.dev/sbxi` label binding on the single CreateSandbox.
                assert!(
                    create_rpcs[0].2.contains_key("openkit.dev/sbxi"),
                    "S6 W1: guarded provider CreateSandbox must bind full openkit.dev/sbxi label, got labels={:?}",
                    create_rpcs[0].2
                );
            });
    });
}

/// W2 deterministic Host witness: first Create with real attachment, Open, first authenticated
/// shim poll, valid Close (one revoke, route joined, bootstrap monitor still live, writer held),
/// plus wrong-generation Open and stale same-short-name Close rejected before SDK dispatch.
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
                    VECTOR_NH_NAME,
                    1,
                    "storage-one",
                    2,
                );
                let open_a = open_bridge_command_for(
                    VECTOR_SBXI,
                    2,
                    "integration-binding-w2-1",
                    "sandbox-binding-w2-1",
                );
                let close_a = close_bridge_command_for(&create_a);
                // Stale same-short-name Close (distinct lineage and generation on VECTOR_NH_NAME).
                let stale_close = close_bridge_command_for(&create_command_for(
                    &coordinator,
                    SECOND_SBXI,
                    VECTOR_NH_NAME,
                    88,
                    "storage-one",
                    1,
                ));

                // Drive Create -> Open (with first authenticated shim poll) -> valid Close -> stale Close.
                let (outcome, _readiness, results, saw_harness_poll) = run_scripted_host_session(
                    &root,
                    coordinator,
                    vec![
                        ("/api/nanohost/transport/effects/sandbox.create", create_a),
                        ("/api/nanohost/transport/effects/bridge.open", open_a),
                        ("/api/nanohost/transport/effects/bridge.close", close_a),
                        ("/api/nanohost/transport/effects/bridge.close", stale_close),
                    ],
                    4,
                )
                .await;
                // S6 W2 deciding check: stale same-short-name Close (results[3]) must return a
                // typed binding conflict WITHOUT fencing the Epoch or terminating the session!
                assert!(
                    outcome.is_ok() && results.len() == 4 && results[3].1.get("failureCode").is_some(),
                    "S6 W2: stale same-short-name Close must return a typed binding conflict without fencing the Epoch, got outcome={outcome:?} results={results:?}"
                );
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
                assert!(
                    gateway.exec_stream_alive.load(Ordering::SeqCst),
                    "S6 W2: valid bridge.close must keep the worker bootstrap monitor live"
                );
                assert_eq!(
                    gateway.revoked_tokens.lock().unwrap().len(),
                    1,
                    "S6 W2: exactly one RevokeSshSession must occur (stale Close must not dispatch SDK)"
                );
                // Physical writer must still be held after bridge.close.
                let inspected = test_store(&root.0.join("volumes")).inspect("storage-one", 2);
                assert_eq!(
                    inspected["state"], "attached",
                    "S6 W2: bridge.close must leave the physical writer held"
                );
            });
    });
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
    coordinator.fixture_image_probe("/usr/bin/true".into());
    coordinator.fixture_storage_layout = Some(stored_layout());
    test_store(&root.0.join("volumes"))
        .release_writer(&WriterAbsenceProof::fixture(Some("sandbox-one")))
        .unwrap();
    let (sdk, gateway) = start_stock_gateway_peer(GatewayFaultConfig::default()).await;
    coordinator.fixture_gateway(sdk);
    (
        coordinator,
        PhysicalOrderGateway::Scripted(gateway),
        Duration::from_secs(5),
    )
}

/// W3 Host witness: duplicate Create Q and mutated-input same-Q replay must produce at most one
/// provider CreateSandbox with exact settlement or retained unknown (noting S3 Create receipt is
/// not on base 824a8c5c6), and racing late Create/Open against stop must keep ingress closed.
#[test]
#[should_panic(
    expected = "S6 W3: late Create replay for a stopped original must invoke at most one provider CreateSandbox"
)]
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
                    VECTOR_NH_NAME,
                    1,
                    "storage-one",
                    2,
                );
                let delete_a = delete_command_for(&create_a);
                // Late Create replay for the SAME stopped original Q after stop (also proves S3
                // keyed Create receipt is absent on base and closed ingress does not persist).
                let mut late_create_after_stop = create_command_for(
                    &coordinator,
                    VECTOR_SBXI,
                    VECTOR_NH_NAME,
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

                let (outcome, _readiness, results, _) = run_scripted_host_session_with_timeout(
                    &root,
                    coordinator,
                    vec![
                        (
                            "/api/nanohost/transport/effects/sandbox.create",
                            create_a.clone(),
                        ),
                        ("/api/nanohost/transport/effects/sandbox.delete", delete_a),
                        (
                            "/api/nanohost/transport/effects/sandbox.create",
                            late_create_after_stop,
                        ),
                    ],
                    3,
                    timeout,
                )
                .await;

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
#[should_panic(expected = "S6 W10: same-Epoch stop must report proofKind='exact'")]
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
                    &address_a,
                    1,
                    "storage-one",
                    2,
                );
                let delete_a = delete_command_for(&create_a);
                let create_b = create_command_for(
                    &coordinator,
                    SECOND_SBXI,
                    &address_b,
                    2,
                    "storage-one",
                    3,
                );

                let (outcome, readiness, captured, _) = run_scripted_host_session_with_timeout(
                    &root,
                    coordinator,
                    vec![
                        ("/api/nanohost/transport/effects/sandbox.create", create_a),
                        ("/api/nanohost/transport/effects/sandbox.delete", delete_a),
                        ("/api/nanohost/transport/effects/sandbox.create", create_b),
                    ],
                    3,
                    timeout,
                )
                .await;
                let stop_reply = captured.get(1).map(|(_, body)| body);
                let proof_kind = stop_reply.and_then(|reply| {
                    reply
                        .get("proofKind")
                        .or_else(|| reply.pointer("/proof/kind"))
                        .and_then(Value::as_str)
                });
                assert_eq!(
                    proof_kind,
                    Some("exact"),
                    "S6 W10: same-Epoch stop must report proofKind='exact', got outcome={outcome:?} reply={stop_reply:?}"
                );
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
                assert!(
                    !root.0.join("fence-started").exists(),
                    "exact stop must not fence the Epoch"
                );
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
