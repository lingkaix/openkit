//! Verified TLS works over a socket that takes and gives only a few bytes at a time.

use std::collections::VecDeque;
use std::io::{self, Cursor, Read, Write};
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use rustls::pki_types::ServerName;
use rustls::server::Acceptor;
use rustls::{ClientConnection, Connection, ServerConnection};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};

use crate::boundary_tests::test_support::certificates::{Certificates, first_plaintext};
use crate::session::{AsyncRustlsClientStream, TlsTrustMaterial, build_verified_tls_client_config};

const FOLLOWUP_REQUEST: &[u8] = b"fixture second request\n";
const FOLLOWUP_RESPONSE: &[u8] = b"fixture second response\n";

/// Transfer every encrypted byte during fixture setup through the real rustls interfaces.
fn transfer(from: &mut Connection, to: &mut Connection) {
    let mut bytes = Vec::new();
    while from.wants_write() {
        from.write_tls(&mut bytes).unwrap();
    }
    let mut input = Cursor::new(bytes.as_slice());
    while input.position() < bytes.len() as u64 {
        assert!(to.read_tls(&mut input).unwrap() > 0);
        to.process_new_packets()
            .expect("verified fixture handshake records");
    }
}

/// Complete normal CA and hostname verification before testing application-record input.
fn verified_pair(certificates: &Certificates) -> (ClientConnection, ServerConnection) {
    let client_config = build_verified_tls_client_config(&certificates.trust())
        .expect("exclusive fixture CA trust");
    let mut client = Connection::Client(
        ClientConnection::new(
            client_config,
            ServerName::try_from("fixture.local").unwrap(),
        )
        .unwrap(),
    );
    let mut server = Connection::Server(certificates.server());
    for _ in 0..16 {
        transfer(&mut client, &mut server);
        transfer(&mut server, &mut client);
        if !client.is_handshaking()
            && !server.is_handshaking()
            && !client.wants_write()
            && !server.wants_write()
        {
            break;
        }
    }
    assert!(
        !client.is_handshaking() && !server.is_handshaking(),
        "verified handshake must complete"
    );
    assert_eq!(client.alpn_protocol(), Some(b"h2".as_slice()));
    let Connection::Client(client) = client else {
        unreachable!()
    };
    let Connection::Server(mut server) = server else {
        unreachable!()
    };
    server.set_buffer_limit(None);
    (client, server)
}

/// A real rustls server with deterministic encrypted read boundaries and a second exchange.
struct RecordSocket {
    server: ServerConnection,
    encrypted: VecDeque<u8>,
    fragments: &'static [usize],
    read_sizes: Vec<usize>,
    request: Vec<u8>,
    responded: bool,
}

impl RecordSocket {
    fn flush_server(&mut self) {
        let mut bytes = Vec::new();
        while self.server.wants_write() {
            self.server.write_tls(&mut bytes).unwrap();
        }
        self.encrypted.extend(bytes);
    }
}

impl AsyncRead for RecordSocket {
    fn poll_read(
        mut self: Pin<&mut Self>,
        _cx: &mut Context<'_>,
        output: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if self.encrypted.is_empty() {
            return Poll::Pending;
        }
        let limit = self.fragments[self.read_sizes.len() % self.fragments.len()];
        let count = limit.min(output.remaining()).min(self.encrypted.len());
        for _ in 0..count {
            output.put_slice(&[self.encrypted.pop_front().unwrap()]);
        }
        self.read_sizes.push(count);
        Poll::Ready(Ok(()))
    }
}

impl AsyncWrite for RecordSocket {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        input: &[u8],
    ) -> Poll<io::Result<usize>> {
        let consumed = self.server.read_tls(&mut Cursor::new(input))?;
        self.server
            .process_new_packets()
            .map_err(io::Error::other)?;
        let mut plaintext = [0; 512];
        loop {
            match self.server.reader().read(&mut plaintext) {
                Ok(0) => break,
                Ok(count) => self.request.extend_from_slice(&plaintext[..count]),
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                Err(error) => return Poll::Ready(Err(error)),
            }
        }
        if self.request.len() >= FOLLOWUP_REQUEST.len() && !self.responded {
            assert_eq!(
                self.request, FOLLOWUP_REQUEST,
                "second request must be exact and occur once"
            );
            self.responded = true;
            self.server.writer().write_all(FOLLOWUP_RESPONSE)?;
        }
        self.flush_server();
        cx.waker().wake_by_ref();
        Poll::Ready(Ok(consumed))
    }

    fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }
}

