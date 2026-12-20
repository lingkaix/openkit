//! NanoHost object contract. Use the real receipt writer, scheduler and
//! Docker HTTP ingress. The daemon is a local Unix socket under the fixture.
use crate::boundary_tests::create_receipt_witness_tests as fixture;
use crate::boundary_tests::host_u3_cases_a_tests::{
    ID, LIMIT, OTHER, frame, open, root, session, status,
};
use crate::boundary_tests::release_recut_tests::sandbox;
use crate::contract::{
    HostDesiredObject, HostObjectKind,
    HostObjectWant::{Absent, Run},
};
use crate::epoch_runtime::DockerIngress;
use crate::exec_core::Clock;
use crate::exec_core::ControlAction;
use crate::exec_core::SharedReceiptStore;
use crate::exec_core::{GuardedReceiptSettlement, ReceiptKey};
use serde_json::json;
use std::fs;
use std::path::Path;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};
use tokio::time::timeout;

pub(super) fn seed_stop(store: &SharedReceiptStore, id: &str) -> String {
    let object = sandbox(id, Absent);
    let request = object.spec["deleteRequestId"].as_str().unwrap().to_owned();
    let key = ReceiptKey::Stop {
        delete_request_id: request.clone(),
        sandbox_id: id.into(),
        incarnation_id: id.into(),
    };
    store.seed_admitted_for_test(&key).unwrap();
    store
        .seed_settled_for_test(
            &key,
            GuardedReceiptSettlement::StopDeleted {
                storage_ref: object.spec["storage"]["storageRef"]
                    .as_str()
                    .unwrap()
                    .into(),
                scope_digest: format!("sha256:{}", "b".repeat(64)),
                attachment_generation: 1,
                outcome_digest: format!("sha256:{}", "c".repeat(64)),
            },
        )
        .unwrap();
    assert_eq!(store.lookup_receipt(&request).0, "settled");
    request
}

#[tokio::test]
async fn stop_and_four_inspections_in_same_snapshot() {
    let dir = root("aggregate");
    let (_host, mut s) = session(&dir.0);
    seed_stop(&s.shared_receipts, ID);
    fixture::resident(&mut s, "native-id".into());
    let mut objects = vec![sandbox(ID, Absent)];
    for id in ["i1", "i2", "i3", "i4"] {
        objects.push(HostDesiredObject {
            id: id.into(),
            kind: HostObjectKind::Image,
            want: Run,
            spec: json!({"operation":"inspect","imageDigest":format!("sha256:{}", "a".repeat(64))}),
        });
    }
    let event = frame(&mut s, 2, objects).await;
    s.drain_receipt_index_updates();
    let actions = s.control.step(event, s.clock.now());
    let first = actions
        .iter()
        .filter(|action| {
            matches!(action,
        ControlAction::SpawnAttempt { grant, .. } if grant.kind == HostObjectKind::Image)
        })
        .count();
    s.apply_control_actions(actions, None, None).unwrap();
    assert_eq!(status(&mut s, ID)["phase"], "absent");
    assert_eq!(
        first, 4,
        "settled Stop consumed aggregate capacity during scheduling"
    );
}

#[tokio::test]
async fn unreadable_record_is_quarantined_until_reverified() {
    let dir = root("record");
    let epoch = "hepoch_019af584-0000-7abc-8123-456789abcdef";
    let start = || SharedReceiptStore::try_new(open(&dir.0, epoch)).unwrap();
    let (key, other) = {
        let writer = start();
        (seed_stop(&writer, ID), seed_stop(&writer, OTHER))
    };
    let path = dir.0.join("receipts").join(format!("{key}.json"));
    let saved = dir.0.join("original");
    fs::rename(&path, &saved).unwrap();
    fs::create_dir(&path).unwrap();
    {
        let store = start();
        assert_eq!(store.lookup_receipt(&key).0, "unknown");
        assert_eq!(store.lookup_receipt(&other).0, "settled");
        assert_eq!(store.lookup_receipt(&"ef".repeat(32)).0, "absent");
    }
    fs::remove_dir(&path).unwrap();
    fs::rename(&saved, &path).unwrap();
    let reopened = start();
    assert_eq!(reopened.lookup_receipt(&key).0, "settled");
    assert_eq!(reopened.lookup_receipt(&other).0, "settled");
}

