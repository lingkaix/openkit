//! Host re-cut, half B. D2–D8 and Delta 1 O2. Synthetic input, local peers and real workers.
#![cfg(target_os = "linux")]

use crate::SessionControlLoop;
use crate::boundary_tests::create_receipt_witness_tests::{
    admit, next_exit, open_session, resident, sandbox_object, withdraw,
};
use crate::boundary_tests::release_recut_tests::Dispatch;
use crate::boundary_tests::session_test_peer::FixtureRoot;
use crate::contract::{FailureResidue, HostDesiredObject, HostObjectKind, HostObjectWant};
use crate::durable_store::{PersistentVolumeStore, tests::stored_layout};
use crate::epoch_runtime::EpochCoordinator;
use crate::exec_core::Clock;
use crate::exec_core::ControlAction;
use crate::exec_core::ExecutorOutcome;
use bytes::Bytes;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{fs, os::unix::fs::PermissionsExt, time::Duration};
use tokio::time::timeout;

const LIMIT: Duration = Duration::from_secs(8);
const ID: &str = EpochCoordinator::COLLECTION_FIXTURE_ID;

fn root(name: &str) -> FixtureRoot {
    let path = std::env::temp_dir().join(format!("host-b-{}-{name}", std::process::id()));
    fs::create_dir(&path).unwrap();
    FixtureRoot(path)
}

fn create_case(
    name: &str,
    matching_layout: bool,
) -> (
    FixtureRoot,
    EpochCoordinator,
    SessionControlLoop,
    HostDesiredObject,
) {
    let dir = root(name);
    let (host, _) = EpochCoordinator::collection_fixture(&dir.0);
    let mut session = open_session(&dir.0, &dir.0.join("receipts"), &host);
    let layout = stored_layout();
    let fixtures: Vec<Value> =
        serde_json::from_str(include_str!("core-effect-command-fixture.json")).unwrap();
    let mut input = fixtures
        .iter()
        .find(|f| f["kind"] == "sandbox.create")
        .unwrap()["command"]
        .clone();
    input.as_object_mut().unwrap().remove("requestId");
    input["storage"] = json!({
        "storageRef":"volume-new", "attachmentGeneration":1,
        "scopeDigest":format!("sha256:{}", "b".repeat(64)),
        "layoutDigest":if matching_layout {layout.layout_digest()} else {format!("sha256:{}", "d".repeat(64))},
        "targets":[{"target":"/workspace", "volumeRef":"volume-new-volume"}]
    });
    input["requestId"] = json!(crate::exec_core::create_request_id(&input).unwrap());
    let object = serde_json::from_value(sandbox_object(input, host.physical_epoch())).unwrap();
    session.sandbox_deps.fixture_storage_layout = Some(layout);
    (dir, host, session, object)
}

fn launch(
    session: &mut SessionControlLoop,
    object: HostDesiredObject,
) -> crate::boundary_tests::create_receipt_witness_tests::DispatchedAttempt {
    let (grant, loans) = admit(session, object);
    let observed =
        crate::boundary_tests::create_receipt_witness_tests::DispatchedAttempt::from(&grant);
    session
        .apply_control_actions(
            vec![ControlAction::SpawnAttempt { grant, loans }],
            None,
            None,
        )
        .unwrap();
    observed
}

#[tokio::test]
async fn create_refuses_wrong_storage_target_before_admission() {
    let (dir, _host, mut session, mut object) = create_case("target", true);
    // The hashed input still names volume-new. The kernel would lock a different volume.
    object.spec["storage"]["storageRef"] = json!("other-volume");
    let q = object.spec["createRequestId"].as_str().unwrap().to_owned();
    let before = fs::read_dir(dir.0.join("volumes")).unwrap().count();
    let now = session.clock.now();
    let actions =
        crate::boundary_tests::create_receipt_witness_tests::desired(&mut session, object, now);
    if actions
        .iter()
        .any(|a| matches!(a, ControlAction::SpawnAttempt { .. }))
    {
        session.apply_control_actions(actions, None, None).unwrap();
        let exit = timeout(LIMIT, next_exit(&mut session)).await.unwrap();
        let after = fs::read_dir(dir.0.join("volumes")).unwrap().count();
        assert_eq!(
            (dir.0.join(format!("receipts/{q}.json")).exists(), after),
            (false, before),
            "wrong target created a receipt or changed storage"
        );
        assert!(matches!(
            exit.outcome(),
            ExecutorOutcome::Failed {
                residue: FailureResidue::None,
                ..
            }
        ));
    }
}

