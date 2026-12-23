//! The time limit of a connection start, and its end once the session is ready.

use crate::contract::{NANOHOST_TRANSPORT_REVISION, NANOHOST_TRANSPORT_REVISION_HEADER};
use crate::exec_core::{CredentialSelectionContext, CredentialSlot};
use crate::session::*;
use bytes::Bytes;
use http::Response;
use rustls::ClientConnection;
use rustls::pki_types::ServerName;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite};

fn test_startup_deadline() -> tokio::time::Instant {
    tokio::time::Instant::now() + std::time::Duration::from_secs(120)
}

fn test_outer_credentials() -> (CredentialSelectionContext, CredentialPresentationOutcome) {
    let context = CredentialSelectionContext {
        identity_id: "nanohost-a".to_string(),
        deployment_id: "deployment-a".to_string(),
    };
    let presentation = CredentialPresentationOutcome::Presented {
        slot: CredentialSlot::A,
        token_id: "token-a".to_string(),
        secret: "okt_FAKE_714a".to_string(),
    };
    (context, presentation)
}

#[tokio::test]
async fn native_tls_silent_peer_expires_at_connection_startup_deadline() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!(
        "https://localhost:{}",
        listener.local_addr().unwrap().port()
    );
    let transport =
        prepare_verified_session_transport(&origin, &TlsTrustMaterial::Platform).unwrap();
    let startup_deadline = tokio::time::Instant::now() + Duration::from_millis(100);
    let (result, accepted) = tokio::time::timeout(Duration::from_secs(2), async {
        // The accepted socket stays open while the production connector receives no TLS response.
        tokio::join!(
            connect_verified_session_transport(&origin, &transport, startup_deadline),
            listener.accept(),
        )
    })
    .await
    .expect("the existing absolute startup deadline must bound eager TLS negotiation");
    let _silent_peer = accepted.expect("the local peer must accept TCP before TLS stalls");
    match result {
        Err(reason) => assert_eq!(reason, "nanohost NanoCore rendezvous timed out"),
        Ok(_) => panic!("a silent TLS peer cannot produce a verified connection"),
    }
}

#[tokio::test(start_paused = true)]
async fn silent_tls_and_http2_peers_fail_within_session_startup_bound() {
    for capacity in [1, 4096] {
        for reconnect_after in [None, Some(7)] {
            let (socket, _silent_peer) = tokio::io::duplex(capacity);
            assert_silent_startup(socket, reconnect_after, Duration::ZERO).await;
            let (socket, _silent_peer) = tokio::io::duplex(capacity);
            let config = build_verified_tls_client_config(&TlsTrustMaterial::Platform).unwrap();
            assert_silent_startup(
                AsyncRustlsClientStream {
                    socket,
                    connection: ClientConnection::new(
                        config,
                        ServerName::try_from("localhost").unwrap(),
                    )
                    .unwrap(),
                    pending_tls: Vec::new(),
                    pending_tls_offset: 0,
                },
                reconnect_after,
                Duration::ZERO,
            )
            .await;
        }
    }
}

/// A silent peer cannot grant readiness or hold startup open indefinitely.
async fn assert_silent_startup<IO: AsyncRead + AsyncWrite + Unpin + Send + 'static>(
    io: IO,
    reconnect_after: Option<u64>,
    connection_elapsed: Duration,
) {
    let started = tokio::time::Instant::now();
    let startup_deadline = started + Duration::from_secs(120);
    tokio::time::advance(connection_elapsed).await;
    let (context, presentation) = test_outer_credentials();
    let failure = tokio::time::timeout(
        Duration::from_secs(121) - connection_elapsed,
        run_outer_session(
            io,
            "https://localhost",
            &context,
            &presentation,
            reconnect_after,
            (
                "hepoch_019af584-0000-7abc-8123-456789abcdef",
                &"b".repeat(64),
                startup_deadline,
                None,
                || Ok(None),
            ),
            |_, _| async { panic!("silent peer cannot reach readiness") },
        ),
    )
    .await
    .expect("session owner must bound TLS and HTTP/2 startup")
    .expect_err("silent peer must fail closed");
    assert_eq!(
        failure.disposition(),
        if reconnect_after.is_some() {
            OuterSessionDisposition::Reconnect
        } else {
            OuterSessionDisposition::Terminal
        }
    );
    assert_eq!(failure.reconnect_after(), reconnect_after);
    assert_eq!(
        tokio::time::Instant::now() - started,
        Duration::from_secs(120)
    );
    assert_eq!(
        failure.reason(),
        "outer-session startup hard bound exceeded"
    );
}

#[tokio::test(start_paused = true)]
async fn ready_session_outlives_startup_deadline() {
    let (client, server) = tokio::io::duplex(4096);
    let peer = tokio::spawn(async move {
        let mut connection = h2::server::handshake(server).await.unwrap();
        while let Some(request) = connection.accept().await {
            let (mut request, mut response) = request.unwrap();
            while let Some(chunk) = request.body_mut().data().await {
                let chunk = chunk.unwrap();
                request
                    .body_mut()
                    .flow_control()
                    .release_capacity(chunk.len())
                    .unwrap();
            }
            if request.uri().path().ends_with("/admit") {
                let mut body = response
                    .send_response(
                        Response::builder()
                            .status(200)
                            .header(
                                NANOHOST_TRANSPORT_REVISION_HEADER,
                                NANOHOST_TRANSPORT_REVISION.trim(),
                            )
                            .body(())
                            .unwrap(),
                        false,
                    )
                    .unwrap();
                body.send_data(Bytes::from_static(br#"{"connectionGeneration":1,"identityId":"nanohost-a","deploymentId":"deployment-a","role":"authoritative","mayCarryWork":true}"#), true).unwrap();
            } else {
                response
                    .send_response(Response::builder().status(204).body(()).unwrap(), true)
                    .unwrap();
            }
        }
    });
    let (context, presentation) = test_outer_credentials();
    let startup_deadline = test_startup_deadline();
    let result = run_outer_session(
        client,
        "http://localhost",
        &context,
        &presentation,
        None,
        (
            "hepoch_019af584-0000-7abc-8123-456789abcdef",
            &"b".repeat(64),
            startup_deadline,
            None,
            || Ok(None),
        ),
        |_, _| async {
            tokio::time::sleep(Duration::from_secs(121)).await;
            Ok(())
        },
    )
    .await;
    assert_eq!(
        result.unwrap(),
        1,
        "ready sessions have no startup lifetime limit"
    );
    peer.abort();
}

#[tokio::test(start_paused = true)]
async fn elapsed_connection_budget_is_not_renewed_for_tls_or_http2() {
    let (socket, _silent_peer) = tokio::io::duplex(4096);
    assert_silent_startup(socket, None, Duration::from_secs(110)).await;
    let (socket, _silent_peer) = tokio::io::duplex(4096);
    let config = build_verified_tls_client_config(&TlsTrustMaterial::Platform).unwrap();
    assert_silent_startup(
        AsyncRustlsClientStream {
            socket,
            connection: ClientConnection::new(config, ServerName::try_from("localhost").unwrap())
                .unwrap(),
            pending_tls: Vec::new(),
            pending_tls_offset: 0,
        },
        None,
        Duration::from_secs(110),
    )
    .await;
}
