//! S5 Step 5 (#879) loopback HTTP/2 fixture body-read witnesses.
//!
//! Governing card: s5-invariants.md (Build order step 5, #879).
//! Evidence model: issue-879-ledger.md.
//!
//! Verifies the three loopback h2 fixture body-read conditions:
//! 1. Delivering DATA only after HEADERS requires driving `connection.poll_closed(cx)`.
//! 2. Remote `CANCEL` is accepted only for an explicitly trailing effect poll, never strict reads.
//! 3. Raw `REFUSED_STREAM` followed immediately by peer EOF in the same connection poll must
//!    fail the fixture rather than exiting cleanly on `Poll::Ready(Ok(()))` (red on base `557847459`).

use std::future::poll_fn;
use std::task::Poll;
use std::time::Duration;

use bytes::Bytes;
use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, TcpStream};

/// Models the base `main.rs:2181-2209` inline connection-poll loop before #879 lands.
/// Note: when `connection.poll_closed(cx)` returns `Poll::Ready(Ok(()))` alongside a peer
/// `RST_STREAM` frame, this base pattern exits with `Ok(None)` without re-polling `body.poll_data`.
async fn base_inline_fixture_body_read<T>(
    connection: &mut h2::server::Connection<T, Bytes>,
    body: &mut h2::RecvStream,
    is_trailing_effect_poll: bool,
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
                    result.expect("Core peer connection");
                    Poll::Ready(None)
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
                if is_trailing_effect_poll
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

#[tokio::test(flavor = "current_thread")]
async fn s5_879_drives_data_after_headers() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (headers_seen_tx, headers_seen_rx) = tokio::sync::oneshot::channel::<()>();

    let server = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let mut connection = h2::server::handshake(socket).await.unwrap();
        let (request, mut respond) = connection.accept().await.unwrap().unwrap();
        let _ = headers_seen_tx.send(());
        let mut body = request.into_body();
        let bytes = base_inline_fixture_body_read(&mut connection, &mut body, false)
            .await
            .unwrap()
            .expect("DATA after HEADERS must complete");
        respond
            .send_response(
                http::Response::builder().status(204).body(()).unwrap(),
                true,
            )
            .unwrap();
        let _ = poll_fn(|cx| connection.poll_closed(cx)).await;
        bytes
    });

    let client_stream = TcpStream::connect(addr).await.unwrap();
    let (mut send_request, client_conn) = h2::client::handshake(client_stream).await.unwrap();
    let driver = tokio::spawn(async move {
        let _ = client_conn.await;
    });
    let request = http::Request::builder()
        .method("POST")
        .uri("http://127.0.0.1/api/nanohost/transport/session/readiness")
        .body(())
        .unwrap();
    let (response_fut, mut send_stream) = send_request.send_request(request, false).unwrap();
    headers_seen_rx.await.unwrap();
    send_stream
        .send_data(Bytes::from_static(b"{\"ok\":true}"), true)
        .unwrap();
    let response = response_fut.await.unwrap();
    assert_eq!(response.status(), 204);
    drop(send_request);
    driver.abort();
    let received = tokio::time::timeout(Duration::from_secs(5), server)
        .await
        .expect("driven body read must not stall")
        .unwrap();
    assert_eq!(received, b"{\"ok\":true}");
}

#[tokio::test(flavor = "current_thread")]
async fn s5_879_trailing_remote_cancel_distinguished_from_strict_read() {
    for is_trailing in [false, true] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (headers_seen_tx, headers_seen_rx) = tokio::sync::oneshot::channel::<()>();

        let server = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let mut connection = h2::server::handshake(socket).await.unwrap();
            let (request, _respond) = connection.accept().await.unwrap().unwrap();
            let _ = headers_seen_tx.send(());
            let mut body = request.into_body();
            base_inline_fixture_body_read(&mut connection, &mut body, is_trailing).await
        });

        let client_stream = TcpStream::connect(addr).await.unwrap();
        let (mut send_request, client_conn) = h2::client::handshake(client_stream).await.unwrap();
        let driver = tokio::spawn(async move {
            let _ = client_conn.await;
        });
        let request = http::Request::builder()
            .method("POST")
            .uri("http://127.0.0.1/api/nanohost/transport/effects/sandbox.create")
            .body(())
            .unwrap();
        let (_response_fut, mut send_stream) = send_request.send_request(request, false).unwrap();
        headers_seen_rx.await.unwrap();
        send_stream.send_reset(h2::Reason::CANCEL);
        let outcome = tokio::time::timeout(Duration::from_secs(5), server)
            .await
            .expect("cancel witness must finish")
            .unwrap();
        if is_trailing {
            assert!(
                outcome.is_ok(),
                "trailing effect poll accepts remote CANCEL"
            );
        } else {
            let err = outcome.expect_err("strict read must fail on remote CANCEL");
            assert_eq!(err.reason(), Some(h2::Reason::CANCEL));
        }
        driver.abort();
    }
}