#[tokio::test]
async fn uncertain_seed_cleanup_fences_epoch() {
    let (dir, _host, mut session, object) = create_case("seed", true);
    // Private path with no listening daemon. Both seed create and cleanup return errors.
    let socket = dir.0.join("closed.sock");
    drop(std::os::unix::net::UnixListener::bind(&socket).unwrap());
    session.sandbox_deps.persistent_volumes =
        PersistentVolumeStore::open_for_test(dir.0.join("volumes"), socket);
    let grant = launch(&mut session, object);
    let exit = timeout(LIMIT, next_exit(&mut session)).await.unwrap();
    assert_eq!(exit.key(), &grant.key);
    let uncertain = matches!(exit.outcome(), ExecutorOutcome::Unknown { what, .. }
        if what.contains("seed cleanup uncertain"));
    let _ = session.handle_attempt_exit(exit, None, None);
    if session.control.is_epoch_healthy() {
        assert!(uncertain, "test must reach uncertain seed cleanup");
        panic!("seed cleanup unproved but Epoch still healthy");
    }
}

#[tokio::test]
async fn withdrawal_during_pre_dispatch_readback_still_settles_create() {
    use crate::boundary_tests::host_u3_cases_a_tests::{frame, run_in_child, send};
    if run_in_child() {
        return;
    }
    let (dir, _host, mut session, mut object) = create_case("readback", false);
    let q = object.spec["createRequestId"].as_str().unwrap().to_owned();
    let receipt = dir.0.join(format!("receipts/{q}.json"));
    let (_guard, pause) = crate::exec_core::test_points::arm_after_layout_refusal();
    let event = frame(&mut session, 1, vec![object.clone()]).await;
    let actions = session.control.step(event, session.clock.now());
    let grant = actions
        .iter()
        .find_map(|action| match action {
            ControlAction::SpawnAttempt { grant, .. } => Some(
                crate::boundary_tests::create_receipt_witness_tests::DispatchedAttempt::from(grant),
            ),
            _ => None,
        })
        .expect("Create grant");
    session.apply_control_actions(actions, None, None).unwrap();
    timeout(LIMIT, pause.wait_arrived())
        .await
        .expect("layout refusal before readback");
    assert_eq!(pause.arrived_count(), 1);
    let initial: Value = serde_json::from_slice(&fs::read(&receipt).unwrap()).unwrap();
    assert!(initial["outcome"].is_null());
    object.want = HostObjectWant::Absent;
    send(&mut session, 2, vec![object]).await;
    assert!(
        grant.ctx.check().is_err(),
        "cancellation missed the active attempt"
    );
    pause.release();
    let exit = timeout(LIMIT, next_exit(&mut session)).await.unwrap();
    assert_eq!(exit.key(), &grant.key);
    let record: Value = serde_json::from_slice(&fs::read(receipt).unwrap()).unwrap();
    assert_eq!(
        record["outcome"]["storageEvidence"]["kind"], "not_touched",
        "proved layout refusal must settle the original key"
    );
    assert_eq!(record["outcome"]["kind"], "effect_failed");
}

