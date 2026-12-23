//! The Host talks only to the Core whose certificate it can verify.

use std::time::Duration;

use rustls::pki_types::ServerName;
use rustls::{CertificateError, ClientConnection, Error};
use tokio::net::TcpListener;
use tokio::time::Instant;

use super::session_test_peer::FixtureRoot;
use super::test_support::certificates::{Certificates, first_plaintext};
use crate::epoch_runtime::EpochCoordinator;
use crate::session::{
    OuterSessionDisposition, TlsTrustMaterial, build_verified_tls_client_config,
    prepare_verified_session_transport,
};

/// Connects a new Host to a Core that presents the fixture certificate.
///
/// Returns what the server received inside TLS, and the failure of a Host that ended.
async fn connect(
    certificates: &Certificates,
    host: &str,
    trust: &TlsTrustMaterial,
) -> (
    Result<Vec<u8>, String>,
    Option<crate::NanoHostRunFailure>,
    bool,
) {
    let root = FixtureRoot::new("core-identity");
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("https://{host}:{}", listener.local_addr().unwrap().port());
    let mut inputs = crate::tests::loopback_session_inputs(&root.0, "http://127.0.0.1:1");
    inputs.transport = prepare_verified_session_transport(&url, trust).unwrap();
    inputs.rendezvous_url = url;
    let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
    coordinator.fixture_invalidation_reports(&root.0);
    let deadline = Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT;
    let session = crate::run_sessions_fixture(inputs, coordinator, None, deadline);
    let server = async {
        let (mut socket, _) = listener.accept().await.unwrap();
        first_plaintext(&mut socket, &mut certificates.server()).await
    };
    // The end of the test drops the session, which also fences, so each arm looks before that.
    let fenced = || root.0.join("fence-started").is_file();
    tokio::time::timeout(Duration::from_secs(10), async {
        tokio::pin!(session, server);
        tokio::select! {
            biased;
            received = &mut server => match received {
                Ok(plaintext) => (Ok(plaintext), None, fenced()),
                refused => {
                    let failure = session.await.err();
                    (refused, failure, fenced())
                }
            },
            ended = &mut session => (server.await, ended.err(), fenced()),
        }
    })
    .await
    .expect("the Host must not wait for its startup limit")
}

/// The certificate rule that the production configuration applies to the fixture certificate.
fn refusal(certificates: &Certificates, host: &'static str, trust: &TlsTrustMaterial) -> Error {
    let config = build_verified_tls_client_config(trust).unwrap();
    let mut client = ClientConnection::new(config, ServerName::try_from(host).unwrap()).unwrap();
    let mut server = certificates.server();
    let mut hello = Vec::new();
    client.write_tls(&mut hello).unwrap();
    server.read_tls(&mut hello.as_slice()).unwrap();
    server.process_new_packets().unwrap();
    let mut answer = Vec::new();
    while server.wants_write() {
        server.write_tls(&mut answer).unwrap();
    }
    let mut answer = answer.as_slice();
    while !answer.is_empty() {
        client.read_tls(&mut answer).unwrap();
        if let Err(error) = client.process_new_packets() {
            return error;
        }
    }
    panic!("the certificate was accepted")
}

#[tokio::test]
async fn an_unknown_ca_or_a_wrong_name_ends_the_host_before_it_sends_anything() {
    let certificates = Certificates::new();
    let trusted = certificates.trust();

    // Control: with the right CA and the right name the same server receives the request.
    let (received, failure, fenced) = connect(&certificates, "localhost", &trusted).await;
    assert!(received.unwrap().starts_with(b"PRI * HTTP/2.0"));
    assert!(failure.is_none() && !fenced);

    let unknown_ca = TlsTrustMaterial::Platform;
    assert_eq!(
        refusal(&certificates, "localhost", &unknown_ca),
        Error::InvalidCertificate(CertificateError::UnknownIssuer)
    );
    assert!(matches!(
        refusal(&certificates, "127.0.0.1", &trusted),
        Error::InvalidCertificate(
            CertificateError::NotValidForName | CertificateError::NotValidForNameContext { .. }
        )
    ));
    for (cause, host, trust) in [
        ("unknown CA", "localhost", &unknown_ca),
        ("wrong name", "127.0.0.1", &trusted),
    ] {
        // The server took the connection and got no byte of a request, so also no Token.
        let (received, failure, fenced) = connect(&certificates, host, trust).await;
        received.expect_err(cause);
        let Some(crate::NanoHostRunFailure::OuterSession(failure)) = failure else {
            panic!("{cause}: the Host must end with a session failure");
        };
        assert_eq!(
            failure.reason(),
            "nanohost NanoCore TLS certificate verification failed",
            "{cause}"
        );
        assert_eq!(failure.disposition(), OuterSessionDisposition::Terminal);
        assert_eq!(failure.reconnect_after(), None);
        assert!(fenced, "{cause}: the partial Epoch must be fenced");
    }
}