pub(super) async fn create(socket: &Path, scope: &str, name: &str, native: &str) -> u16 {
    timeout(LIMIT, async {
        let mut client = UnixStream::connect(socket).await.unwrap();
        let body = json!({"Labels":{
            "openshell.ai/managed-by":"openshell", "openshell.ai/sandbox-id":native,
            "openshell.ai/sandbox-name":scope, "openshell.ai/isolation-role":"sandbox"
        }}).to_string();
        let request = format!("POST /containers/create?name={name} HTTP/1.1\r\nHost: fixture\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
        client.write_all(request.as_bytes()).await.unwrap();
        let mut answer = String::new();
        client.read_to_string(&mut answer).await.unwrap();
        answer.split_whitespace().nth(1).unwrap().parse().unwrap()
    }).await.unwrap()
}

#[tokio::test]
async fn refusal_keeps_uncertain_siblings_reservation() {
    let dir = root("docker");
    let ingress = dir.0.join("ingress");
    let upstream = dir.0.join("daemon");
    let daemon = UnixListener::bind(&upstream).unwrap();
    let gate = DockerIngress::start(&ingress, &upstream).unwrap();
    gate.finish_startup().unwrap();
    gate.admit("nh-first").unwrap();
    gate.admit("nh-next").unwrap();

    // Lose the first reply only after the daemon has seen the request body.
    let lost_reply = async {
        let (mut stream, _) = daemon.accept().await.unwrap();
        let mut request = Vec::new();
        while !request.ends_with(b"}}") {
            assert_ne!(stream.read_buf(&mut request).await.unwrap(), 0);
            assert!(request.len() < 4096);
        }
        assert!(String::from_utf8(request).unwrap().contains("native-one"));
    };
    let (lost, ()) = tokio::join!(
        create(&ingress, "nh-first", "container", "native-one"),
        async { timeout(LIMIT, lost_reply).await.unwrap() }
    );
    assert_eq!(lost, 502);
    drop(daemon);
    assert_eq!(
        create(&ingress, "nh-next", "container", "native-one").await,
        409
    );
    // The second request by the original owner reaches connect, but cannot send.
    assert_eq!(
        create(&ingress, "nh-first", "container", "native-one").await,
        502
    );
    assert!(gate.close("nh-first").unwrap().is_none());
    let name = create(&ingress, "nh-next", "container", "native-two").await;
    let native = create(&ingress, "nh-next", "other", "native-one").await;
    assert_eq!(
        (name, native),
        (409, 409),
        "unresolved name and native must both stay reserved"
    );
}

use crate::{SessionControlLoop, epoch_runtime::EpochCoordinator};
use bytes::Bytes;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::time::Duration;
use tokio::sync::mpsc::{UnboundedReceiver, unbounded_channel};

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

fn config_response(attached: bool) -> Bytes {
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
    let mut policy = [
        vec![8, 1],
        field(0x12, &paths),
        field(0x1a, &field(0x0a, b"best_effort")),
        field(0x22, &process),
    ]
    .concat();
    if attached {
        // The fixture declares one HTTPS endpoint and one binary in intent().
        let binding = crate::contract::prepare_static_binding(&intent()).unwrap();
        let name = format!("_provider_{}", binding.provider_name.replace('-', "_"));
        let ep = &binding.profile.endpoints[0];
        assert_eq!(ep.port, 443);
        assert!(ep.rules.is_empty());
        let endpoint = [
            field(0x0a, ep.host.as_bytes()),
            vec![0x10, 0xbb, 0x03],
            field(0x1a, ep.protocol.as_bytes()),
            vec![0x28, ep.enforcement as u8, 0x30, ep.access as u8],
        ]
        .concat();
        let binary = field(0x0a, binding.profile.binaries[0].path.as_bytes());
        let rule = [
            field(0x0a, name.as_bytes()),
            field(0x12, &endpoint),
            field(0x1a, &binary),
        ]
        .concat();
        policy.extend(field(
            0x2a,
            &[field(0x0a, name.as_bytes()), field(0x12, &rule)].concat(),
        ));
    }
    grpc_frame(
        [
            field(0x0a, &policy),
            vec![0x30, 1, 0x40, u8::from(attached)],
        ]
        .concat(),
    )
}

// The create and inventory responses carry only the fixture identity and type.
fn provider_response() -> Bytes {
    let binding = crate::contract::prepare_static_binding(&intent()).unwrap();
    let metadata = field(0x12, binding.provider_name.as_bytes());
    let provider = [
        field(0x0a, &metadata),
        field(0x12, binding.profile.id.as_bytes()),
    ]
    .concat();
    grpc_frame(field(0x0a, &provider))
}

// A real gRPC connection. The peer can hold GetSandbox, return an unconfirmed
// write, or complete the full provider activation and inventory exchange.
pub(super) async fn gateway(host: &mut EpochCoordinator, hold: bool) -> UnboundedReceiver<String> {
    gateway_mode(host, hold, false).await
}

// The fixture sends a single embedded message as field one in each of these RPCs.
fn first_field(bytes: &[u8]) -> &[u8] {
    assert_eq!(bytes[0], 10);
    let mut len = 0;
    for (n, b) in bytes[1..].iter().take(5).enumerate() {
        len |= usize::from(b & 127) << (7 * n);
        if b & 128 == 0 {
            return &bytes[n + 2..][..len];
        }
    }
    panic!("invalid fixture length")
}

async fn gateway_mode(
    host: &mut EpochCoordinator,
    hold: bool,
    confirm: bool,
) -> UnboundedReceiver<String> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let (tx, rx) = unbounded_channel();
    tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let mut conn = h2::server::handshake(socket).await.unwrap();
        let mut attached = false;
        while let Some(Ok((request, mut reply))) = conn.accept().await {
            let uri = request.uri().clone();
            let method = uri.path().rsplit('/').next().unwrap();
            if tx.send(method.to_owned()).is_err() {
                break;
            }
            if hold {
                let _ = conn.accept().await;
                break;
            }
            let headers = http::Response::builder().header("content-type", "application/grpc");
            let bytes = match method {
                "ImportProviderProfiles" | "CreateProvider" if confirm => {
                    let mut body = request.into_body();
                    let mut data = Vec::new();
                    loop {
                        tokio::select! {
                            part = body.data() => match part {
                                Some(bytes) => data.extend(bytes.unwrap()),
                                None => break,
                            },
                            _ = conn.accept() => panic!("overlapping Gateway requests"),
                        }
                    }
                    let item = first_field(&data[5..]);
                    if method == "ImportProviderProfiles" {
                        grpc_frame([field(0x12, first_field(item)), vec![0x18, 1]].concat())
                    } else {
                        provider_response()
                    }
                }
                "GetSandbox" => ready_response(),
                "Health" => {
                    let version = crate::contract::version().unwrap();
                    grpc_frame([vec![8, 1, 18, version.len() as u8], version.into_bytes()].concat())
                }
                "GetSandboxConfig" => config_response(attached),
                "AttachSandboxProvider" if confirm => {
                    attached = true;
                    grpc_frame(Vec::new())
                }
                "ListSandboxProviders" if attached => provider_response(),
                "ExecSandboxInteractive" if attached => {
                    let marker = b"openshell:resolve:env:v1_GITHUB_TOKEN\n";
                    let stdout = grpc_frame(field(0x0a, &field(0x0a, marker)));
                    let exit = grpc_frame(field(0x1a, &[]));
                    Bytes::from([stdout, exit].concat())
                }
                "ListSandboxProviders" => grpc_frame(Vec::new()),
                _ => {
                    reply
                        .send_response(headers.header("grpc-status", "14").body(()).unwrap(), true)
                        .unwrap();
                    continue;
                }
            };
            let mut send = reply
                .send_response(headers.body(()).unwrap(), false)
                .unwrap();
            send.send_data(bytes, false).unwrap();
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
    rx
}

const DATA: &[u8] = b"test";

pub(super) fn import(want: crate::contract::HostObjectWant, provider: bool) -> HostDesiredObject {
    let mut spec = json!({
        "operation":"import","incarnationId":ID,"sandboxId":ID,
        "attachmentGeneration":1,"slot":"runtime-credential","relativePath":"private/input",
        "entryKind":"file","executable":false,"byteLength":DATA.len(),
        "credentialSlot":true,"hasProviderBinding":provider
    });
    if !provider {
        spec["sha256"] = json!(format!("sha256:{:x}", Sha256::digest(DATA)));
    }
    HostDesiredObject {
        kind: HostObjectKind::Transfer,
        id: "8".repeat(64),
        want,
        spec,
    }
}

pub(super) async fn start_import(s: &mut SessionControlLoop, provider: bool, partial: bool) {
    let object = import(Run, provider);
    let (client, server) = tokio::io::duplex(8192);
    let (sender, connection) = h2::client::handshake(client).await.unwrap();
    tokio::spawn(connection);
    let event = frame(s, 2, vec![sandbox(ID, Run), object.clone()]).await;
    let actions = s.control.step(event, s.clock.now());
    let sender = crate::epoch_runtime::SessionSender::for_test(sender);
    s.apply_control_actions(actions, Some("http://core:80"), Some(&sender))
        .unwrap();
    let mut server = h2::server::handshake(server).await.unwrap();
    let (request, mut respond) = timeout(LIMIT, server.accept())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    tokio::spawn(async move {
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
    let mut body = Vec::new();
    let mut headers = http::Response::builder();
    if provider {
        body = serde_json::to_vec(&intent()).unwrap();
        headers = headers.header("x-openkit-provider-binding-bytes", body.len());
    }
    let headers = headers
        .header("content-type", "application/octet-stream")
        .header("content-length", body.len() + DATA.len())
        .header("x-openkit-object-id", &object.id)
        .header("x-openkit-request-id", &object.id)
        .header("x-openkit-incarnation-id", ID)
        .header("x-openkit-attachment-generation", "1")
        .header("x-openkit-slot", "runtime-credential")
        .header("x-openkit-relative-path", "private/input")
        .header("x-openkit-entry-kind", "file")
        .header("x-openkit-executable", "false")
        .header(
            "x-openkit-sha256",
            format!("sha256:{:x}", Sha256::digest(DATA)),
        )
        .header("x-openkit-byte-length", DATA.len())
        .body(())
        .unwrap();
    body.extend_from_slice(if partial { &DATA[..2] } else { DATA });
    let mut stream = respond.send_response(headers, false).unwrap();
    stream.send_data(Bytes::from(body), !partial).unwrap();
    if partial {
        tokio::spawn(async move {
            std::future::poll_fn(|cx| stream.poll_reset(cx)).await.ok();
        });
    }
}

pub(super) async fn with_gateway(
    dir: &Path,
    hold: bool,
) -> (
    EpochCoordinator,
    SessionControlLoop,
    UnboundedReceiver<String>,
) {
    gateway_session(dir, hold, false).await
}

pub(super) async fn gateway_session(
    dir: &Path,
    hold: bool,
    confirm: bool,
) -> (
    EpochCoordinator,
    SessionControlLoop,
    UnboundedReceiver<String>,
) {
    let (mut host, _) = EpochCoordinator::collection_fixture(dir);
    host.fixture_invalidation_reports(dir);
    let calls = gateway_mode(&mut host, hold, confirm).await;
    let receipts = SharedReceiptStore::try_new(open(dir, host.physical_epoch())).unwrap();
    let mut s = fixture::session_with_store(&host, receipts);
    fixture::resident(&mut s, "native-id".into());
    (host, s, calls)
}

#[tokio::test]
async fn provider_failure_ends_monitor_without_driver_forwarding() {
    let dir = root("monitor");
    let (host, mut s, mut calls) = with_gateway(&dir.0, false).await;
    let signal = host.member_failure_signal();
    start_import(&mut s, true, false).await;
    timeout(LIMIT, async {
        while calls.recv().await.unwrap() != "ImportProviderProfiles" {}
        signal.cancelled().await;
    })
    .await
    .expect("unconfirmed write must stop the Epoch");
    let ended = timeout(Duration::from_millis(500), host.wait()).await;
    if ended.is_err() {
        // The driver reports terminal member failure when it drains this event.
        let _ = crate::drain_object_events(&mut s, None, None);
        timeout(LIMIT, host.wait()).await.expect("monitor cleanup");
    }
    assert!(
        ended.is_ok(),
        "monitor required the driver to forward a pending event"
    );
}

#[tokio::test]
async fn withdrawal_does_no_file_writes_on_driver() {
    let dir = root("writes");
    let (_host, mut s, mut calls) = with_gateway(&dir.0, true).await;
    start_import(&mut s, true, false).await;
    assert_eq!(
        timeout(LIMIT, calls.recv()).await.unwrap().unwrap(),
        "GetSandbox"
    );
    let event = frame(&mut s, 3, vec![sandbox(ID, Run), import(Absent, true)]).await;
    let written = || {
        fs::read_to_string("/proc/thread-self/io")
            .unwrap()
            .lines()
            .find_map(|line| line.strip_prefix("wchar: "))
            .unwrap()
            .parse::<u64>()
            .unwrap()
    };
    let before = written();
    let actions = s.control.step(event, s.clock.now());
    s.apply_control_actions(actions, None, None).unwrap();
    let delta = written() - before;
    crate::boundary_tests::host_u3_cases_a_tests::join(&mut s).await;
    assert_eq!(delta, 0, "driver wrote staged bytes while stopping import");
}

use crate::boundary_tests::host_u3_cases_a_tests::{join, record_hits, run_in_child, send};
use crate::exec_core::test_points as points;

async fn with_live_driver<T>(check: impl AsyncFnOnce(&mut fixture::CorePeer) -> T) -> T {
    let dir = root("driver");
    let receipts = dir.0.join("receipts");
    let (host, _gateway, _) = fixture::reconnect_fixture(&receipts, &dir.0).await;
    let mut peer = fixture::CorePeer::start(|seen, _| fixture::exchange(seen, 1, &[])).await;
    let inputs = crate::tests::loopback_session_inputs(&dir.0, &peer.url);
    let store = crate::exec_core::ReceiptStore::open(
        &receipts,
        &dir.0.join("unused-volumes"),
        &inputs.rebuild_marker,
        &inputs.selection_context,
        host.physical_epoch(),
    )
    .unwrap();
    points::clear_driver_task_ids();
    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let driver = tokio::task::spawn_local(crate::run_sessions(
                inputs,
                host,
                store,
                None,
                tokio::time::Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
            ));
            timeout(LIMIT, async {
                while !peer
                    .seen()
                    .iter()
                    .any(|e| e.path.ends_with("/objects/exchange"))
                {
                    peer.version.changed().await.unwrap();
                }
            })
            .await
            .expect("Core exchange");
            let observed = check(&mut peer).await;
            driver.abort();
            let _ = driver.await;
            observed
        })
        .await
}

#[tokio::test]
async fn driver_never_polls_session_io() {
    if run_in_child() {
        return;
    }
    let ids = with_live_driver(async |_| points::observe_driver_and_io_task_ids()).await;
    record_hits(25, "driver", usize::from(ids.driver_task_id.is_some()));
    let driver = ids.driver_task_id.expect("driver task");
    for (operation, task) in [
        ("connect", ids.connect_task_id),
        ("handshake", ids.handshake_task_id),
        ("exchange", ids.exchange_task_id),
    ] {
        record_hits(25, operation, usize::from(task.is_some()));
        assert_ne!(task.expect(operation), driver, "driver polled {operation}");
    }
}

#[tokio::test]
async fn held_vault_allows_ticks_and_core_exchange() {
    if run_in_child() {
        return;
    }
    with_live_driver(async |peer| {
        use std::time::Instant;

        // The loop reviews every 250 ms and checks the 500 ms idle threshold
        // on a review. Allow the same 100 ms stall budget as the H1 loop probe.
        const STALL: Duration = Duration::from_millis(100);
        let tick_bound = crate::OBJECT_EXCHANGE_TICK_INTERVAL + STALL;
        let exchange_bound = crate::OBJECT_EXCHANGE_IDLE_INTERVAL + tick_bound;
        let guard: crate::epoch_runtime::VaultHoldGuard =
            crate::epoch_runtime::hold_session_vault(Duration::from_secs(4));
        timeout(LIMIT, async {
            while !guard.held() {
                assert!(!guard.released(), "vault worker ended before acquisition");
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
        })
        .await
        .expect("vault worker did not acquire the live session lock");
        assert!(!guard.released(), "vault lock already released");
        let start = Instant::now();
        let before = peer.seen();
        let connection = before
            .iter()
            .find(|event| event.path.ends_with("/objects/exchange"))
            .expect("first Core exchange")
            .connection;
        let initial_ticks = points::completed_ticks();
        let mut ticks = initial_ticks;
        let mut exchanges = 0;
        let mut last_tick = start;
        let mut last_exchange = start;
        loop {
            tokio::time::sleep(Duration::from_millis(5)).await;
            let now = Instant::now();
            let completed = points::completed_ticks();
            let observed = peer.seen();
            let count = observed[before.len()..]
                .iter()
                .filter(|event| event.path.ends_with("/objects/exchange"))
                .inspect(|event| assert_eq!(event.connection, connection, "session restarted"))
                .count();
            assert!(
                now.duration_since(last_tick) <= tick_bound,
                "Tick stalled for {:?} while worker held vault, completed={}, exchanges={count}",
                now.duration_since(last_tick),
                completed - initial_ticks
            );
            assert!(
                now.duration_since(last_exchange) <= exchange_bound,
                "Core exchange stalled for {:?} while worker held vault",
                now.duration_since(last_exchange)
            );
            assert!(
                !guard.released(),
                "worker fallback released the vault before progress"
            );
            if completed > ticks {
                last_tick = now;
                ticks = completed;
            }
            if count > exchanges {
                last_exchange = now;
                exchanges = count;
            }
            if now.duration_since(start) >= Duration::from_secs(1)
                && ticks - initial_ticks >= 4
                && exchanges >= 2
            {
                eprintln!(
                    "U3 case=U8 point=held_vault ticks={} exchanges={exchanges} held={:?}",
                    ticks - initial_ticks,
                    start.elapsed()
                );
                break;
            }
        }
        drop(guard);
    })
    .await;
}

pub(super) async fn check_material_stop(partial: bool) {
    let dir = root("stop-unit");
    let (_host, mut s, _calls) = with_gateway(&dir.0, false).await;
    points::clear_material_unit_observations();
    let (_guard, pause) = if partial {
        points::arm_material_first_chunk()
    } else {
        points::arm_material_conversion_output()
    };
    start_import(&mut s, false, partial).await;
    timeout(LIMIT, pause.wait_arrived())
        .await
        .expect("staged bytes");
    if partial {
        record_hits(18, "material_first_chunk", pause.arrived_count());
    } else {
        record_hits(17, "material_conversion_output", pause.arrived_count());
    }
    let kind = if partial {
        points::MaterialUnitKind::ReceivedChunk
    } else {
        points::MaterialUnitKind::ConversionOutput
    };
    let live: Vec<_> = points::observe_material_units()
        .into_iter()
        .filter(|unit| unit.kind == kind && !unit.revoked && !unit.scrubbed && !unit.read_denied)
        .collect();
    assert!(!live.is_empty(), "missing live material unit");
    send(&mut s, 3, vec![sandbox(ID, Run), import(Absent, false)]).await;
    let stopped = points::observe_material_units();
    pause.release();
    join(&mut s).await;
    let ended = points::observe_material_units();
    for unit in live {
        let at_stop = stopped.iter().rev().find(|u| u.id == unit.id).unwrap();
        let at_end = ended.iter().rev().find(|u| u.id == unit.id).unwrap();
        assert!(
            at_stop.revoked && at_stop.read_denied,
            "material unit still available at stop"
        );
        assert!(at_end.scrubbed, "cleanup incomplete at join");
    }
}

#[tokio::test]
async fn withdrawal_during_conversion() {
    if !run_in_child() {
        check_material_stop(false).await;
    }
}

#[tokio::test]
async fn withdrawal_during_body() {
    if !run_in_child() {
        check_material_stop(true).await;
    }
}

pub(super) fn seed_resident(
    s: &mut SessionControlLoop,
    monitor: Option<crate::epoch_runtime::WorkerBootstrapMonitor>,
    binding: bool,
    carrier: Option<&Path>,
) {
    fixture::resident(s, "native-id".into());
    let binding = binding.then(|| {
        (
            crate::contract::StaticProviderBinding {
                metadata: json!({}),
                profile: Default::default(),
                provider_name: "fixture".into(),
                deployment: "d".into(),
                workspace: "w".into(),
                grant: "g".into(),
                base_policy: Default::default(),
                expires_at_ms: None,
                comparison_values: vec![],
            },
            crate::exec_core::SecretBuf::new(Vec::new()),
        )
    });
    points::seed_standing_resident_for_test(
        &mut s.control,
        ID,
        ID,
        ID,
        EPOCH,
        fixture::collection_facts("native-id".into()).storage,
        monitor.map(|m| s.sandbox_deps.vault.store_bootstrap(m)),
        binding,
        carrier.map(|root| {
            let (h, vid) = s.sandbox_deps.vault.store_carrier(
                crate::epoch_runtime::CredentialCarrier::empty_for_test(root, ID),
            );
            (h, Some(vid))
        }),
    );
}

#[tokio::test]
async fn empty_carrier_refusal_leaves_no_residue() {
    if run_in_child() {
        return;
    }
    let dir = root("empty-carrier");
    let (mut host, _) = EpochCoordinator::collection_fixture(&dir.0);
    let mut calls = gateway(&mut host, false).await;
    let receipts = SharedReceiptStore::try_new(open(&dir.0, host.physical_epoch())).unwrap();
    let mut s = fixture::session_with_store(&host, receipts);
    seed_resident(&mut s, None, false, Some(&dir.0));
    start_import(&mut s, false, false).await;
    let exit = timeout(LIMIT, fixture::next_exit(&mut s)).await.unwrap();
    assert_eq!(exit.key().object_id, import(Run, false).id);
    assert_eq!(calls.try_recv().unwrap(), "GetSandbox");
    assert!(
        matches!(
            exit.outcome(),
            crate::exec_core::ExecutorOutcome::Failed {
                residue: crate::contract::FailureResidue::None,
                ..
            }
        ),
        "{:?}",
        exit.outcome()
    );
    assert_eq!(exit.residue(), crate::exec_core::AttemptResidue::None);
    s.handle_attempt_exit(exit, None, None).unwrap();
}

#[tokio::test]
async fn queued_stop_closes_epoch_before_notification() {
    if run_in_child() {
        return;
    }
    let dir = root("close-order");
    let (_host, mut s, _calls) = with_gateway(&dir.0, false).await;
    points::clear_epoch_close_observations();
    let (_guard, pause) = points::arm_material_conversion_output();
    start_import(&mut s, false, false).await;
    timeout(LIMIT, pause.wait_arrived())
        .await
        .expect("conversion");
    send(&mut s, 3, vec![sandbox(ID, Absent), import(Run, false)]).await;
    assert_eq!(status(&mut s, ID)["phase"], "releasing");
    let due =
        s.clock.now() + Duration::from_millis(crate::contract::DEADLINE_SANDBOX_RELEASE_MS + 1);
    let actions = s.control.step(crate::exec_core::ControlEvent::Tick, due);
    assert!(
        actions
            .iter()
            .any(|a| matches!(a, ControlAction::EscalateExpiredQueuedStop { .. }))
    );
    let _ = s.apply_control_actions(actions, None, None);
    let events = points::observe_epoch_close_events();
    pause.release();
    record_hits(27, "epoch_close_events", events.len());
    assert!(
        events[0].permit_closed_before_notify && events[0].material_revoked_before_notify,
        "{events:?}"
    );
    assert!(!s.control.is_epoch_healthy());
}

#[tokio::test]
async fn settled_stop_does_not_wait_for_writer_publication() {
    if run_in_child() {
        return;
    }
    let dir = root("writer-copy");
    let (_host, mut s) = session(&dir.0);
    seed_stop(&s.shared_receipts, ID);
    fixture::resident(&mut s, "native-id".into());
    s.drain_receipt_index_updates();
    let version = points::observe_driver_index_version(&s.control);
    assert!(version > 0);
    let event = frame(&mut s, 2, vec![sandbox(ID, Absent)]).await;
    let (_guard, pause) = points::arm_writer_index_before_driver_copy();
    let store = s.shared_receipts.clone();
    let writer = std::thread::spawn(move || seed_stop(&store, OTHER));
    timeout(LIMIT, pause.wait_arrived())
        .await
        .expect("writer publication");
    record_hits(28, "writer_index_before_driver_copy", pause.arrived_count());
    assert!(points::observe_writer_commit_version(&s.shared_receipts) > version);
    let start = std::time::Instant::now();
    s.drain_receipt_index_updates();
    let actions = s.control.step(event, s.clock.now());
    s.apply_control_actions(actions, None, None).unwrap();
    let elapsed = start.elapsed();
    let phase = status(&mut s, ID)["phase"].clone();
    pause.release();
    writer.join().unwrap();
    assert_eq!(phase, "absent");
    assert!(
        elapsed < Duration::from_millis(200),
        "writer delayed Stop by {elapsed:?}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn withdrawal_does_not_wait_for_registration() {
    if run_in_child() {
        return;
    }
    let dir = root("registration");
    let (_host, mut s, _calls) = with_gateway(&dir.0, false).await;
    points::clear_material_unit_observations();
    let (_guard, pause) = points::arm_material_registration();
    start_import(&mut s, false, false).await;
    timeout(LIMIT, pause.wait_arrived())
        .await
        .expect("registration");
    record_hits(30, "material_registration", pause.arrived_count());
    let event = frame(&mut s, 3, vec![sandbox(ID, Run), import(Absent, false)]).await;
    let start = std::time::Instant::now();
    let actions = s.control.step(event, s.clock.now());
    s.apply_control_actions(actions, None, None).unwrap();
    let elapsed = start.elapsed();
    pause.release();
    join(&mut s).await;
    assert!(
        elapsed < Duration::from_millis(200),
        "registration delayed stop by {elapsed:?}"
    );
    let units = points::observe_material_units();
    assert!(!units.is_empty());
    assert!(
        units
            .iter()
            .all(|unit| unit.revoked && unit.read_denied && unit.scrubbed),
        "{units:?}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn stop_metadata_has_release_capacity() {
    if run_in_child() {
        return;
    }
    let dir = root("metadata-capacity");
    let (_host, mut s, _peer, _gate) =
        crate::boundary_tests::host_u3_cases_a_tests::metadata_session(&dir.0, None).await;
    let mut holders = Vec::new();
    for _ in 0..6 {
        let (started, wait) = tokio::sync::oneshot::channel();
        let (release, held) = std::sync::mpsc::channel::<()>();
        let job = crate::exec_core::spawn_epoch_blocking("fixture", move || {
            started.send(()).unwrap();
            let _ = held.recv_timeout(LIMIT);
        });
        timeout(LIMIT, wait).await.unwrap().unwrap();
        holders.push((release, job));
    }
    let (_guard, pause) = points::arm_worker_metadata_dispatch();
    send(&mut s, 2, vec![sandbox(ID, Absent)]).await;
    let progress = timeout(Duration::from_millis(900), pause.wait_arrived()).await;
    pause.release();
    for (release, job) in holders {
        drop(release);
        let _ = job.await;
    }
    record_hits(26, "worker_metadata_dispatch", pause.arrived_count());
    assert!(progress.is_ok(), "Stop waited for ordinary capacity");
    let exit = timeout(LIMIT, fixture::next_exit(&mut s))
        .await
        .expect("Stop joined");
    assert_eq!(exit.key().object_id, ID);
}

pub(super) async fn queued_publication(end_epoch: bool) {
    let dir = root("publication");
    let (_host, mut s, mut calls) = gateway_session(&dir.0, false, true).await;
    points::clear_material_unit_observations();
    start_import(&mut s, true, false).await;
    // Dequeue a real proposal, but delay its control decision until after withdrawal.
    let message = timeout(LIMIT, s.owner_rx.recv())
        .await
        .expect("publication did not reach the owner queue")
        .expect("owner queue ended");
    let crate::workers::ControlPublicationMsg::Publish {
        proposal: crate::exec_core::PublicationProposal::NewProviderMaterial { material, .. },
        ..
    } = &message
    else {
        panic!("expected a provider publication");
    };
    let observed = material.wipe_observer();
    assert!(!observed.is_read_denied() && !observed.is_wiped());
    record_hits(23, "owner_queue_publication", 1);
    let units = points::observe_material_units();
    let live = units
        .iter()
        .find(|u| {
            u.kind == points::MaterialUnitKind::QueuedPublication
                && !u.revoked
                && !u.scrubbed
                && !u.read_denied
        })
        .expect("publication unit");
    if end_epoch {
        send(&mut s, 3, vec![sandbox(ID, Absent), import(Run, true)]).await;
        let due =
            s.clock.now() + Duration::from_millis(crate::contract::DEADLINE_SANDBOX_RELEASE_MS + 1);
        let actions = s.control.step(crate::exec_core::ControlEvent::Tick, due);
        assert!(
            actions
                .iter()
                .any(|a| matches!(a, ControlAction::EscalateExpiredQueuedStop { .. }))
        );
        let _ = s.apply_control_actions(actions, None, None);
        assert!(!s.control.is_epoch_healthy());
    } else {
        send(&mut s, 3, vec![sandbox(ID, Run), import(Absent, true)]).await;
    }
    let revoked = points::observe_material_units()
        .iter()
        .any(|u| u.id == live.id && u.revoked && u.read_denied);
    assert!(
        observed.is_read_denied(),
        "queued material remained readable"
    );
    assert!(!observed.is_wiped());
    s.handle_owner_msg(message, None, None).unwrap();
    // No worker can run during this synchronous decision on the current-thread runtime.
    let wiped_in_handler = observed.is_wiped();

    let exit = timeout(LIMIT, fixture::next_exit(&mut s))
        .await
        .expect("publication joined");
    timeout(LIMIT, async {
        while s.cleanup_tasks.join_next().await.is_some() {}
    })
    .await
    .expect("off-loop scrub task joined");
    let mut activations = 0;
    while let Ok(method) = calls.try_recv() {
        if method == "CreateProvider" {
            activations += 1;
        }
    }
    assert_eq!(activations, 1);
    if !end_epoch {
        assert!(matches!(
            exit.outcome(),
            crate::exec_core::ExecutorOutcome::Unknown { .. }
        ));
        assert_eq!(exit.residue(), crate::exec_core::AttemptResidue::Unknown);
    }
    assert!(revoked);
    assert!(observed.is_wiped());
    assert!(!wiped_in_handler, "owner wiped the queued proposal inline");
    assert!(
        points::observe_material_units()
            .iter()
            .any(|u| u.id == live.id && u.scrubbed)
    );
    let _ = s.handle_attempt_exit(exit, None, None);
    assert_eq!(s.control.provider_material_count(ID), 0);
}

#[tokio::test]
async fn epoch_end_revokes_queued_publication() {
    if !run_in_child() {
        queued_publication(true).await;
    }
}

#[tokio::test]
async fn r2_05_settled_stop_waits_for_provider_cleanup() {
    if run_in_child() {
        return;
    }
    let dir = root("stop-cleanup");
    let (_host, mut s, _calls) = gateway_session(&dir.0, false, true).await;
    seed_stop(&s.shared_receipts, ID);
    start_import(&mut s, true, false).await;
    join(&mut s).await;
    assert_eq!(s.control.provider_material_count(ID), 1);
    let view = s.control.provider_secret_views(ID).pop().unwrap();
    let observer = view.wipe_observer();
    assert!(view.byte_len().unwrap() > 0);
    let (_guard, pause) = points::arm_material_controlled_read();
    let reader = std::thread::spawn(move || view.byte_len());
    timeout(LIMIT, pause.wait_arrived()).await.unwrap();

    // Keep the physical cleanup pending while the driver processes a tick.
    send(&mut s, 3, vec![sandbox(ID, Absent), import(Run, true)]).await;
    let initial = status(&mut s, ID);
    assert!(observer.is_read_denied());
    tokio::task::yield_now().await;
    crate::drain_object_events(&mut s, None, None).unwrap();
    s.handle_tick(None, None).unwrap();
    let during = status(&mut s, ID);
    assert!(!observer.is_wiped());
    pause.release();
    assert_eq!(
        reader.join().unwrap(),
        Err(crate::exec_core::SecretBufError::Zeroed)
    );
    assert_eq!(
        initial["phase"], "releasing",
        "Stop reported absence before cleanup"
    );
    assert_eq!(during["phase"], "releasing");
    timeout(LIMIT, async {
        loop {
            let report = status(&mut s, ID);
            if report["phase"] == "absent" {
                assert!(
                    observer.is_wiped(),
                    "Stop reported absence before provider cleanup"
                );
                break;
            }
            tokio::task::yield_now().await;
            crate::drain_object_events(&mut s, None, None).unwrap();
            s.handle_tick(None, None).unwrap();
        }
    })
    .await
    .expect("settled Stop did not release after cleanup");
}

#[tokio::test]
async fn r2_07_settled_stop_uses_keyed_verification() {
    if run_in_child() {
        return;
    }
    let dir = root("stop-key");
    let (_host, mut s) = session(&dir.0);
    seed_stop(&s.shared_receipts, ID);
    fixture::resident(&mut s, "native-id".into());
    points::reset_exact_stop_proof_counts();
    send(&mut s, 2, vec![sandbox(ID, Absent)]).await;
    assert_eq!(status(&mut s, ID)["phase"], "absent");
    let (constructed, keyed_verified) = points::exact_stop_proof_counts();
    assert_eq!(constructed, 1);
    assert_eq!(
        keyed_verified, constructed,
        "settled Stop skipped verification"
    );
}

async fn held_monitor() -> (
    crate::epoch_runtime::OpenSandboxBridge,
    crate::epoch_runtime::WorkerBootstrapMonitor,
    tokio::task::AbortHandle,
    std::sync::mpsc::Sender<()>,
) {
    let bridge = crate::epoch_runtime::OpenSandboxBridge::new(
        tokio::spawn(std::future::pending()),
        String::new(),
        ID.into(),
        true,
    );
    // Keep one poll running so requesting a stop cannot complete the join.
    let (end, wait) = std::sync::mpsc::channel::<()>();
    let (started, ready) = tokio::sync::oneshot::channel();
    let task = tokio::spawn(async move {
        started.send(()).unwrap();
        let _ = wait.recv_timeout(Duration::from_secs(4));
        std::future::pending().await
    });
    let probe = task.abort_handle();
    let monitor =
        crate::epoch_runtime::WorkerBootstrapMonitor::from_test_task(task, bridge.task_handle());
    timeout(LIMIT, ready).await.unwrap().unwrap();
    (bridge, monitor, probe, end)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn r2_05_provider_release_waits_for_standing_monitor_exit() {
    if run_in_child() {
        return;
    }
    let dir = root("monitor-release");
    let (_bridge, monitor, probe, end) = held_monitor().await;
    let (mut host, _) = EpochCoordinator::collection_fixture(&dir.0);
    host.fixture_invalidation_reports(&dir.0);
    let _calls = gateway_mode(&mut host, false, true).await;
    let receipts = SharedReceiptStore::try_new(open(&dir.0, host.physical_epoch())).unwrap();
    let mut s = fixture::session_with_store(&host, receipts);
    seed_resident(&mut s, Some(monitor), false, None);
    seed_stop(&s.shared_receipts, ID);
    start_import(&mut s, true, false).await;
    join(&mut s).await;
    assert_eq!(s.control.provider_material_count(ID), 1);
    assert_eq!(s.sandbox_deps.vault.standing_counts().2, 1);
    send(&mut s, 3, vec![sandbox(ID, Absent), import(Run, true)]).await;
    assert_eq!(status(&mut s, ID)["phase"], "releasing");
    let early = timeout(Duration::from_secs(1), async {
        loop {
            crate::drain_object_events(&mut s, None, None).unwrap();
            if status(&mut s, ID)["phase"] == "absent" {
                break !probe.is_finished();
            }
            tokio::task::yield_now().await;
        }
    })
    .await;
    end.send(()).expect("monitor hold expired");
    assert_ne!(
        early.ok(),
        Some(true),
        "provider release confirmed with the standing monitor still running"
    );
    timeout(LIMIT, async {
        loop {
            crate::drain_object_events(&mut s, None, None).unwrap();
            if status(&mut s, ID)["phase"] == "absent" {
                assert!(probe.is_finished());
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("Stop did not release after monitor exit");
}

#[tokio::test]
async fn r2_05_session_end_does_not_lock_queued_publication_on_driver() {
    if run_in_child() {
        return;
    }
    let dir = root("end-queued");
    let (mut host, _) = EpochCoordinator::collection_fixture(&dir.0);
    let mut member = std::process::Command::new("cat")
        .stdin(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let input = member.stdin.take().unwrap();
    host.fixture_invalidation_reports_with_members(
        &dir.0,
        dir.0.join("fence-started"),
        vec![member],
    );
    let _calls = gateway_mode(&mut host, false, true).await;
    let receipts = SharedReceiptStore::try_new(open(&dir.0, host.physical_epoch())).unwrap();
    let mut s = fixture::session_with_store(&host, receipts);
    fixture::resident(&mut s, "native-id".into());
    points::clear_material_unit_observations();
    start_import(&mut s, true, false).await;
    timeout(LIMIT, async {
        while s.owner_rx.is_empty() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("provider publication was not queued");
    let queued_id = points::observe_material_units()
        .into_iter()
        .find(|unit| {
            unit.kind == points::MaterialUnitKind::QueuedPublication
                && !unit.revoked
                && !unit.scrubbed
                && !unit.read_denied
        })
        .expect("live queued material")
        .id;

    // End the watched member without polling another owner message.
    let signal = host.member_failure_signal();
    drop(input);
    let start = std::time::Instant::now();
    while !signal.is_failed() && start.elapsed() < Duration::from_secs(2) {
        std::thread::sleep(Duration::from_millis(2));
    }
    assert!(signal.is_failed());
    points::reset_secret_zero_now_try_lock_count();
    let queued = s.owner_rx.len();
    assert!(queued > 0);
    s.shutdown_and_drain("nanohost epoch member failed").await;
    assert!(s.owner_rx.is_empty());
    assert!(s.cleanup_tasks.is_empty());
    drop(s);
    assert_eq!(
        points::secret_zero_now_try_lock_count(),
        0,
        "driver tried to lock material during session end with {queued} queued"
    );
    let ended = points::observe_material_units()
        .into_iter()
        .find(|unit| unit.id == queued_id)
        .unwrap();
    assert!(
        ended.scrubbed && ended.read_denied,
        "queued cleanup missing"
    );
}

#[tokio::test]
async fn r2_05_reconnect_preserves_standing_material() {
    use crate::exec_core::ControlEvent;
    let dir = root("material-reconnect");
    let (_host, mut s, _calls) = gateway_session(&dir.0, false, true).await;
    start_import(&mut s, true, false).await;
    join(&mut s).await;
    let view = s.control.provider_secret_views(ID).pop().unwrap();
    let len = view.byte_len().unwrap();
    assert!(len > 0);
    s.step_and_dispatch_cleanup(ControlEvent::SessionDisconnected);
    assert_eq!(view.byte_len().unwrap(), len);
    let actions = s.control.step(
        ControlEvent::SessionConnected {
            physical_epoch: s.worker_env.physical_epoch.clone(),
            connection_generation: 2,
            receipt_store_id: s.shared_receipts.instance_id().unwrap(),
        },
        s.clock.now(),
    );
    s.apply_control_actions(actions, None, None).unwrap();
    s.handle_tick(None, None).unwrap();
    assert_eq!(status(&mut s, ID)["phase"], "running");
    assert_eq!(s.control.provider_material_count(ID), 1);
    assert_eq!(view.byte_len().unwrap(), len);
    assert_eq!(
        s.control.provider_secret_views(ID)[0].byte_len().unwrap(),
        len
    );
}

#[tokio::test]
async fn r2_05_cleanup_failure_keeps_sandbox_slot() {
    let dir = root("cleanup-failed");
    let (_host, mut s, _calls) = gateway_session(&dir.0, false, true).await;
    seed_stop(&s.shared_receipts, ID);
    start_import(&mut s, true, false).await;
    join(&mut s).await;
    send(&mut s, 3, vec![sandbox(ID, Absent), import(Run, true)]).await;
    assert_eq!(status(&mut s, ID)["phase"], "releasing");

    // Keep the owner's actual object and token. Change only the outcome
    // at the completion boundary to exercise the failure transition.
    let mut message = timeout(LIMIT, s.owner_rx.recv()).await.unwrap().unwrap();
    let crate::workers::ControlPublicationMsg::ReleaseCleanupCompleted {
        object_id, outcome, ..
    } = &mut message
    else {
        panic!("expected release cleanup completion");
    };
    assert_eq!(object_id, ID);
    assert_eq!(*outcome, Ok(()));
    *outcome = Err("cleanup failed".into());
    s.handle_owner_msg(message, None, None).unwrap();
    let report = status(&mut s, ID);
    assert_eq!(report["phase"], "unknown");
    assert_eq!(report["inspection"], "release_cleanup_failed");

    // There are two Sandbox slots. A failed release leaves only one
    // available to two new objects with independent storage and requests.
    let third = "sbxi_00000000-0000-7000-8000-000000000003";
    let mut next = sandbox(third, Run);
    next.spec["createRequestId"] = json!("ef".repeat(32));
    next.spec["deleteRequestId"] = json!("56".repeat(32));
    next.spec["storage"]["storageRef"] = json!("storage-three");
    next.spec["storage"]["targets"][0]["volumeRef"] = json!("storage-three-volume");
    let event = frame(&mut s, 4, vec![sandbox(OTHER, Run), next]).await;
    let actions = s.control.step(event, s.clock.now());
    assert_eq!(status(&mut s, ID)["phase"], "unknown");
    assert_eq!(
        actions
            .iter()
            .filter(|a| matches!(a, ControlAction::SpawnAttempt { .. }))
            .count(),
        1
    );
    assert_eq!(status(&mut s, OTHER)["phase"], "attempting");
    assert_eq!(status(&mut s, third)["waitsFor"], json!(["slot:sandbox"]));
}

#[tokio::test]
async fn r2_05_pending_cleanup_reports_cancel_unjoined_after_grace() {
    use crate::exec_core::ControlEvent;
    let dir = root("cleanup-grace");
    let (_host, mut s, _calls) = gateway_session(&dir.0, false, true).await;
    seed_stop(&s.shared_receipts, ID);
    start_import(&mut s, true, false).await;
    join(&mut s).await;
    send(&mut s, 3, vec![sandbox(ID, Absent), import(Run, true)]).await;
    assert_eq!(status(&mut s, ID)["phase"], "releasing");

    // Hold the real completion message across T22 and T23.
    let message = timeout(LIMIT, s.owner_rx.recv()).await.unwrap().unwrap();
    assert!(matches!(
        &message,
        crate::workers::ControlPublicationMsg::ReleaseCleanupCompleted {
            outcome: Ok(()),
            ..
        }
    ));
    let due =
        s.clock.now() + Duration::from_millis(crate::contract::DEADLINE_SANDBOX_RELEASE_MS + 1);
    let actions = s.control.step(ControlEvent::Tick, due);
    s.apply_control_actions(actions, None, None).unwrap();
    assert_ne!(status(&mut s, ID)["step"], "cancel_unjoined");
    let grace = due + Duration::from_millis(crate::contract::Contract::CANCEL_JOIN_GRACE_MS + 1);
    let actions = s.control.step(ControlEvent::Tick, grace);
    s.apply_control_actions(actions, None, None).unwrap();
    let report = status(&mut s, ID);
    assert_eq!(report["phase"], "releasing");
    assert_eq!(report["step"], "cancel_unjoined");
    s.handle_owner_msg(message, None, None).unwrap();
    assert_eq!(status(&mut s, ID)["phase"], "absent");
}

#[tokio::test]
async fn r2_05_queued_publication_has_one_live_owner() {
    if run_in_child() {
        return;
    }
    let dir = root("publication-owner");
    let (_host, mut s, _calls) = gateway_session(&dir.0, false, true).await;
    points::clear_material_unit_observations();
    start_import(&mut s, true, false).await;
    timeout(LIMIT, async {
        while s.owner_rx.is_empty() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("expected an owner publication");
    let queued = points::observe_material_units()
        .into_iter()
        .find(|unit| {
            unit.kind == points::MaterialUnitKind::QueuedPublication
                && !unit.revoked
                && !unit.read_denied
                && !unit.scrubbed
        })
        .expect("live queued publication");
    assert_eq!(s.owner_rx.len(), 1);
    s.shutdown_and_drain("outer_session_terminal").await;
    assert_eq!(
        queued.live_worker_refs, 1,
        "queued provider material still shared with worker handles"
    );
    let ended = points::observe_material_units()
        .into_iter()
        .find(|unit| unit.id == queued.id)
        .unwrap();
    assert!(ended.scrubbed && ended.read_denied);
}

#[tokio::test]
async fn r2_05_shutdown_leaves_no_cleanup_completion_queued() {
    let dir = root("end-during-release");
    let (_host, mut s, _calls) = gateway_session(&dir.0, false, true).await;
    seed_stop(&s.shared_receipts, ID);
    start_import(&mut s, true, false).await;
    join(&mut s).await;
    assert_eq!(s.control.provider_material_count(ID), 1);
    let view = s.control.provider_secret_views(ID).pop().unwrap();
    assert!(view.byte_len().unwrap() > 0);
    let observed = view.wipe_observer();
    drop(view);
    send(&mut s, 3, vec![sandbox(ID, Absent), import(Run, true)]).await;
    assert_eq!(status(&mut s, ID)["phase"], "releasing");

    // The current-thread runtime has not polled the cleanup task yet.
    // Its completion must not enter the queue once shutdown starts.
    s.shutdown_and_drain("outer_session_terminal").await;
    assert!(observed.is_wiped() && s.cleanup_tasks.is_empty());
    assert_eq!(
        s.owner_rx.len(),
        0,
        "owner message left after cleanup joined"
    );
    assert!(s.owner_rx.is_closed());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 5)]
async fn r2_05_shutdown_refuses_late_provider_publication() {
    if run_in_child() {
        return;
    }
    let dir = root("late-publication");
    let (_bridge, monitor, probe, end) = held_monitor().await;
    let (mut host, _) = EpochCoordinator::collection_fixture(&dir.0);
    host.fixture_invalidation_reports(&dir.0);
    let _calls = gateway_mode(&mut host, false, true).await;
    let receipts = SharedReceiptStore::try_new(open(&dir.0, host.physical_epoch())).unwrap();
    let mut s = fixture::session_with_store(&host, receipts);
    seed_resident(&mut s, Some(monitor), false, None);

    points::clear_material_unit_observations();
    start_import(&mut s, true, false).await;
    // Take the real proposal before the owner handles it. Forward it through
    // the same session's provider publisher on its first poll during shutdown.
    let message = timeout(LIMIT, s.owner_rx.recv()).await.unwrap().unwrap();
    let crate::workers::ControlPublicationMsg::Publish {
        key,
        proposal,
        reply,
    } = message
    else {
        panic!("expected provider publication");
    };
    assert!(matches!(
        &proposal,
        crate::exec_core::PublicationProposal::NewProviderMaterial { .. }
    ));
    let publisher = crate::workers::TransferImportWorkerDeps::for_session(
        s.worker_env.client.clone(),
        s.worker_env.physical_epoch.clone(),
        s.worker_env.docker_socket.clone(),
        s.owner_bridge.clone(),
        s.worker_env.file_staging_root.clone(),
        s.sandbox_deps.vault.clone(),
        None,
    )
    .provider_publisher
    .unwrap();
    let mut send = publisher.publish(key, proposal);
    let id = points::observe_material_units()
        .into_iter()
        .find(|unit| unit.kind == points::MaterialUnitKind::QueuedPublication)
        .expect("publication ready")
        .id;
    assert!(s.owner_rx.is_empty());

    // Hold the monitor so shutdown stays pending across the send.
    let sent = {
        let mut drain = Box::pin(s.shutdown_and_drain("outer_session_terminal"));
        std::future::poll_fn(|cx| {
            assert!(std::future::Future::poll(drain.as_mut(), cx).is_pending());
            std::task::Poll::Ready(())
        })
        .await;
        assert!(!probe.is_finished());
        let result =
            std::future::poll_fn(|cx| std::task::Poll::Ready(send.as_mut().poll(cx))).await;
        end.send(()).expect("monitor hold expired");
        timeout(LIMIT, drain)
            .await
            .expect("shutdown did not finish");
        result
    };
    assert!(probe.is_finished() && s.cleanup_tasks.is_empty());
    let unit = points::observe_material_units()
        .into_iter()
        .find(|unit| unit.id == id)
        .expect("late publication at shutdown return");
    assert_eq!(
        s.owner_rx.len(),
        0,
        "late publication queued after shutdown: wiped={}, refs={}",
        unit.scrubbed,
        unit.live_worker_refs
    );
    assert!(
        unit.scrubbed,
        "late publication still live at shutdown return"
    );
    assert!(s.owner_rx.is_closed());
    let std::task::Poll::Ready(decision) = sent else {
        panic!("late publication waiting for a reply after shutdown");
    };
    assert!(matches!(
        &decision,
        crate::exec_core::PublicationDecision::Revoked(
            crate::exec_core::PublicationRefusal::EpochInvalidated
        )
    ));
    let _ = reply.send(decision);
}