#[tokio::test]
async fn image_exit_waits_for_the_load_process_group() {
    use tokio::io::AsyncReadExt;
    let dir = root("group");
    let (mut host, _) = EpochCoordinator::collection_fixture(&dir.0);
    let archive = crate::durable_store::test_oci_archive(b"join-load");
    let digest = crate::durable_store::oci_manifest_digest(&archive).unwrap();
    let tar = dir.0.join("image.tar");
    fs::write(&tar, archive).unwrap();
    host.image_store_handle()
        .admit_local_archive(&digest, fs::File::open(tar).unwrap(), 1)
        .unwrap();
    let gate = tokio::net::UnixListener::bind(dir.0.join("gate")).unwrap();
    let program = dir.0.join("backend");
    fs::write(
        &program,
        r#"#!/usr/bin/python3
import os, socket, sys
if sys.argv[-2:] != ["image", "load"]:
    sys.exit(1)
with socket.socket(socket.AF_UNIX) as conn:
    conn.connect(os.path.join(os.path.dirname(__file__), "gate"))
    if os.fork() == 0:
        conn.settimeout(3)
        try:
            conn.recv(1)
        except TimeoutError:
            pass
        os._exit(0)
sys.exit(1)
"#,
    )
    .unwrap();
    fs::set_permissions(&program, fs::Permissions::from_mode(0o700)).unwrap();
    host.fixture_image_probe(program);
    let mut session = open_session(&dir.0, &dir.0.join("receipts"), &host);
    let grant = launch(
        &mut session,
        HostDesiredObject {
            id: "b6".repeat(32),
            kind: HostObjectKind::Image,
            want: HostObjectWant::Run,
            spec: json!({"operation":"acquire", "imageReference":digest}),
        },
    );
    let (mut conn, _) = timeout(LIMIT, gate.accept()).await.unwrap().unwrap();
    let exit = timeout(LIMIT, next_exit(&mut session)).await.unwrap();
    assert_eq!(exit.key(), &grant.key);
    let eof = timeout(Duration::from_millis(200), conn.read(&mut [0])).await;
    drop(conn);
    assert!(
        matches!(eof, Ok(Ok(0))),
        "load descendant still holds the socket after AttemptExited"
    );
}

// Same Gateway wire format as the T12 transfer witnesses.
const EPOCH: &str = "hepoch_019af584-0000-7abc-8123-456789abcdef";
fn field(tag: u8, data: &[u8]) -> Vec<u8> {
    let mut len = data.len();
    let mut out = vec![tag];
    while len >= 128 {
        out.push((len as u8 & 127) | 128);
        len >>= 7;
    }
    out.push(len as u8);
    out.extend_from_slice(data);
    out
}

fn ready_response() -> Bytes {
    let mut metadata = field(0x0a, b"native-id");
    metadata.extend(field(
        0x12,
        EpochCoordinator::COLLECTION_FIXTURE_NAME.as_bytes(),
    ));
    for (key, value) in [
        (crate::contract::INCARNATION_LABEL, ID),
        (crate::contract::EPOCH_LABEL, EPOCH),
    ] {
        let entry = [field(0x0a, key.as_bytes()), field(0x12, value.as_bytes())].concat();
        metadata.extend(field(0x22, &entry));
    }
    metadata.extend(field(0x3a, b"default"));
    let sandbox = [field(0x0a, &metadata), field(0x1a, &[0x30, 2])].concat();
    let payload = field(0x0a, &sandbox);
    grpc_frame(payload)
}

#[derive(Clone, Copy, PartialEq)]
enum ImportCase {
    WrongDigest,
    Refused,
    Unproved,
}