/// Red witness on `557847459`: raw `REFUSED_STREAM` + TCP write-half EOF in the same connection
/// poll is swallowed by base `main.rs:2181-2191` because `connection.poll_closed(cx)` returns
/// `Poll::Ready(Ok(()))` without re-polling `body.poll_data(cx)`.
///
/// Flip to an ordinary passing test (remove `#[should_panic]`) when #879 lands the shared
/// `read_session_fixture_body` helper and binds this test to it.
#[tokio::test(flavor = "current_thread")]
#[should_panic(
    expected = "REFUSED_STREAM must fail even when EOF arrives in the same connection poll"
)]
async fn s5_879_refused_stream_with_same_poll_eof_must_fail() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (headers_seen_tx, headers_seen_rx) = tokio::sync::oneshot::channel::<()>();
    let (resume_read_tx, resume_read_rx) = tokio::sync::oneshot::channel::<()>();

    let server = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let mut connection = h2::server::handshake(socket).await.unwrap();
        let (request, _respond) = connection.accept().await.unwrap().unwrap();
        let _ = headers_seen_tx.send(());
        resume_read_rx.await.unwrap();
        let mut body = request.into_body();
        base_inline_fixture_body_read(&mut connection, &mut body, true).await
    });

    // Perform a minimal raw HTTP/2 client handshake on stream 1 so we can buffer one
    // RST_STREAM(REFUSED_STREAM) frame immediately followed by TCP write-half EOF.
    let mut raw_socket = TcpStream::connect(addr).await.unwrap();
    let preface_and_headers: &[u8] = &[
        // HTTP/2 client connection preface ("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n")
        b'P', b'R', b'I', b' ', b'*', b' ', b'H', b'T', b'T', b'P', b'/', b'2', b'.', b'0', b'\r',
        b'\n', b'\r', b'\n', b'S', b'M', b'\r', b'\n', b'\r', b'\n',
        // Client empty SETTINGS frame (type=0x4, flags=0x0, stream=0)
        0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00,
        // Client SETTINGS ACK (type=0x4, flags=0x1, stream=0)
        0x00, 0x00, 0x00, 0x04, 0x01, 0x00, 0x00, 0x00, 0x00,
        // HEADERS frame (length=3, type=0x1, flags=END_HEADERS(0x4), stream=1)
        // HPACK static table: 0x83 = :method POST, 0x86 = :scheme http, 0x84 = :path /
        0x00, 0x00, 0x03, 0x01, 0x04, 0x00, 0x00, 0x00, 0x01, 0x83, 0x86, 0x84,
    ];
    raw_socket.write_all(preface_and_headers).await.unwrap();
    headers_seen_rx.await.unwrap();

    // Write raw HTTP/2 RST_STREAM frame for stream_id = 1, error_code = REFUSED_STREAM (0x7),
    // then shut down the TCP write half so both the reset and EOF are buffered for one poll.
    let rst_stream_refused: [u8; 13] = [
        0x00, 0x00, 0x04, // length = 4
        0x03, // type = RST_STREAM
        0x00, // flags = 0
        0x00, 0x00, 0x00, 0x01, // stream_id = 1
        0x00, 0x00, 0x00, 0x07, // error_code = REFUSED_STREAM (7)
    ];
    raw_socket.write_all(&rst_stream_refused).await.unwrap();
    raw_socket.shutdown().await.unwrap();
    let _ = resume_read_tx.send(());

    let outcome = tokio::time::timeout(Duration::from_secs(5), server)
        .await
        .expect("refused-stream + EOF witness must finish")
        .unwrap();
    assert!(
        outcome.is_err(),
        "REFUSED_STREAM must fail even when EOF arrives in the same connection poll"
    );
}