/// Assert exact continuity and a clean next request/response on the same verified connection.
async fn assert_record_continuity(fragments: &'static [usize]) {
    let certificates = Certificates::new();
    let (client, mut server) = verified_pair(&certificates);
    let expected: Vec<u8> = (0..65_536).map(|index| (index % 251) as u8).collect();
    server.writer().write_all(&expected).unwrap();
    let mut socket = RecordSocket {
        server,
        encrypted: VecDeque::new(),
        fragments,
        read_sizes: Vec::new(),
        request: Vec::new(),
        responded: false,
    };
    socket.flush_server();
    assert!(
        socket.encrypted.len() > 16_384,
        "fixture must offer multiple coalesced TLS records, beyond the initial 4096-byte rustls intake"
    );
    let mut stream = AsyncRustlsClientStream {
        socket,
        connection: client,
        pending_tls: Vec::new(),
        pending_tls_offset: 0,
    };
    let mut observed = vec![0; expected.len()];
    let result =
        tokio::time::timeout(Duration::from_secs(5), stream.read_exact(&mut observed)).await;
    assert!(
        matches!(result, Ok(Ok(_))),
        "verified TLS payload must survive every encrypted-read suffix; result={result:?}, actual socket reads={:?}",
        stream.socket.read_sizes
    );
    assert_eq!(
        observed, expected,
        "verified TLS plaintext must remain exact, ordered and unduplicated"
    );
    stream.write_all(FOLLOWUP_REQUEST).await.unwrap();
    stream.flush().await.unwrap();
    let mut response = vec![0; FOLLOWUP_RESPONSE.len()];
    tokio::time::timeout(Duration::from_secs(5), stream.read_exact(&mut response))
        .await
        .expect("second exchange deadline")
        .expect("second exchange TLS continuity");
    assert_eq!(response, FOLLOWUP_RESPONSE);
    assert!(stream.socket.responded);
    stream.socket.server.send_close_notify();
    stream.socket.flush_server();
    let mut extra = [0; 1];
    let count = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut extra))
        .await
        .expect("clean TLS close deadline")
        .expect("clean verified TLS close");
    assert_eq!(
        count, 0,
        "no plaintext may be duplicated after the second response"
    );
}

#[tokio::test]
async fn tls_io_coalesced_records_preserve_large_payload_and_next_exchange() {
    assert_record_continuity(&[16_384]).await;
}

#[tokio::test]
async fn tls_io_fragmented_records_preserve_large_payload_and_next_exchange() {
    assert_record_continuity(&[1, 7, 127, 1021]).await;
}

/// The socket takes at most seven bytes before it asks the client to wait.
#[tokio::test]
async fn tls_handshake_completes_over_partial_writes() {
    let certificates = Certificates::new();
    let (client_io, mut server_io) = tokio::io::duplex(7);
    let config = build_verified_tls_client_config(&certificates.trust()).unwrap();
    let mut client = AsyncRustlsClientStream {
        socket: client_io,
        connection: ClientConnection::new(config, ServerName::try_from("localhost").unwrap())
            .unwrap(),
        pending_tls: Vec::new(),
        pending_tls_offset: 0,
    };
    let mut server = certificates.server();
    let request = async {
        std::future::poll_fn(|cx| client.poll_handshake(cx))
            .await
            .expect("verified handshake");
        assert!(!client.connection.is_handshaking());
        client.write_all(FOLLOWUP_REQUEST).await.unwrap();
        client.flush().await.unwrap();
    };
    let (received, ()) = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(first_plaintext(&mut server_io, &mut server), request)
    })
    .await
    .expect("a partial write must not stop the handshake");
    assert_eq!(received.unwrap(), FOLLOWUP_REQUEST);
}

/// The first message of the client carries the list, so the choice of a server cannot hide an entry.
#[test]
fn both_trust_sources_offer_only_http2() {
    let certificates = Certificates::new();
    for trust in [TlsTrustMaterial::Platform, certificates.trust()] {
        let config = build_verified_tls_client_config(&trust).unwrap();
        let name = ServerName::try_from("localhost").unwrap();
        let mut client = ClientConnection::new(config, name).unwrap();
        let mut hello = Vec::new();
        client.write_tls(&mut hello).unwrap();
        let mut acceptor = Acceptor::default();
        acceptor.read_tls(&mut hello.as_slice()).unwrap();
        let Ok(Some(accepted)) = acceptor.accept() else {
            panic!("the first message must be a complete client hello");
        };
        let offered: Vec<_> = accepted.client_hello().alpn().unwrap().collect();
        assert_eq!(offered, [b"h2"]);
    }
}