async fn import_case(case: ImportCase) -> (Vec<String>, ExecutorOutcome, usize, bool) {
    let provider = case != ImportCase::WrongDigest;
    let dir = root(match case {
        ImportCase::WrongDigest => "digest",
        ImportCase::Refused => "refusal",
        ImportCase::Unproved => "unproved",
    });
    let (mut host, _) = EpochCoordinator::collection_fixture(&dir.0);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let gateway = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let mut conn = h2::server::handshake(socket).await.unwrap();
        while let Some(Ok((request, mut reply))) = conn.accept().await {
            let method = request.uri().path().rsplit('/').next().unwrap();
            tx.send(method.to_owned()).unwrap();
            let headers = http::Response::builder().header("content-type", "application/grpc");
            let frame = match method {
                "GetSandbox" => ready_response(),
                "Health" => {
                    let version = crate::contract::version().unwrap();
                    grpc_frame([vec![8, 1, 18, version.len() as u8], version.into_bytes()].concat())
                }
                "GetSandboxConfig" if case == ImportCase::Refused => grpc_frame(Vec::new()),
                "GetSandboxConfig" => config_response(),
                "ListSandboxProviders" => grpc_frame(Vec::new()),
                _ => {
                    let _ = reply
                        .send_response(headers.header("grpc-status", "14").body(()).unwrap(), true);
                    continue;
                }
            };
            let mut send = reply
                .send_response(headers.body(()).unwrap(), false)
                .unwrap();
            send.send_data(frame, false).unwrap();
            let mut trailers = http::HeaderMap::new();
            trailers.insert("grpc-status", http::HeaderValue::from_static("0"));
            send.send_trailers(trailers).unwrap();
        }
    });
    let channel = tonic::transport::Endpoint::from_shared(format!("http://{address}"))
        .unwrap()
        .connect()
        .await
        .unwrap();
    host.fixture_gateway(openshell_sdk::OpenShellClient::from_parts(
        channel,
        openshell_sdk::EdgeAuthInterceptor::noop(),
    ));
    let mut session = open_session(&dir.0, &dir.0.join("receipts"), &host);
    resident(&mut session, "native-id".into());
    let data = b"synthetic-import";
    let slot = if provider {
        "runtime-credential"
    } else {
        "turn-inputs"
    };
    let digest = format!("sha256:{:x}", Sha256::digest(data));
    let mut spec = json!({
        "operation":"import","incarnationId":ID,"sandboxId":ID,
        "attachmentGeneration":1,"slot":slot,"relativePath":"private/input",
        "entryKind":"file","executable":false,"byteLength":data.len()
    });
    if provider {
        spec["credentialSlot"] = json!(true);
        spec["hasProviderBinding"] = json!(true);
    } else {
        spec["sha256"] = json!(format!("sha256:{}", "f".repeat(64)));
    }
    let object = HostDesiredObject {
        kind: HostObjectKind::Transfer,
        id: "8".repeat(64),
        want: HostObjectWant::Run,
        spec,
    };
    let (client, server) = tokio::io::duplex(8192);
    let (sender, connection) = h2::client::handshake(client).await.unwrap();
    let driver = tokio::spawn(connection);
    let sender = crate::epoch_runtime::SessionSender::for_test(sender);
    let (grant, loans) = admit(&mut session, object.clone());
    session
        .apply_control_actions(
            vec![ControlAction::SpawnAttempt { grant, loans }],
            Some("http://core:80"),
            Some(&sender),
        )
        .unwrap();
    let mut server = h2::server::handshake(server).await.unwrap();
    let (request, mut respond) = server.accept().await.unwrap().unwrap();
    let core = tokio::spawn(async move {
        let _ = server.accept().await;
    });
    assert_eq!(
        request.uri().path(),
        "/api/nanohost/transport/objects/bytes/import"
    );
    let mut request = request.into_body();
    while let Some(chunk) = request.data().await {
        chunk.unwrap();
    }
    let mut body = if provider {
        serde_json::to_vec(&intent()).unwrap()
    } else {
        Vec::new()
    };
    let mut headers = http::Response::builder();
    if provider {
        headers = headers.header("x-openkit-provider-binding-bytes", body.len());
    }
    body.extend_from_slice(data);
    let headers = headers
        .header("content-type", "application/octet-stream")
        .header("content-length", body.len())
        .header("x-openkit-object-id", &object.id)
        .header("x-openkit-request-id", &object.id)
        .header("x-openkit-incarnation-id", ID)
        .header("x-openkit-attachment-generation", "1")
        .header("x-openkit-slot", slot)
        .header("x-openkit-relative-path", "private/input")
        .header("x-openkit-entry-kind", "file")
        .header("x-openkit-executable", "false")
        .header("x-openkit-sha256", digest)
        .header("x-openkit-byte-length", data.len())
        .body(())
        .unwrap();
    respond
        .send_response(headers, false)
        .unwrap()
        .send_data(Bytes::from(body), true)
        .unwrap();
    let exit = next_exit(&mut session).await;
    let outcome =
        crate::boundary_tests::create_receipt_witness_tests::effect_result(exit.outcome());
    let _ = session.handle_attempt_exit(exit, None, None);
    let mut calls = Vec::new();
    while let Ok(method) = rx.try_recv() {
        calls.push(method);
    }
    gateway.abort();
    driver.abort();
    core.abort();
    (
        calls,
        outcome,
        session.control.provider_material_count(ID),
        session.control.is_epoch_healthy(),
    )
}

