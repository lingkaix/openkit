use crate::boundary_tests::s5_h2_fixture_witness_tests::read_session_fixture_body;
use bytes::Bytes;
use http::{Method, Response, StatusCode};

pub(crate) fn collect_request_id() -> String {
    "ab".repeat(32)
}

#[allow(dead_code)]
#[derive(Clone, Copy)]
pub(crate) enum CollectResultScript {
    ChecksOnly,
    NoContent,
    NonemptyNoContent,
    EarlyReject,
    Status(StatusCode),
    CloseBeforeBody,
    CloseAfterOneChunk,
    CloseAfterBody,
    Reset,
}

pub(crate) struct CollectObserved {
    pub(crate) paths: Vec<String>,
    pub(crate) chunks: Vec<usize>,
    pub(crate) result_body: Vec<u8>,
    pub(crate) result_headers: Vec<(String, String)>,
}

pub(crate) async fn collect_transport(
    result_script: CollectResultScript,
    window: u32,
    frame: u32,
) -> (
    h2::client::SendRequest<Bytes>,
    tokio::task::JoinHandle<Result<(), h2::Error>>,
    tokio::task::JoinHandle<CollectObserved>,
) {
    let (client_io, server_io) = tokio::io::duplex(1024 * 1024);
    let server = tokio::spawn(async move {
        let mut connection = h2::server::Builder::new()
            .initial_window_size(window)
            .initial_connection_window_size(2 * 1024 * 1024)
            .max_frame_size(frame)
            .handshake(server_io)
            .await
            .expect("collect server handshake");
        let mut observed = CollectObserved {
            paths: Vec::new(),
            chunks: Vec::new(),
            result_body: Vec::new(),
            result_headers: Vec::new(),
        };
        let (mut request, mut respond) = connection.accept().await.unwrap().unwrap();
        assert_eq!(request.method(), Method::POST);
        if request.uri().path() == "/api/nanohost/transport/objects/bytes/collect-checks" {
            let mut body = request.into_body();
            let bytes = read_session_fixture_body(
                &mut connection,
                &mut body,
                false,
            )
            .await
            .unwrap()
            .unwrap();
            let request_body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            let id = request_body["objectId"].as_str().unwrap();
            assert_eq!(request_body, serde_json::json!({"objectId":id}));
            let checks = serde_json::json!({
                "runtimeEnv":[], "loopbackDigests":["0123456789abcdef".repeat(4), "fedcba9876543210".repeat(4)]
            });
            let response = Response::builder()
                .status(200)
                .header("x-openkit-object-id", id)
                .body(())
                .unwrap();
            respond
                .send_response(response, false)
                .unwrap()
                .send_data(Bytes::from(serde_json::to_vec(&checks).unwrap()), true)
                .unwrap();
            observed.paths.push("collect-checks".to_owned());
            if matches!(result_script, CollectResultScript::ChecksOnly) {
                assert!(connection.accept().await.transpose().unwrap().is_none());
                return observed;
            }
            (request, respond) = connection.accept().await.unwrap().unwrap();
            assert_eq!(request.headers()["x-openkit-object-id"], id);
        }
        assert_eq!(request.method(), Method::POST);
        assert_eq!(
            request.uri().path(),
            "/api/nanohost/transport/objects/bytes/collect"
        );
        observed.paths.push(request.uri().path().to_string());
        for (name, value) in request.headers() {
            if let Ok(text) = value.to_str() {
                observed
                    .result_headers
                    .push((name.as_str().to_string(), text.to_string()));
            }
        }
        match result_script {
            CollectResultScript::EarlyReject => {
                respond
                    .send_response(
                        Response::builder()
                            .status(StatusCode::BAD_REQUEST)
                            .body(())
                            .unwrap(),
                        true,
                    )
                    .unwrap();
                drop(respond);
                assert!(connection.accept().await.is_none());
                return observed;
            }
            CollectResultScript::CloseBeforeBody => return observed,
            CollectResultScript::Reset => {
                respond.send_reset(h2::Reason::CANCEL);
                return observed;
            }
            _ => {}
        }
        let mut body = request.into_body();
        loop {
            // A small H2 window needs the server connection polled while the
            // result body waits for more DATA frames after capacity is returned.
            let chunk = tokio::select! {
                chunk = body.data() => chunk,
                incoming = connection.accept() => {
                    assert!(incoming.is_none(), "unexpected concurrent collect stream");
                    None
                }
            };
            let Some(chunk) = chunk else {
                break;
            };
            let chunk = chunk.expect("result body");
            observed.chunks.push(chunk.len());
            observed.result_body.extend_from_slice(&chunk);
            body.flow_control()
                .release_capacity(chunk.len())
                .expect("result window");
            if matches!(result_script, CollectResultScript::CloseAfterOneChunk) {
                return observed;
            }
        }
        if matches!(result_script, CollectResultScript::CloseAfterBody) {
            return observed;
        }
        let status = match result_script {
            CollectResultScript::Status(status) => status,
            _ => StatusCode::NO_CONTENT,
        };
        let mut acknowledgement = respond
            .send_response(
                Response::builder()
                    .status(status)
                    .body(())
                    .expect("result response"),
                !matches!(result_script, CollectResultScript::NonemptyNoContent),
            )
            .expect("result send");
        if matches!(result_script, CollectResultScript::NonemptyNoContent) {
            acknowledgement
                .send_data(Bytes::from_static(b"unexpected"), true)
                .unwrap();
        }
        drop(acknowledgement);
        drop(respond);
        assert!(connection.accept().await.transpose().unwrap().is_none());
        observed
    });
    let (sender, mut connection) = h2::client::Builder::new()
        .max_frame_size(frame)
        .initial_window_size(1024 * 1024)
        .handshake(client_io)
        .await
        .expect("collect client handshake");
    // Apply the peer's advertised window before the first candidate DATA.
    let mut ping = connection.ping_pong().unwrap();
    let driver = tokio::spawn(connection);
    ping.ping(h2::Ping::opaque()).await.unwrap();
    (sender, driver, server)
}
