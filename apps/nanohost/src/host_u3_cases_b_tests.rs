//! NanoHost object contract. Use the real receipt writer, scheduler and
//! Docker HTTP ingress. The daemon is a local Unix socket under the fixture.
use crate::create_receipt_witness_tests as fixture;
use crate::docker_ingress::DockerIngress;
use crate::exec_ctx::Clock;
use crate::guarded_mutation::{GuardedReceiptSettlement, ReceiptKey, ReceiptStoreAccess};
use crate::host_control::ControlAction;
use crate::host_u3_cases_a_tests::{ID, LIMIT, OTHER, frame, open, root, session, status};
use crate::object_contract::{
    HostDesiredObject, HostObjectKind,
    HostObjectWant::{Absent, Run},
};
use crate::receipt_store::SharedReceiptStore;
use crate::release_recut_tests::sandbox;
use serde_json::json;
use std::fs;
use std::path::Path;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};
use tokio::time::timeout;

fn seed_stop(store: &SharedReceiptStore, id: &str) -> String {
    let object = sandbox(id, Absent);
    let request = object.spec["deleteRequestId"].as_str().unwrap().to_owned();
    let key = ReceiptKey::Stop {
        delete_request_id: request.clone(),
        sandbox_id: id.into(),
        incarnation_id: id.into(),
    };
    store.write_admitted(&key).unwrap();
    store
        .write_settled(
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

async fn create(socket: &Path, scope: &str, name: &str, native: &str) -> u16 {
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

use crate::{SessionControlLoop, epoch_coordinator::EpochCoordinator};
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
        (crate::openshell_address::INCARNATION_LABEL, ID),
        (crate::openshell_address::EPOCH_LABEL, EPOCH),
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

fn config_response() -> Bytes {
    let base = crate::openshell_provider_delivery::prepare_static_binding(&intent())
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

// A real gRPC connection. Keep GetSandbox pending for the timing check,
// otherwise end the last call without confirming the provider change.
async fn gateway(host: &mut EpochCoordinator, hold: bool) -> UnboundedReceiver<String> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let (tx, rx) = unbounded_channel();
    tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let mut conn = h2::server::handshake(socket).await.unwrap();
        while let Some(Ok((request, mut reply))) = conn.accept().await {
            let method = request.uri().path().rsplit('/').next().unwrap();
            if tx.send(method.to_owned()).is_err() {
                break;
            }
            if hold {
                let _ = conn.accept().await;
                break;
            }
            let headers = http::Response::builder().header("content-type", "application/grpc");
            let bytes = match method {
                "GetSandbox" => ready_response(),
                "Health" => {
                    let version = crate::openshell_release::version().unwrap();
                    grpc_frame([vec![8, 1, 18, version.len() as u8], version.into_bytes()].concat())
                }
                "GetSandboxConfig" => config_response(),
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

fn import(want: crate::object_contract::HostObjectWant, provider: bool) -> HostDesiredObject {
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

async fn start_import(s: &mut SessionControlLoop, provider: bool, partial: bool) {
    let object = import(Run, provider);
    let (client, server) = tokio::io::duplex(8192);
    let (sender, connection) = h2::client::handshake(client).await.unwrap();
    tokio::spawn(connection);
    let event = frame(s, 2, vec![sandbox(ID, Run), object.clone()]).await;
    let actions = s.control.step(event, s.clock.now());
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

async fn with_gateway(
    dir: &Path,
    hold: bool,
) -> (
    EpochCoordinator,
    SessionControlLoop,
    UnboundedReceiver<String>,
) {
    let (mut host, _) = EpochCoordinator::collection_fixture(dir);
    host.fixture_invalidation_reports(dir);
    let calls = gateway(&mut host, hold).await;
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
    crate::host_u3_cases_a_tests::join(&mut s).await;
    assert_eq!(delta, 0, "driver wrote staged bytes while stopping import");
}

#[tokio::test]
async fn withdrawal_during_body() {
    if crate::host_u3_cases_a_tests::run_in_child() {
        return;
    }
    let dir = root("partial");
    let (_host, mut s) = session(&dir.0);
    fixture::resident(&mut s, "native-id".into());
    // Count staged bytes without opening a material unit.
    let staged = || {
        fs::read_dir("/proc/self/fd")
            .unwrap()
            .flatten()
            .filter_map(|entry| {
                let path = entry.path();
                let name = fs::read_link(&path).ok()?;
                if !name
                    .to_string_lossy()
                    .contains("memfd:openkit-private-import")
                {
                    return None;
                }
                Some(fs::metadata(path).ok()?.len())
            })
            .sum::<u64>()
    };
    assert_eq!(staged(), 0);
    start_import(&mut s, false, true).await;
    timeout(LIMIT, async {
        while staged() != 2 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("two staged bytes");
    crate::host_u3_cases_a_tests::send(&mut s, 3, vec![sandbox(ID, Run), import(Absent, false)])
        .await;
    let remaining = staged();
    crate::host_u3_cases_a_tests::join(&mut s).await;
    assert_eq!(staged(), 0);
    assert_eq!(remaining, 0, "staged bytes remained available until join");
}