fn grpc_frame(payload: Vec<u8>) -> Bytes {
    let mut frame = vec![0];
    frame.extend((payload.len() as u32).to_be_bytes());
    frame.extend(payload);
    Bytes::from(frame)
}

fn intent() -> Value {
    json!({
        "declarationId":"provider", "grantId":"grant", "planId":"plan", "receiptId":"receipt", "vaultReferenceId":"reference", "materialVersion":1,
        "providerInstanceId":"logical-provider", "providerType":"generic", "credentialKey":"GITHUB_TOKEN", "profileId":"github_mcp",
        "deploymentId":"deployment", "workspaceId":"workspace",
        "accessShape":{"id":"github_mcp","credentialKey":"GITHUB_TOKEN","endpoints":[{"name":"github_api","host":"api.github.com","port":443,"binaries":["/usr/bin/curl"]}]},
        "policyIntent":{"additionalFilesystemGrants":[],"additionalNetworkEndpoints":[]}
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn import_refuses_bytes_that_disagree_with_the_admitted_digest() {
    let (calls, outcome, _, _) = timeout(LIMIT, import_case(ImportCase::WrongDigest))
        .await
        .unwrap();
    assert!(
        !calls.iter().any(|m| m == "ExecSandboxInteractive"),
        "body matched its own stream headers but not the admitted digest, calls = {calls:?}"
    );
    assert!(matches!(
        outcome,
        ExecutorOutcome::Failed {
            residue: FailureResidue::None,
            ..
        }
    ));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn provider_policy_refusal_keeps_no_material() {
    let (calls, outcome, retained, healthy) = timeout(LIMIT, import_case(ImportCase::Refused))
        .await
        .unwrap();
    assert_eq!(calls, ["GetSandbox", "Health", "GetSandboxConfig"]);
    assert_eq!(retained, 0, "preflight refused before any provider write");
    assert!(healthy);
    assert!(matches!(
        outcome,
        ExecutorOutcome::Failed {
            residue: FailureResidue::None,
            ..
        }
    ));
}

#[tokio::test]
async fn stop_receives_native_id_when_withdrawal_wins_publication() {
    use crate::exec_core::PublicationProposal;
    use crate::workers::ControlPublicationMsg;
    let (dir, _host, mut session, object) = create_case("late", true);
    let name = crate::contract::sandbox_name(ID).unwrap();
    crate::durable_store::tests::stored_association(
        &session.sandbox_deps.persistent_volumes,
        "volume-new",
        &name,
        1,
    );
    let (client, gateway) = crate::epoch_runtime::tests::create_gateway_fixture_for(
        "ready-collection",
        &name,
        Some((ID, EPOCH)),
    )
    .await;
    session.sandbox_deps.client.fixture_client(client);
    let q = object.spec["createRequestId"].as_str().unwrap().to_owned();
    let grant = launch(&mut session, object);
    let msg = timeout(LIMIT, session.owner_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(&msg, ControlPublicationMsg::Publish {
        proposal: PublicationProposal::NewSandboxFacts { facts, .. }, ..
    } if facts.native_id.as_deref() == Some("native-id")));
    let record: Value =
        serde_json::from_slice(&fs::read(dir.0.join(format!("receipts/{q}.json"))).unwrap())
            .unwrap();
    assert_eq!(record["outcome"]["kind"], "created");
    withdraw(
        &mut session,
        &grant,
        Dispatch::CancelAttempt {
            id: grant.key.object_id.clone(),
            kind: grant.kind,
        },
    );
    let _ = session.handle_owner_msg(msg, None, None);
    let exit = timeout(LIMIT, next_exit(&mut session)).await.unwrap();
    assert_eq!(exit.key(), &grant.key);
    let actions = session.control.step(
        crate::exec_core::ControlEvent::AttemptExited(exit),
        session.clock.now(),
    );
    gateway.peer.abort();
    let stop = actions
        .into_iter()
        .find_map(|action| match action {
            ControlAction::SpawnAttempt { grant, .. }
                if grant.op == crate::exec_core::AttemptOp::StopObject =>
            {
                Some(grant)
            }
            _ => None,
        })
        .expect("withdrawn Create must enter Stop");
    assert_eq!(
        stop.sandbox_facts.and_then(|f| f.native_id).as_deref(),
        Some("native-id"),
        "late Create evidence was lost before Stop"
    );
}

#[test]
fn settled_stop_readback_does_not_queue_behind_attempt_work() {
    use crate::exec_core::{GuardedReceiptSettlement, ReceiptKey};
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(1)
        .build()
        .unwrap()
        .block_on(async {
            let (_dir, _host, mut session, object) = create_case("replay", true);
            let key = ReceiptKey::Stop {
                delete_request_id: object.spec["deleteRequestId"].as_str().unwrap().into(),
                sandbox_id: ID.into(),
                incarnation_id: ID.into(),
            };
            let (entered, ready) = tokio::sync::oneshot::channel();
            let (release, wait) = std::sync::mpsc::channel::<()>();
            let worker = tokio::task::spawn_blocking(move || {
                entered.send(()).unwrap();
                let _ = wait.recv_timeout(LIMIT);
            });
            ready.await.unwrap();
            let (grant, loans) = crate::boundary_tests::create_receipt_witness_tests::grant_stop(
                &mut session,
                Dispatch::StopObject {
                    id: object.id,
                    kind: object.kind,
                    spec: object.spec,
                    attempt: 2,
                    deadline_ms: 120_000,
                },
            );
            // Make the proof visible only after the loop has granted Stop.
            session
                .shared_receipts
                .seed_admitted_for_test(&key)
                .unwrap();
            session
                .shared_receipts
                .seed_settled_for_test(
                    &key,
                    GuardedReceiptSettlement::StopDeleted {
                        storage_ref: "volume-new".into(),
                        scope_digest: format!("sha256:{}", "b".repeat(64)),
                        attachment_generation: 1,
                        outcome_digest: format!("sha256:{}", "c".repeat(64)),
                    },
                )
                .unwrap();
            let spawn = ControlAction::SpawnAttempt { grant, loans };
            assert!(
                session
                    .apply_control_actions(vec![spawn], None, None)
                    .is_ok()
            );
            let read = timeout(Duration::from_secs(1), next_exit(&mut session)).await;
            drop(release);
            worker.await.unwrap();
            let independent = read.is_ok();
            let exit = match read {
                Ok(exit) => exit,
                Err(_) => timeout(LIMIT, next_exit(&mut session)).await.unwrap(),
            };
            assert!(matches!(exit.outcome(), ExecutorOutcome::Absent { .. }));
            assert!(
                independent,
                "settled Stop replay waited for the attempt pool"
            );
        });
}

// Encode GetSandboxConfigResponse for this fixture's empty network policy.
fn config_response() -> Bytes {
    let base = crate::contract::prepare_static_binding(&intent())
        .unwrap()
        .base_policy;
    assert!(base.network_policies.is_empty());
    let fs = base.filesystem.unwrap();
    let mut paths = Vec::new();
    for path in fs.read_only {
        paths.extend(field(0x12, path.as_bytes()));
    }
    for path in fs.read_write {
        paths.extend(field(0x1a, path.as_bytes()));
    }
    let process = [field(0x0a, b"sandbox"), field(0x12, b"sandbox")].concat();
    let policy = [
        vec![8, 1],
        field(0x12, &paths),
        field(0x1a, &field(0x0a, b"best_effort")),
        field(0x22, &process),
    ]
    .concat();
    grpc_frame([field(0x0a, &policy), vec![0x30, 1]].concat())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unproved_provider_write_fences_epoch() {
    let (calls, outcome, _, healthy) = timeout(LIMIT, import_case(ImportCase::Unproved))
        .await
        .unwrap();
    assert_eq!(
        calls.last().map(String::as_str),
        Some("ImportProviderProfiles"),
        "{calls:?}"
    );
    assert!(
        !healthy,
        "provider write reached Gateway but its result was not proved"
    );
    assert!(matches!(outcome, ExecutorOutcome::Unknown { .. }));
}

#[tokio::test]
async fn docker_refusal_before_forwarding_leaves_no_pending_mutation() {
    use crate::exec_core::{
        AttemptCancelHandle, EpochCancelToken, ExecCtx, OwnerBudget, SystemClock,
    };
    use std::sync::Arc;
    let dir = root("ingress");
    let gate = dir.0.join("gateway.sock");
    let path = dir.0.join("daemon.sock");
    let daemon = std::os::unix::net::UnixListener::bind(&path).unwrap();
    daemon.set_nonblocking(true).unwrap();
    let clock = Arc::new(SystemClock::new());
    let epoch = EpochCancelToken::new();
    let ingress = crate::epoch_runtime::DockerIngress::start_with_ctx(
        &gate,
        &path,
        clock.clone(),
        epoch.clone(),
        None,
    )
    .unwrap();
    ingress.finish_startup().unwrap();
    let handle = ingress.handle();
    let cancel = AttemptCancelHandle::new();
    let ctx = ExecCtx::bind(
        crate::exec_core::AttemptId::for_test(101),
        OwnerBudget::new(30000, None, None),
        clock.now(),
        clock,
        cancel.clone(),
        epoch,
    );
    handle.admit_with_ctx("nh-test", &ctx).unwrap();
    cancel.cancel();
    let body = json!({
        "Image":format!("sha256:{}", "a".repeat(64)),
        "Labels":{"openshell.ai/managed-by":"openshell","openshell.ai/sandbox-id":"native-test",
            "openshell.ai/sandbox-name":"nh-test","openshell.ai/isolation-role":"sandbox"}
    });
    let client = reqwest::Client::builder()
        .unix_socket(gate)
        .build()
        .unwrap();
    let result = timeout(
        LIMIT,
        client
            .post("http://localhost/containers/create?name=sbx-test")
            .body(body.to_string())
            .send(),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(!result.status().is_success());
    assert_eq!(
        daemon.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
    assert_eq!(
        handle.close("nh-test").unwrap(),
        Some(Default::default()),
        "Stop must not wait for a refused operation that never reached Docker"
    );
}

#[tokio::test]
async fn withdrawal_wipes_a_secret_while_registration_is_queued() {
    if !crate::boundary_tests::host_u3_cases_a_tests::run_in_child() {
        crate::boundary_tests::host_u3_cases_b_tests::check_material_stop(false).await;
    }
}

#[tokio::test]
async fn r1_h05_reused_target_has_current_epoch_facts() {
    use crate::boundary_tests::host_u3_cases_a_tests::{frame, join, send, status};
    let (_dir, _host, mut s, current) = create_case("stale-target", false);
    let mut prior = current.clone();
    prior.spec["originPhysicalEpoch"] = json!("hepoch_019af583-ffff-7abc-8123-456789abcdef");

    send(&mut s, 1, vec![prior]).await;
    join(&mut s).await;
    assert_eq!(status(&mut s, &current.id)["cause"], "prior_epoch_receipt");
    send(&mut s, 2, vec![]).await;
    let inventory = json!(s.control.snapshot_inventory(0).unwrap());
    assert!(inventory["objects"].as_array().unwrap().is_empty());
    send(&mut s, 3, vec![current.clone()]).await;
    join(&mut s).await;
    assert_eq!(status(&mut s, &current.id)["phase"], "failed");
    let mut absent = current.clone();
    absent.want = HostObjectWant::Absent;
    let event = frame(&mut s, 4, vec![absent]).await;
    let actions = s.control.step(event, s.clock.now());
    let facts = actions
        .iter()
        .find_map(|a| match a {
            ControlAction::SpawnAttempt { grant, .. } => grant.sandbox_facts.as_ref(),
            _ => None,
        })
        .expect("Stop grant with target");
    assert_eq!(
        current.spec["storage"]["attachmentGeneration"],
        facts.storage.attachment_generation
    );
    assert_eq!(
        current.spec["originPhysicalEpoch"],
        facts.origin_physical_epoch
    );
}
