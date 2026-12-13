//! NanoCore-session owner role boundary.
//!
//! Owns the NanoHost-initiated authenticated NanoCore transport session:
//! rendezvous TLS classification, minimum verified-TLS client preparation,
//! presentation of S-2b-2 selected credential material via
//! `credential_slots::select_usable_credential`, and refusal to fall back to a
//! second slot after authentication rejection.
//!
//! This module does not invent a parallel credential framework or open
//! OpenShell/bridge/epoch paths. `sandbox_bridge` owns stock byte carriage and
//! its nested HTTP/2 session; this surface remains the fail-closed verified-TLS
//! presentation and credential boundary required for NanoHost→NanoCore admission.

#![allow(dead_code, clippy::assertions_on_constants)]

use std::future::Future;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use crate::epoch_coordinator::MemberFailureSignal;

tokio::task_local! {
    static MEMBER_FAILURE_WATCH: MemberFailureSignal;
}

/// Runs `future` where outer-session admission can observe member fencing.
pub(crate) async fn scope_member_failure<F: Future>(
    signal: MemberFailureSignal,
    future: F,
) -> F::Output {
    MEMBER_FAILURE_WATCH.scope(signal, future).await
}

fn member_failure_terminal(reconnect_after: Option<u64>) -> OuterSessionFailure {
    OuterSessionFailure::terminal(
        OuterSessionStage::Connect,
        OuterSessionOperation::None,
        None,
        "nanohost epoch member failed",
    )
    .with_reconnect_after(reconnect_after)
}

async fn member_failure_cancelled() {
    match MEMBER_FAILURE_WATCH.try_with(MemberFailureSignal::clone) {
        Ok(signal) => signal.cancelled().await,
        Err(_) => std::future::pending().await,
    }
}
use std::task::{Context, Poll};

use bytes::{Bytes, BytesMut};
use h2::server::SendResponse;
use http::{HeaderMap, Method, Request, Response, StatusCode};
use rustls::pki_types::{CertificateDer, ServerName, pem::PemObject};
use rustls::{ClientConfig, ClientConnection, RootCertStore};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;
use tokio::sync::{RwLock, Semaphore, watch};

use crate::credential_slots::{
    CredentialSelectionContext, CredentialSlot, SelectedCredential, SlotPairPaths,
    select_usable_credential,
};
use crate::epoch_coordinator::{MemberFailure, RuntimeEffectKind};
use crate::sandbox_bridge::{
    CONNECTION_RECEIVE_WINDOW_BYTES, INFERENCE_IN_FLIGHT_BYTES, OUTER_MAX_CONCURRENT_STREAMS,
    PER_STREAM_RECEIVE_WINDOW_BYTES, RetainedExportResult, RouteFamily,
    WORKER_CONTROL_IN_FLIGHT_BYTES, route_stream_limit,
};

/// Per-request capability collection bound, independent of the aggregate DATA reservation.
const CAPABILITY_BODY_MAX_BYTES: usize = 512 * 1024;

const FILE_DATA_BODY_MAX_BYTES: u64 = 256 * 1024 * 1024;
const FILE_DATA_APPLICATION_CHUNK_BYTES: usize = 64 * 1024;
const FILE_CONTENT_TYPE: &str = "application/octet-stream";
/// One source for the first-party native admission framing contract.
pub(crate) const NANOHOST_TRANSPORT_REVISION: &str =
    include_str!("../../nanocore/src/auth/nanohost-transport-revision.json");
/// Exact revision carriage on the single native admission exchange.
pub(crate) const NANOHOST_TRANSPORT_REVISION_HEADER: &str = "x-openkit-nanohost-transport-revision";
const REQUEST_ID_HEADER: &str = "x-openkit-request-id";
const ORIGIN_EPOCH_HEADER: &str = "x-openkit-origin-physical-epoch";
const SLOT_HEADER: &str = "x-openkit-slot";
const RELATIVE_PATH_HEADER: &str = "x-openkit-relative-path";
const ENTRY_KIND_HEADER: &str = "x-openkit-entry-kind";
const IMPORT_INCARNATION_HEADER: &str = "x-openkit-incarnation-id";
const IMPORT_ATTACHMENT_GENERATION_HEADER: &str = "x-openkit-attachment-generation";
const EXECUTABLE_HEADER: &str = "x-openkit-executable";
const SHA256_HEADER: &str = "x-openkit-sha256";
const BYTE_LENGTH_HEADER: &str = "x-openkit-byte-length";
const SANDBOX_BINDING_HEADER: &str = "x-openkit-sandbox-binding";
const SANDBOX_INTEGRATION_BINDING_HEADER: &str = "x-openkit-integration-binding";
const HARNESS_POLL_PATH: &str = "/worker-control/harness/poll";
const HARNESS_RESULT_PATH: &str = "/worker-control/harness/result";

/// Cloneable route projection bound to one authoritative outer H2 connection.
#[derive(Clone)]
pub struct OuterRouteProjection {
    target: Arc<RwLock<Option<OuterRouteTarget>>>,
}

/// Current authoritative outer target replaced in place across reconnects.
#[derive(Clone)]
struct OuterRouteTarget {
    authority: String,
    predecessor_fenced: watch::Sender<bool>,
    sender: h2::client::SendRequest<Bytes>,
    /// Outgoing route permits shared by every nested bridge on this physical session.
    route_permits: [Arc<Semaphore>; 3],
}

impl OuterRouteProjection {
    /// Creates one initially unbound projection retained for the Runtime Epoch.
    pub fn new() -> Self {
        Self {
            target: Arc::new(RwLock::new(None)),
        }
    }

    /// Rebinds route carriage to one admitted authoritative successor connection.
    pub async fn bind(&self, authority: &str, sender: h2::client::SendRequest<Bytes>) {
        let mut target = self.target.write().await;
        if let Some(predecessor) = target.as_ref() {
            predecessor.predecessor_fenced.send_replace(true);
        }
        let (predecessor_fenced, _) = watch::channel(false);
        *target = Some(OuterRouteTarget {
            authority: authority.trim_end_matches('/').to_string(),
            predecessor_fenced,
            sender,
            route_permits: [
                RouteFamily::WorkerControl,
                RouteFamily::Inference,
                RouteFamily::Capabilities,
            ]
            .map(|family| Arc::new(Semaphore::new(route_stream_limit(family)))),
        });
    }

    /// Projects one admitted nested request through the same ordinary outer path.
    ///
    /// # Errors
    ///
    /// Rejects a non-POST request, an oversized body, outer connection failure, cancellation, exhausted outer family capacity, or response delivery failure.
    /// The returned boolean is true only for an exact credential-free Harness poll accepted with empty `204`.
    /// Diagnostic writes are non-authorizing and ignore sink errors so they cannot replace the carriage outcome.
    pub async fn forward(
        &self,
        family: RouteFamily,
        request: Request<h2::RecvStream>,
        mut respond: SendResponse<Bytes>,
        sandbox_integration_binding_ref: &str,
        sandbox_binding_ref: &str,
    ) -> Result<bool, &'static str> {
        // Closed labels and stream identity only: never log URI queries, headers or bodies.
        let route = match request.uri().path() {
            HARNESS_POLL_PATH => "harness.poll",
            HARNESS_RESULT_PATH => "harness.result",
            "/worker-control/heartbeat" => "heartbeat",
            "/worker-control/events/append" => "event_append",
            "/worker-control/final-status" => "final_status",
            _ => match family {
                RouteFamily::WorkerControl => "worker_control",
                RouteFamily::Inference => "inference",
                RouteFamily::Capabilities => "capability",
            },
        };
        let stream_id = request.body().stream_id().as_u32();
        let started = std::time::Instant::now();
        if route != "harness.poll" {
            let _ = writeln!(
                std::io::stderr(),
                "nanohost carriage request route={route} binding={sandbox_integration_binding_ref:?} stream={stream_id} outcome=started"
            );
        }
        let result = async {
        let target = self
            .target
            .read()
            .await
            .clone()
            .ok_or("outer route connection unavailable")?;
        if request.method() != Method::POST {
            send_nested_status(&mut respond, StatusCode::METHOD_NOT_ALLOWED)?;
            return Err("sandbox route method rejected");
        }
        let path = request.uri().path().to_string();
        let forwarded_path = request
            .uri()
            .path_and_query()
            .map(|value| value.as_str().to_string())
            .ok_or("sandbox route path invalid")?;
        let expected_prefix = match family {
            RouteFamily::WorkerControl => "/worker-control/",
            RouteFamily::Inference => "/inference/",
            RouteFamily::Capabilities => "/capabilities/",
        };
        if !path.starts_with(expected_prefix) || path.starts_with("//") {
            send_nested_status(&mut respond, StatusCode::NOT_FOUND)?;
            return Err("sandbox route path rejected");
        }
        let private_harness_route = path == HARNESS_POLL_PATH || path == HARNESS_RESULT_PATH;
        if request.headers().contains_key(SANDBOX_BINDING_HEADER)
            || (private_harness_route
                && (request.headers().contains_key(http::header::AUTHORIZATION)
                    || request
                        .headers()
                        .contains_key(SANDBOX_INTEGRATION_BINDING_HEADER)
                    || request.headers().contains_key("x-openkit-harness-binding")))
        {
            send_nested_status(&mut respond, StatusCode::BAD_REQUEST)?;
            return Err("sandbox Harness route supplied a forbidden header");
        }
        let family_index = match family {
            RouteFamily::WorkerControl => 0,
            RouteFamily::Inference => 1,
            RouteFamily::Capabilities => 2,
        };
        let Ok(_outer_permit) = target.route_permits[family_index].try_acquire() else {
            send_nested_status(&mut respond, StatusCode::TOO_MANY_REQUESTS)?;
            return Err("outer route family saturated");
        };
        let body_limit = match family {
            RouteFamily::WorkerControl => WORKER_CONTROL_IN_FLIGHT_BYTES,
            RouteFamily::Inference => INFERENCE_IN_FLIGHT_BYTES,
            RouteFamily::Capabilities => CAPABILITY_BODY_MAX_BYTES,
        };
        let (parts, mut nested_body) = request.into_parts();
        let mut body = BytesMut::new();
        while let Some(chunk) = nested_body.data().await {
            let chunk = chunk.map_err(|_| "sandbox route body failed")?;
            if body.len() + chunk.len() > body_limit {
                send_nested_status(&mut respond, StatusCode::PAYLOAD_TOO_LARGE)?;
                return Err("sandbox route body exceeded bound");
            }
            nested_body
                .flow_control()
                .release_capacity(chunk.len())
                .map_err(|_| "sandbox route flow control failed")?;
            body.extend_from_slice(&chunk);
        }
        let initial_harness_poll =
            is_initial_harness_poll(&parts.method, &path, &parts.headers, &body);
        let mut builder = Request::builder()
            .method(parts.method)
            .uri(format!("{}{forwarded_path}", target.authority));
        for (name, value) in &parts.headers {
            builder = builder.header(name, value);
        }
        if private_harness_route {
            let binding = http::HeaderValue::from_str(sandbox_integration_binding_ref)
                .map_err(|_| "Harness binding header invalid")?;
            builder = builder.header(SANDBOX_INTEGRATION_BINDING_HEADER, binding);
        }
        if path == HARNESS_POLL_PATH {
            let binding = http::HeaderValue::from_str(sandbox_binding_ref)
                .map_err(|_| "Sandbox bridge binding header invalid")?;
            builder = builder.header(SANDBOX_BINDING_HEADER, binding);
        }
        let outer_request = builder
            .body(())
            .map_err(|_| "outer route request invalid")?;
        let mut predecessor_fenced = target.predecessor_fenced.subscribe();
        tokio::select! {
            biased;
            _ = predecessor_fenced.wait_for(|fenced| *fenced) => {
                Err("outer route predecessor fenced")
            }
            result = async move {
                // Observe cancellation through SendResponse until headers, then through the returned SendStream; h2 forbids polling SendResponse after send_response.
                // Retain the request handle through response relay so cancellation drops both outer stream halves and h2 sends CANCEL.
                let (outer_response, _outer_body) = tokio::select! {
                    biased;
                    _ = std::future::poll_fn(|cx| respond.poll_reset(cx)) => {
                        return Err("nested route cancelled");
                    }
                    result = async move {
                        let mut ready = target.sender.clone().ready().await
                            .map_err(|_| "outer route connection closed")?;
                        let (outer_response, mut outer_body) = ready
                            .send_request(outer_request, body.is_empty())
                            .map_err(|_| "outer route send failed")?;
                        if !body.is_empty() {
                            send_h2_bytes(&mut outer_body, body.freeze(), true).await?;
                        }
                        let outer_response = outer_response.await
                            .map_err(|_| "outer route response failed")?;
                        Ok::<_, &'static str>((outer_response, outer_body))
                    } => result?,
                };
                if route != "harness.poll" || outer_response.status() != StatusCode::NO_CONTENT {
                    let _ = writeln!(std::io::stderr(),"nanohost carriage response route={route} binding={sandbox_integration_binding_ref:?} stream={stream_id} status={}", outer_response.status().as_u16());
                }
                let accepted_initial_harness_poll =
                    initial_harness_poll && outer_response.status() == StatusCode::NO_CONTENT;
                let (response_parts, mut response_body) = outer_response.into_parts();
                let empty_poll_response = route == "harness.poll"
                    && response_parts.status == StatusCode::NO_CONTENT;
                let mut response_builder = Response::builder().status(response_parts.status);
                for (name, value) in &response_parts.headers {
                    response_builder = response_builder.header(name, value);
                }
                let response = response_builder
                    .body(())
                    .map_err(|_| "nested route response invalid")?;
                let mut nested_output = respond
                    .send_response(response, false)
                    .map_err(|_| "nested route response failed")?;
                let mut response_bytes = 0;
                loop {
                    let chunk = tokio::select! {
                        biased;
                        _ = std::future::poll_fn(|cx| nested_output.poll_reset(cx)) => {
                            return Err("nested route cancelled");
                        }
                        chunk = response_body.data() => chunk,
                    };
                    let Some(chunk) = chunk else { break; };
                    let chunk = chunk.map_err(|_| "outer route response failed")?;
                    response_bytes += chunk.len();
                    send_h2_bytes(&mut nested_output, chunk.clone(), false).await?;
                    response_body
                        .flow_control()
                        .release_capacity(chunk.len())
                        .map_err(|_| "outer route response flow control failed")?;
                }
                send_h2_bytes(&mut nested_output, Bytes::new(), true).await?;
                Ok((accepted_initial_harness_poll && response_bytes == 0, empty_poll_response && response_bytes == 0))
            } => result,
        }
        }.await;
        if !matches!(result, Ok((_, true))) {
            // Empty successful Harness polls are suppressed to bound idle logging.
            let _ = writeln!(
                std::io::stderr(),
                "nanohost carriage request route={route} binding={sandbox_integration_binding_ref:?} stream={stream_id} outcome={} code={:?} duration_ms={}",
                if result.is_ok() {
                    "completed"
                } else {
                    "failed"
                },
                result.as_ref().err(),
                started.elapsed().as_millis()
            );
        }
        result.map(|(ready, _)| ready)
    }
}

/// Sends one exact byte block after the peer grants stream capacity.
async fn send_h2_bytes(
    stream: &mut h2::SendStream<Bytes>,
    bytes: Bytes,
    end_stream: bool,
) -> Result<(), &'static str> {
    let mut offset = 0;
    while offset < bytes.len() {
        stream.reserve_capacity(bytes.len() - offset);
        let capacity = std::future::poll_fn(|context| stream.poll_capacity(context))
            .await
            .ok_or("H2 stream closed")?
            .map_err(|_| "H2 stream capacity failed")?;
        if capacity == 0 {
            continue;
        }
        let count = capacity.min(bytes.len() - offset);
        let last = offset + count == bytes.len();
        stream
            .send_data(bytes.slice(offset..offset + count), end_stream && last)
            .map_err(|_| "H2 stream data failed")?;
        offset += count;
    }
    if bytes.is_empty() && end_stream {
        stream
            .send_data(Bytes::new(), true)
            .map_err(|_| "H2 stream end failed")?;
    }
    Ok(())
}

/// Sends one bodyless nested failure response.
fn send_nested_status(
    respond: &mut SendResponse<Bytes>,
    status: StatusCode,
) -> Result<(), &'static str> {
    let response = Response::builder()
        .status(status)
        .body(())
        .map_err(|_| "nested route response invalid")?;
    respond
        .send_response(response, true)
        .map(|_| ())
        .map_err(|_| "nested route response failed")
}

/// With no whitespace or comma, a private binding survives header parsing byte-for-byte.
pub(crate) fn valid_sandbox_bridge_binding(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 512
        && value
            .bytes()
            .all(|byte| byte.is_ascii_graphic() && byte != b',')
}

/// Recognizes the known Integration-scoped poll eligible for the readiness latch.
fn is_initial_harness_poll(method: &Method, path: &str, headers: &HeaderMap, body: &[u8]) -> bool {
    if method != Method::POST
        || path != HARNESS_POLL_PATH
        || headers.contains_key(http::header::AUTHORIZATION)
        || headers.contains_key(SANDBOX_INTEGRATION_BINDING_HEADER)
        || headers.contains_key(SANDBOX_BINDING_HEADER)
        || headers.contains_key("x-openkit-harness-binding")
    {
        return false;
    }
    serde_json::from_slice::<serde_json::Value>(body)
        .ok()
        .is_some_and(|value| {
            value.as_object().is_some_and(|object| {
                object
                    .get("schemaVersion")
                    .and_then(serde_json::Value::as_u64)
                    == Some(2)
            })
        })
}

/// One exact command returned from a fixed private effect path (legacy test seam only).
#[cfg(test)]
pub struct PolledEffectCommand {
    /// Closed local owner selected by the request path, never by the body.
    pub kind: RuntimeEffectKind,
    /// Opaque owner-derived request identity echoed by NanoHost.
    pub request_id: String,
    /// Required original Epoch for a Create command.
    pub origin_physical_epoch: Option<String>,
    /// Operation-specific bounded body with the selector removed from consideration.
    pub input: serde_json::Value,
    /// Complete verified entry for the one `reference.import` direction.
    pub file_data: Option<RawImportEntry>,
    /// Definite correlated import refusal before any Sandbox helper effect.
    pub admission_failure: Option<&'static str>,
    /// Ephemeral diagnostic parent, replaced by the ended local effect context.
    pub trace_context: opentelemetry::Context,
}

/// Complete canonical metadata and verified content from one raw import response.
pub struct RawImportEntry {
    /// Canonical identity of the original Sandbox incarnation.
    pub incarnation_id: String,
    /// Original attachment generation of this incarnation.
    pub attachment_generation: u64,
    /// Exact declared package slot.
    pub slot: String,
    /// Decoded normalized UTF-8 path relative to the declared slot.
    pub relative_path: PathBuf,
    /// Strict entry kind with verified file content or no directory payload.
    pub entry: crate::sandbox_bridge::ImportEntry,
}

/// Legacy command/result pairs retained under `#[cfg(test)]` only for untouched V-5 unit tests.
/// All production kinds (`image`, `sandbox`, `storage`, `transfer`) run solely over `/objects/exchange`.
#[cfg(test)]
const EFFECT_PATHS: [(&str, &str, RuntimeEffectKind); 3] = [
    (
        "/api/nanohost/transport/effects/file.export",
        "/api/nanohost/transport/effects/file.export/result",
        RuntimeEffectKind::ExportFile,
    ),
    (
        "/api/nanohost/transport/effects/reference.import",
        "/api/nanohost/transport/effects/reference.import/result",
        RuntimeEffectKind::ImportReference,
    ),
    (
        "/api/nanohost/transport/effects/workspace.collect",
        "/api/nanohost/transport/effects/workspace.collect/result",
        RuntimeEffectKind::CollectWorkspace,
    ),
];
/// Fixed effect count used to retain the round-robin start after a successor result delivery.
#[cfg(test)]
pub const EFFECT_OPERATION_COUNT: usize = EFFECT_PATHS.len();
const FIRST_EFFECT_POLL_RESPONSE_LOST: &str = "first effect poll response lost";

/// Returns the effect polling cursor start for one physical outer session.
#[cfg(test)]
pub fn effect_cursor_start(has_retained_result: bool) -> usize {
    if has_retained_result {
        EFFECT_OPERATION_COUNT
    } else {
        0
    }
}

/// Returns the fixed effect owner selected by one fair polling cursor.
#[cfg(test)]
pub fn effect_kind_for_cursor(cursor: usize) -> RuntimeEffectKind {
    EFFECT_PATHS[cursor % EFFECT_PATHS.len()].2
}

/// Returns whether a lost result is dropped instead of replayed on the successor.
#[cfg(test)]
pub fn clear_lost_effect_result(kind: RuntimeEffectKind) -> bool {
    matches!(
        kind,
        RuntimeEffectKind::InspectImage
            | RuntimeEffectKind::InspectStorage
            | RuntimeEffectKind::CollectWorkspace
    )
}

/// Decision for NanoHost→NanoCore rendezvous transport security.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransportSecurityDecision {
    /// Exact same-host loopback may use plaintext HTTP/2 under local trust.
    AllowPlaintextLoopback,
    /// Non-loopback rendezvous requires server-authenticated TLS.
    RequireServerAuthenticatedTls,
    /// Endpoint or trust posture is unacceptable; no authoritative session.
    Reject {
        /// Stable machine-readable reason (no secret material).
        reason: &'static str,
    },
}

/// Outcome of presenting credential material for one session attempt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CredentialPresentationOutcome {
    /// Exactly the selected usable slot material is presented once.
    Presented {
        /// Selected slot.
        slot: CredentialSlot,
        /// Token id from companion metadata.
        token_id: String,
        /// Raw `okt_` secret from the selected slot.
        secret: String,
    },
    /// No usable material; NanoHost remains non-ready.
    NonReady,
    /// Authentication was rejected; no second-slot fallback is permitted.
    AuthRejected,
}

/// Trust material presented for server certificate validation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TlsTrustMaterial {
    /// Platform trust store only.
    Platform,
    /// Explicit non-secret CA PEM path.
    ConfiguredRef {
        /// Non-secret CA PEM filesystem path (never a raw secret).
        reference: String,
    },
    /// Missing trust material.
    Missing,
    /// Present but explicitly untrusted / invalid for this deployment.
    Untrusted,
}

/// Fail-closed reasons when verified transport cannot be prepared.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VerifiedTransportReject {
    /// Rendezvous URL could not be classified.
    InvalidRendezvous,
    /// Non-loopback plaintext would be a TLS downgrade.
    PlaintextNonLoopbackForbidden,
    /// Trust material is missing, unreadable, invalid, or explicitly untrusted.
    UntrustedTlsMaterial,
    /// Configured trust reference is empty.
    EmptyTrustReference,
}

/// Minimum verified transport surface for one NanoHost→NanoCore session attempt.
///
/// Non-loopback sessions carry a rustls `ClientConfig`. Exact same-host loopback
/// may omit TLS. Credential presentation is admitted only after this surface is
/// prepared; this type does not open OpenShell, bridge, or WP-4 route carriage.
#[derive(Clone)]
pub struct VerifiedSessionTransport {
    /// Whether server-authenticated TLS is required for this rendezvous.
    requires_tls: bool,
    /// rustls client configuration when TLS is required.
    tls_client_config: Option<Arc<ClientConfig>>,
}

/// Connected TCP or server-authenticated TLS stream for the outer H2 client.
pub enum VerifiedSessionIo {
    /// Exact same-host plaintext TCP stream.
    Plain(TcpStream),
    /// Rustls-protected TCP stream with the configured exclusive trust posture.
    Tls(Box<AsyncRustlsClientStream>),
}

/// Minimal async rustls client stream over the existing Tokio TCP capability.
pub struct AsyncRustlsClientStream<S = TcpStream> {
    socket: S,
    connection: ClientConnection,
    pending_tls: Vec<u8>,
    pending_tls_offset: usize,
}

/// Polls a socket into rustls's own receive buffer, preserving partial-read ownership.
struct RustlsSocketReader<'a, 'cx, S> {
    socket: &'a mut S,
    context: &'a mut Context<'cx>,
}

impl<S: AsyncRead + Unpin> Read for RustlsSocketReader<'_, '_, S> {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        let mut buffer = ReadBuf::new(buffer);
        match Pin::new(&mut *self.socket).poll_read(self.context, &mut buffer) {
            Poll::Pending => Err(std::io::ErrorKind::WouldBlock.into()),
            Poll::Ready(Err(error)) => Err(error),
            Poll::Ready(Ok(())) => Ok(buffer.filled().len()),
        }
    }
}

impl VerifiedSessionTransport {
    /// Returns whether this transport requires server-authenticated TLS.
    pub fn requires_server_authenticated_tls(&self) -> bool {
        self.requires_tls
    }

    /// Returns the rustls client configuration when TLS is required.
    pub fn tls_client_config(&self) -> Option<&Arc<ClientConfig>> {
        self.tls_client_config.as_ref()
    }
}

impl AsyncRead for VerifiedSessionIo {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        match &mut *self {
            Self::Plain(stream) => Pin::new(stream).poll_read(cx, buffer),
            Self::Tls(stream) => Pin::new(stream.as_mut()).poll_read(cx, buffer),
        }
    }
}

impl AsyncWrite for VerifiedSessionIo {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buffer: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        match &mut *self {
            Self::Plain(stream) => Pin::new(stream).poll_write(cx, buffer),
            Self::Tls(stream) => Pin::new(stream.as_mut()).poll_write(cx, buffer),
        }
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        match &mut *self {
            Self::Plain(stream) => Pin::new(stream).poll_flush(cx),
            Self::Tls(stream) => Pin::new(stream.as_mut()).poll_flush(cx),
        }
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        match &mut *self {
            Self::Plain(stream) => Pin::new(stream).poll_shutdown(cx),
            Self::Tls(stream) => Pin::new(stream.as_mut()).poll_shutdown(cx),
        }
    }
}

impl<S> AsyncRustlsClientStream<S>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    /// Completes verified TLS before H2 can hide a definite certificate rejection.
    fn poll_handshake(&mut self, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        loop {
            let flushed = match self.poll_flush_tls(cx) {
                Poll::Ready(Ok(())) => true,
                Poll::Ready(Err(error)) => return Poll::Ready(Err(error)),
                Poll::Pending => false,
            };
            if !self.connection.is_handshaking() {
                return if flushed {
                    Poll::Ready(Ok(()))
                } else {
                    Poll::Pending
                };
            }
            // Read even under write backpressure; the peer may need input consumed before it can receive the rest of our handshake flight.
            match self.poll_receive_tls(cx) {
                Poll::Ready(Ok(())) => {}
                other => return other,
            }
        }
    }

    /// Reads and processes one TLS record batch without exposing peer error text.
    fn poll_receive_tls(&mut self, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        // rustls can consume less than an offered socket batch. Let its Read buffer select the socket read size so no encrypted suffix is discarded.
        let mut reader = RustlsSocketReader {
            socket: &mut self.socket,
            context: cx,
        };
        let received = match self.connection.read_tls(&mut reader) {
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => return Poll::Pending,
            Err(error) => return Poll::Ready(Err(error)),
            Ok(received) => received,
        };
        if received == 0 {
            return Poll::Ready(Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "nanohost TLS socket read closed",
            )));
        }
        self.connection.process_new_packets().map_err(|error| {
            // H2 retains only the I/O kind and stringifies its source. Observe the typed cause here without exposing that text or retaining another connection projection.
            let _ = writeln!(
                std::io::stderr().lock(),
                "{}",
                format_tls_processing_failure(&error)
            );
            std::io::Error::other(error)
        })?;
        Poll::Ready(Ok(()))
    }

    /// Flushes queued rustls records to the underlying nonblocking socket.
    fn poll_flush_tls(&mut self, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        loop {
            if self.pending_tls_offset == self.pending_tls.len() && self.connection.wants_write() {
                self.pending_tls.clear();
                self.pending_tls_offset = 0;
                self.connection.write_tls(&mut self.pending_tls)?;
            }
            while self.pending_tls_offset < self.pending_tls.len() {
                let written = match Pin::new(&mut self.socket)
                    .poll_write(cx, &self.pending_tls[self.pending_tls_offset..])
                {
                    Poll::Ready(result) => result?,
                    Poll::Pending => return Poll::Pending,
                };
                if written == 0 {
                    return Poll::Ready(Err(std::io::Error::new(
                        std::io::ErrorKind::WriteZero,
                        "nanohost TLS socket write closed",
                    )));
                }
                self.pending_tls_offset += written;
            }
            if !self.connection.wants_write() {
                self.pending_tls.clear();
                self.pending_tls_offset = 0;
                return Poll::Ready(Ok(()));
            }
        }
    }

    /// Copies decrypted bytes or reports that rustls needs more TLS input.
    fn read_plaintext(&mut self, buffer: &mut ReadBuf<'_>) -> std::io::Result<Option<usize>> {
        let destination = buffer.initialize_unfilled();
        match self.connection.reader().read(destination) {
            Ok(read) => {
                buffer.advance(read);
                Ok(Some(read))
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => Ok(None),
            Err(error) => Err(error),
        }
    }
}

impl<S> AsyncRead for AsyncRustlsClientStream<S>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        if buffer.remaining() == 0 {
            return Poll::Ready(Ok(()));
        }

        loop {
            match self.read_plaintext(buffer) {
                Ok(Some(_)) => return Poll::Ready(Ok(())),
                Ok(None) => {}
                Err(error) => return Poll::Ready(Err(error)),
            }
            if self.connection.wants_write() {
                match self.poll_flush_tls(cx) {
                    Poll::Ready(Ok(())) => {}
                    Poll::Ready(Err(error)) => return Poll::Ready(Err(error)),
                    Poll::Pending => {}
                }
            }

            match self.poll_receive_tls(cx) {
                Poll::Ready(Ok(())) => {}
                other => return other,
            }
        }
    }
}

impl<S> AsyncWrite for AsyncRustlsClientStream<S>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buffer: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        if self.pending_tls_offset < self.pending_tls.len() {
            match self.poll_flush_tls(cx) {
                Poll::Ready(Ok(())) => {}
                Poll::Ready(Err(error)) => return Poll::Ready(Err(error)),
                Poll::Pending => return Poll::Pending,
            }
        }
        let written = self.connection.writer().write(buffer)?;
        match self.poll_flush_tls(cx) {
            Poll::Ready(Err(error)) => Poll::Ready(Err(error)),
            Poll::Ready(Ok(())) | Poll::Pending => Poll::Ready(Ok(written)),
        }
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        match self.poll_flush_tls(cx) {
            Poll::Ready(Ok(())) => Pin::new(&mut self.socket).poll_flush(cx),
            other => other,
        }
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        self.connection.send_close_notify();
        match self.as_mut().poll_flush(cx) {
            Poll::Ready(Ok(())) => Pin::new(&mut self.socket).poll_shutdown(cx),
            other => other,
        }
    }
}

/// Opens the exact configured TCP/TLS stream prepared for the outer session.
///
/// # Errors
///
/// Returns a bounded error when the exact origin, TCP rendezvous, server name,
/// or configured trust posture cannot produce a verified stream.
pub async fn connect_verified_session_transport(
    rendezvous_url: &str,
    transport: &VerifiedSessionTransport,
    startup_deadline: tokio::time::Instant,
) -> Result<VerifiedSessionIo, &'static str> {
    let (host, port) = parse_rendezvous_origin(rendezvous_url)
        .map(|(_, host, port)| (host, port))
        .ok_or("nanohost rendezvous origin invalid")?;
    let socket =
        tokio::time::timeout_at(startup_deadline, TcpStream::connect((host.as_str(), port)))
            .await
            .map_err(|_| "nanohost NanoCore rendezvous timed out")?
            .map_err(|_| "nanohost NanoCore rendezvous failed")?;
    if !transport.requires_server_authenticated_tls() {
        return Ok(VerifiedSessionIo::Plain(socket));
    }
    let config = transport
        .tls_client_config()
        .cloned()
        .ok_or("nanohost TLS trust unavailable")?;
    let server_name = ServerName::try_from(host).map_err(|_| "nanohost TLS server name invalid")?;
    let connection = ClientConnection::new(config, server_name)
        .map_err(|_| "nanohost TLS client unavailable")?;
    let mut stream = AsyncRustlsClientStream {
        socket,
        connection,
        pending_tls: Vec::new(),
        pending_tls_offset: 0,
    };
    tokio::time::timeout_at(
        startup_deadline,
        std::future::poll_fn(|cx| stream.poll_handshake(cx)),
    )
    .await
    .map_err(|_| "nanohost NanoCore rendezvous timed out")?
    .map_err(|error| {
        // Keep certificate and endpoint details inside rustls. The outer H2 driver otherwise reduces this definite trust failure to a retryable close.
        use std::io::ErrorKind;
        let tls_error = error
            .get_ref()
            .and_then(|cause| cause.downcast_ref::<rustls::Error>());
        match (tls_error, error.kind()) {
            (Some(rustls::Error::InvalidCertificate(_)), _) => {
                "nanohost NanoCore TLS certificate verification failed"
            }
            (
                None,
                ErrorKind::UnexpectedEof
                | ErrorKind::WriteZero
                | ErrorKind::ConnectionReset
                | ErrorKind::ConnectionAborted
                | ErrorKind::BrokenPipe
                | ErrorKind::NotConnected
                | ErrorKind::TimedOut,
            ) => "nanohost NanoCore TLS transport failed",
            _ => "nanohost NanoCore TLS handshake failed",
        }
    })?;
    Ok(VerifiedSessionIo::Tls(Box::new(stream)))
}

/// Classifies whether the NanoCore rendezvous URL requires verified TLS.
///
/// Exact same-host loopback may use plaintext. Every other parseable host,
/// including private LAN and container-bridge addresses, requires
/// server-authenticated TLS. Unparseable rendezvous URLs are rejected.
pub fn classify_rendezvous_transport(rendezvous_url: &str) -> TransportSecurityDecision {
    let Some(host) = extract_url_host(rendezvous_url) else {
        return TransportSecurityDecision::Reject {
            reason: "invalid_rendezvous_url",
        };
    };

    if is_loopback_host(&host) {
        TransportSecurityDecision::AllowPlaintextLoopback
    } else {
        TransportSecurityDecision::RequireServerAuthenticatedTls
    }
}

/// Returns whether trust material is sufficient to establish an authoritative
/// session under a TLS-required rendezvous.
///
/// Missing or untrusted material never permits an authoritative session.
/// Platform trust and a usable configured CA PEM are admissible.
pub fn tls_trust_permits_authoritative_session(trust: &TlsTrustMaterial) -> bool {
    build_verified_tls_client_config(trust).is_ok()
}

/// Prepares the minimum verified NanoHost→NanoCore transport surface.
///
/// Non-loopback plaintext is rejected (no downgrade). Missing or untrusted TLS
/// material is rejected. Non-loopback HTTPS with admissible trust builds a
/// rustls client configuration. Exact same-host loopback may omit TLS.
///
/// # Errors
///
/// Returns [`VerifiedTransportReject`] when the rendezvous or trust posture
/// cannot admit credential presentation.
pub fn prepare_verified_session_transport(
    rendezvous_url: &str,
    trust: &TlsTrustMaterial,
) -> Result<VerifiedSessionTransport, VerifiedTransportReject> {
    match classify_rendezvous_transport(rendezvous_url) {
        TransportSecurityDecision::Reject { .. } => Err(VerifiedTransportReject::InvalidRendezvous),
        TransportSecurityDecision::AllowPlaintextLoopback => {
            if rendezvous_uses_https(rendezvous_url) {
                let tls_client_config = build_verified_tls_client_config(trust)?;
                Ok(VerifiedSessionTransport {
                    requires_tls: true,
                    tls_client_config: Some(tls_client_config),
                })
            } else {
                Ok(VerifiedSessionTransport {
                    requires_tls: false,
                    tls_client_config: None,
                })
            }
        }
        TransportSecurityDecision::RequireServerAuthenticatedTls => {
            if !rendezvous_uses_https(rendezvous_url) {
                return Err(VerifiedTransportReject::PlaintextNonLoopbackForbidden);
            }
            let tls_client_config = build_verified_tls_client_config(trust)?;
            Ok(VerifiedSessionTransport {
                requires_tls: true,
                tls_client_config: Some(tls_client_config),
            })
        }
    }
}

/// Builds a rustls client configuration from admissible trust material.
///
/// # Errors
///
/// Returns [`VerifiedTransportReject::UntrustedTlsMaterial`] when trust is
/// missing, untrusted, unreadable, invalid, or contains no usable CA, or
/// [`VerifiedTransportReject::EmptyTrustReference`] when a configured reference
/// is empty.
fn build_verified_tls_client_config(
    trust: &TlsTrustMaterial,
) -> Result<Arc<ClientConfig>, VerifiedTransportReject> {
    match trust {
        TlsTrustMaterial::Missing | TlsTrustMaterial::Untrusted => {
            Err(VerifiedTransportReject::UntrustedTlsMaterial)
        }
        TlsTrustMaterial::ConfiguredRef { reference } if reference.is_empty() => {
            Err(VerifiedTransportReject::EmptyTrustReference)
        }
        TlsTrustMaterial::Platform => {
            let mut roots = RootCertStore::empty();
            roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
            let mut config = ClientConfig::builder_with_provider(
                rustls::crypto::ring::default_provider().into(),
            )
            .with_safe_default_protocol_versions()
            .map_err(|_| VerifiedTransportReject::UntrustedTlsMaterial)?
            .with_root_certificates(roots)
            .with_no_client_auth();
            config.alpn_protocols = vec![b"h2".to_vec()];
            Ok(Arc::new(config))
        }
        TlsTrustMaterial::ConfiguredRef { reference } => {
            let certificates = CertificateDer::pem_file_iter(reference)
                .map_err(|_| VerifiedTransportReject::UntrustedTlsMaterial)?;
            let mut roots = RootCertStore::empty();
            for certificate in certificates {
                roots
                    .add(certificate.map_err(|_| VerifiedTransportReject::UntrustedTlsMaterial)?)
                    .map_err(|_| VerifiedTransportReject::UntrustedTlsMaterial)?;
            }
            if roots.is_empty() {
                return Err(VerifiedTransportReject::UntrustedTlsMaterial);
            }
            let mut config = ClientConfig::builder_with_provider(
                rustls::crypto::ring::default_provider().into(),
            )
            .with_safe_default_protocol_versions()
            .map_err(|_| VerifiedTransportReject::UntrustedTlsMaterial)?
            .with_root_certificates(roots)
            .with_no_client_auth();
            config.alpn_protocols = vec![b"h2".to_vec()];
            Ok(Arc::new(config))
        }
    }
}

/// Returns whether the rendezvous URL uses the `https` scheme.
fn rendezvous_uses_https(rendezvous_url: &str) -> bool {
    rendezvous_url
        .split_once("://")
        .is_some_and(|(scheme, _)| scheme.eq_ignore_ascii_case("https"))
}

/// Selects usable S-2b-2 slot material and presents at most that one slot.
///
/// Consumes `credential_slots::select_usable_credential`. Does not search
/// outside the declared slot pair and does not invent a second secret format.
pub fn select_and_present_credential(
    paths: &SlotPairPaths,
    context: &CredentialSelectionContext,
) -> CredentialPresentationOutcome {
    present_selected_credential(&select_usable_credential(paths, context))
}

/// Presents at most the S-2b-2 selected credential for one authentication attempt.
///
/// Does not search outside the selected material. Empty selection yields
/// `NonReady`.
pub fn present_selected_credential(selected: &SelectedCredential) -> CredentialPresentationOutcome {
    match selected {
        SelectedCredential::Empty => CredentialPresentationOutcome::NonReady,
        SelectedCredential::Usable {
            slot,
            token_id,
            secret,
            ..
        } => CredentialPresentationOutcome::Presented {
            slot: *slot,
            token_id: token_id.clone(),
            secret: secret.clone(),
        },
    }
}

/// Handles NanoCore authentication rejection for the already-presented material.
///
/// Always returns `AuthRejected`. Never presents another slot, even when
/// `other_slot` carries usable material.
pub fn after_authentication_rejection(
    _presented: &CredentialPresentationOutcome,
    _other_slot: Option<&SelectedCredential>,
) -> CredentialPresentationOutcome {
    CredentialPresentationOutcome::AuthRejected
}

/// Parses one exact `http`/`https` origin without accepting path or userinfo.
fn parse_rendezvous_origin(url: &str) -> Option<(&str, String, u16)> {
    let (scheme, authority) = url.split_once("://")?;
    if !matches!(scheme, "http" | "https")
        || authority.is_empty()
        || authority.contains(['/', '?', '#', '@'])
    {
        return None;
    }
    let default_port = if scheme == "https" { 443 } else { 80 };
    if let Some(rest) = authority.strip_prefix('[') {
        let (host, port_suffix) = rest.split_once(']')?;
        if host.is_empty() {
            return None;
        }
        let port = if port_suffix.is_empty() {
            default_port
        } else {
            port_suffix.strip_prefix(':')?.parse::<u16>().ok()?
        };
        return (port > 0).then_some((scheme, host.to_string(), port));
    }
    let mut parts = authority.split(':');
    let host = parts.next()?;
    let port = match parts.next() {
        Some(value) => value.parse::<u16>().ok()?,
        None => default_port,
    };
    if host.is_empty() || port == 0 || parts.next().is_some() {
        return None;
    }
    Some((scheme, host.to_string(), port))
}

/// Extracts the host from one exact rendezvous origin.
fn extract_url_host(url: &str) -> Option<String> {
    parse_rendezvous_origin(url).map(|(_, host, _)| host)
}

/// Returns true for exact same-host loopback names and addresses.
fn is_loopback_host(hostname: &str) -> bool {
    let normalized = hostname.to_ascii_lowercase();

    if normalized == "localhost" || normalized == "::1" {
        return true;
    }

    if let Some(mapped) = normalized.strip_prefix("::ffff:") {
        return is_loopback_host(mapped);
    }

    let mut parts = normalized.split('.');
    match (
        parts.next(),
        parts.next(),
        parts.next(),
        parts.next(),
        parts.next(),
    ) {
        (Some("127"), Some(b), Some(c), Some(d), None) => {
            b.parse::<u8>().is_ok() && c.parse::<u8>().is_ok() && d.parse::<u8>().is_ok()
        }
        _ => false,
    }
}

/// Closed lifecycle disposition for one physical outer-session failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OuterSessionDisposition {
    /// The observed physical close or eligible result-delivery uncertainty may reconnect.
    Reconnect,
    /// The failure ends the NanoHost process through its one diagnostic path.
    Terminal,
}

/// Closed stage at which one outer-session failure was observed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OuterSessionStage {
    /// Physical transport connection or HTTP/2 handshake.
    Connect,
    /// Authoritative physical-session admission.
    Admission,
    /// Durable current-generation readiness acknowledgement.
    Readiness,
    /// One fixed effect-command poll.
    Poll,
    /// One fixed local effect execution.
    Execute,
    /// One correlated effect-result submission.
    Result,
}

/// Closed operation projection used by value-free outer-session diagnostics.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OuterSessionOperation {
    /// No operation applies outside poll, execute, or result stages.
    None,
    /// `sandbox.create`.
    CreateSandbox,
    /// `sandbox.delete`.
    DeleteSandbox,
    /// `bridge.open`.
    OpenBridge,
    /// `bridge.close`.
    CloseBridge,
    /// `image.acquire`.
    AcquireImage,
    /// `image.build`.
    BuildImage,
    /// `file.export`.
    ExportFile,
    /// `reference.import`.
    ImportReference,
    /// Inspects one exact verified local image.
    InspectImage,
    /// Inspects one exact retained storage association.
    InspectStorage,
    /// Purges one exact fenced storage association.
    PurgeStorage,
    /// `workspace.collect`.
    CollectWorkspace,
}

impl From<RuntimeEffectKind> for OuterSessionOperation {
    /// Projects one existing fixed effect owner into the diagnostic vocabulary.
    fn from(kind: RuntimeEffectKind) -> Self {
        match kind {
            RuntimeEffectKind::CreateSandbox => Self::CreateSandbox,
            RuntimeEffectKind::DeleteSandbox => Self::DeleteSandbox,
            RuntimeEffectKind::OpenBridge => Self::OpenBridge,
            RuntimeEffectKind::CloseBridge => Self::CloseBridge,
            RuntimeEffectKind::AcquireImage => Self::AcquireImage,
            RuntimeEffectKind::BuildImage => Self::BuildImage,
            RuntimeEffectKind::ExportFile => Self::ExportFile,
            RuntimeEffectKind::ImportReference => Self::ImportReference,
            RuntimeEffectKind::InspectImage => Self::InspectImage,
            RuntimeEffectKind::InspectStorage => Self::InspectStorage,
            RuntimeEffectKind::PurgeStorage => Self::PurgeStorage,
            RuntimeEffectKind::CollectWorkspace => Self::CollectWorkspace,
        }
    }
}

impl OuterSessionOperation {
    /// Returns the exact fixed operation literal or `none`.
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::CreateSandbox => "sandbox.create",
            Self::DeleteSandbox => "sandbox.delete",
            Self::OpenBridge => "bridge.open",
            Self::CloseBridge => "bridge.close",
            Self::AcquireImage => "image.acquire",
            Self::BuildImage => "image.build",
            Self::ExportFile => "file.export",
            Self::ImportReference => "reference.import",
            Self::InspectImage => "image.inspect",
            Self::InspectStorage => "storage.inspect",
            Self::PurgeStorage => "storage.purge",
            Self::CollectWorkspace => "workspace.collect",
        }
    }
}

/// Failure from one physical outer-session attempt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OuterSessionFailure {
    disposition: OuterSessionDisposition,
    stage: OuterSessionStage,
    operation: OuterSessionOperation,
    status: Option<u16>,
    reason: &'static str,
    reconnect_after: Option<u64>,
    /// Monitor observation for `nanohost epoch member failed` only.
    ///
    /// Absent for every other reason, and absent when the member fault did not
    /// carry an observation. The classification line does not read this field.
    member_failure: Option<MemberFailure>,
}

impl OuterSessionFailure {
    /// Creates one terminal, value-free failure classification.
    pub fn terminal(
        stage: OuterSessionStage,
        operation: OuterSessionOperation,
        status: Option<u16>,
        reason: &'static str,
    ) -> Self {
        Self::classified(
            OuterSessionDisposition::Terminal,
            stage,
            operation,
            status,
            reason,
            None,
        )
    }

    /// Creates one reconnectable physical-close or result-delivery classification.
    pub fn reconnect(
        stage: OuterSessionStage,
        operation: OuterSessionOperation,
        status: Option<u16>,
        reason: &'static str,
        reconnect_after: Option<u64>,
    ) -> Self {
        Self::classified(
            OuterSessionDisposition::Reconnect,
            stage,
            operation,
            status,
            reason,
            reconnect_after,
        )
    }

    /// Creates one normalized closed classification.
    fn classified(
        disposition: OuterSessionDisposition,
        stage: OuterSessionStage,
        operation: OuterSessionOperation,
        status: Option<u16>,
        reason: &'static str,
        reconnect_after: Option<u64>,
    ) -> Self {
        let operation = match stage {
            OuterSessionStage::Poll | OuterSessionStage::Execute | OuterSessionStage::Result => {
                operation
            }
            OuterSessionStage::Connect
            | OuterSessionStage::Admission
            | OuterSessionStage::Readiness => OuterSessionOperation::None,
        };
        let status = match status {
            Some(status @ 100..=599) => Some(status),
            _ => None,
        };
        Self {
            disposition,
            stage,
            operation,
            status,
            reason,
            reconnect_after,
            member_failure: None,
        }
    }

    /// Returns the reconnect or terminal disposition.
    pub fn disposition(&self) -> OuterSessionDisposition {
        self.disposition
    }

    /// Returns the stable non-secret internal failure reason.
    pub fn reason(&self) -> &'static str {
        self.reason
    }

    /// Returns the retained HTTP status without interpreting why verification failed.
    pub fn status(&self) -> Option<u16> {
        self.status
    }

    /// Returns the allocated generation that a replacement connection must exceed.
    pub fn reconnect_after(&self) -> Option<u64> {
        self.reconnect_after
    }

    /// Returns the monitor observation attached to a member-failure cause.
    pub fn member_failure(&self) -> Option<MemberFailure> {
        self.member_failure
    }

    /// Attaches one observed member failure without changing the static reason.
    pub fn with_member_failure(mut self, member_failure: MemberFailure) -> Self {
        self.member_failure = Some(member_failure);
        self
    }

    /// Retains the admitted generation for successor validation.
    pub fn with_reconnect_after(mut self, reconnect_after: Option<u64>) -> Self {
        self.reconnect_after = reconnect_after;
        self
    }
}

impl std::fmt::Display for OuterSessionFailure {
    /// Formats the exact bounded diagnostic without runtime or request values.
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let disposition = match self.disposition {
            OuterSessionDisposition::Reconnect => "reconnect",
            OuterSessionDisposition::Terminal => "terminal",
        };
        let stage = match self.stage {
            OuterSessionStage::Connect => "connect",
            OuterSessionStage::Admission => "admission",
            OuterSessionStage::Readiness => "readiness",
            OuterSessionStage::Poll => "poll",
            OuterSessionStage::Execute => "execute",
            OuterSessionStage::Result => "result",
        };
        let status = self
            .status
            .map_or_else(|| "none".to_string(), |status| status.to_string());
        write!(
            formatter,
            "nanohost outer session failure: disposition={} stage={} operation={} status={}",
            disposition,
            stage,
            self.operation.as_str(),
            status
        )
    }
}

/// Returns whether one physical Epoch witness has the exact closed wire grammar.
pub(crate) fn is_physical_epoch(value: &str) -> bool {
    crate::runtime_identity::canonical_v7(value, "hepoch_")
}

/// Classifies a TLS processing failure before H2 erases its typed I/O source.
fn format_tls_processing_failure(error: &rustls::Error) -> String {
    let cause = match error {
        rustls::Error::InvalidCertificate(_) => "certificate",
        rustls::Error::AlertReceived(_) => "peer_alert",
        rustls::Error::InvalidMessage(_) => "invalid_message",
        rustls::Error::DecryptError => "decrypt_error",
        rustls::Error::PeerMisbehaved(_) => "peer_misbehaved",
        rustls::Error::PeerIncompatible(_) => "peer_incompatible",
        rustls::Error::InappropriateMessage { .. }
        | rustls::Error::InappropriateHandshakeMessage { .. } => "unexpected_message",
        _ => "other",
    };
    format!("nanohost TLS processing failed: cause={cause}")
}

/// Projects the actual H2 driver's completion into closed, value-free journal fields.
/// Peer debug bytes and underlying I/O messages are never formatted.
fn format_h2_driver_close(result: &Result<(), h2::Error>) -> String {
    let (outcome, initiator, reason, io) = match result {
        Ok(()) => ("clean_end", "none", "none", "none"),
        Err(error) => {
            let outcome = if error.is_io() {
                "io_error"
            } else if error.is_go_away() {
                "goaway"
            } else if error.is_reset() {
                "reset"
            } else {
                "protocol_error"
            };
            let initiator = if error.is_io() {
                "none"
            } else if error.is_remote() {
                "remote"
            } else if error.is_library() {
                "library"
            } else {
                "other"
            };
            let reason = match error.reason() {
                None => "none",
                Some(h2::Reason::NO_ERROR) => "no_error",
                Some(h2::Reason::PROTOCOL_ERROR) => "protocol_error",
                Some(h2::Reason::INTERNAL_ERROR) => "internal_error",
                Some(h2::Reason::FLOW_CONTROL_ERROR) => "flow_control_error",
                Some(h2::Reason::SETTINGS_TIMEOUT) => "settings_timeout",
                Some(h2::Reason::STREAM_CLOSED) => "stream_closed",
                Some(h2::Reason::FRAME_SIZE_ERROR) => "frame_size_error",
                Some(h2::Reason::REFUSED_STREAM) => "refused_stream",
                Some(h2::Reason::CANCEL) => "cancel",
                Some(h2::Reason::COMPRESSION_ERROR) => "compression_error",
                Some(h2::Reason::CONNECT_ERROR) => "connect_error",
                Some(h2::Reason::ENHANCE_YOUR_CALM) => "enhance_your_calm",
                Some(h2::Reason::INADEQUATE_SECURITY) => "inadequate_security",
                Some(h2::Reason::HTTP_1_1_REQUIRED) => "http_1_1_required",
                Some(_) => "unknown",
            };
            let io = match error.get_io().map(std::io::Error::kind) {
                None => "none",
                Some(std::io::ErrorKind::ConnectionReset) => "connection_reset",
                Some(std::io::ErrorKind::ConnectionAborted) => "connection_aborted",
                Some(std::io::ErrorKind::UnexpectedEof) => "unexpected_eof",
                Some(std::io::ErrorKind::TimedOut) => "timed_out",
                Some(std::io::ErrorKind::BrokenPipe) => "broken_pipe",
                Some(std::io::ErrorKind::NotConnected) => "not_connected",
                Some(std::io::ErrorKind::InvalidData) => "invalid_data",
                Some(std::io::ErrorKind::Interrupted) => "interrupted",
                Some(std::io::ErrorKind::WouldBlock) => "would_block",
                Some(_) => "other",
            };
            (outcome, initiator, reason, io)
        }
    };
    format!(
        "nanohost physical connection ended: source=h2_driver outcome={outcome} initiator={initiator} reason={reason} io={io}"
    )
}

/// Runs one authenticated outbound HTTP/2 connection to NanoCore.
///
/// # Errors
///
/// Invokes the caller-owned readiness gate after admission and immediately before publication.
/// The caller's absolute startup deadline includes time already used by connection setup.
/// Optional operator observation uses that exact admission only after the complete ACK;
/// physical close, cancellation and return clear it without changing runtime authority.
///
/// Returns one bounded closed classification when the fixed session cannot continue.
pub async fn run_outer_session<IO, R, D, F>(
    io: IO,
    authority: &str,
    context: &CredentialSelectionContext,
    presentation: &CredentialPresentationOutcome,
    reconnect_after: Option<u64>,
    readiness: (
        &str,
        &str,
        tokio::time::Instant,
        Option<Arc<crate::live_inspection::InspectionState>>,
        R,
    ),
    dispatch: D,
) -> Result<u64, OuterSessionFailure>
where
    IO: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    R: FnOnce() -> Result<Option<tokio::time::Instant>, OuterSessionFailure>,
    D: FnOnce(u64, h2::client::SendRequest<Bytes>) -> F,
    F: Future<Output = Result<(), OuterSessionFailure>>,
{
    let (physical_epoch, receipt_store_id, startup_deadline, inspection, readiness_gate) =
        readiness;
    let _inspection_lifetime = inspection
        .as_ref()
        .map(|state| crate::live_inspection::ConnectionObservation::new(Arc::clone(state)));
    if !is_physical_epoch(physical_epoch) || !crate::receipt_store::hex_id(receipt_store_id) {
        return Err(OuterSessionFailure::terminal(
            OuterSessionStage::Readiness,
            OuterSessionOperation::None,
            None,
            "physical epoch witness invalid",
        )
        .with_reconnect_after(reconnect_after));
    }
    let inventory = inspection.as_ref().and_then(|state| state.readiness_inventory());
    #[cfg(test)]
    let inventory = inventory.or_else(|| {
        Some(crate::live_inspection::ReadinessInventory {
            host_sequence: reconnect_after.map_or(1, |g| g + 1),
            slot_count: 1,
            ..Default::default()
        })
    });
    let inventory = inventory.ok_or_else(|| {
        OuterSessionFailure::terminal(
            OuterSessionStage::Readiness,
            OuterSessionOperation::None,
            None,
            "physical readiness census unavailable",
        )
        .with_reconnect_after(reconnect_after)
    })?;
    let mut readiness = serde_json::json!({
        "physicalEpoch": physical_epoch,
        "receiptStoreId": receipt_store_id,
        "freshEmpty": inventory.live_sandboxes.is_empty() && inventory.live_mounts.is_empty(),
        "predecessorFenced": true,
        "ready": true,
        "deleteRepeat": true,
        "hostSequence": inventory.host_sequence,
        "liveSandboxes": inventory.live_sandboxes,
        "liveMounts": inventory.live_mounts,
    });
    // Core treats an omitted slot count as the original single-slot capacity.
    if inventory.slot_count > 1 {
        readiness["slotCount"] = serde_json::json!(inventory.slot_count);
    }
    let readiness_body = Bytes::from(readiness.to_string());
    let authorization_secret = match presentation {
        CredentialPresentationOutcome::Presented { secret, .. } if secret.starts_with("okt_") => {
            secret
        }
        _ => {
            return Err(OuterSessionFailure::terminal(
                OuterSessionStage::Connect,
                OuterSessionOperation::None,
                None,
                "outer-session credential unavailable",
            ));
        }
    };
    let startup_failure = || {
        let failure = OuterSessionFailure::terminal(
            OuterSessionStage::Connect,
            OuterSessionOperation::None,
            None,
            "outer-session startup hard bound exceeded",
        );
        if reconnect_after.is_some() {
            OuterSessionFailure {
                disposition: OuterSessionDisposition::Reconnect,
                ..failure
            }
            .with_reconnect_after(reconnect_after)
        } else {
            failure
        }
    };
    let mut builder = h2::client::Builder::new();
    let file_data = 1_u32;
    let control_readiness = 1_u32;
    debug_assert_eq!(file_data + control_readiness, 2);
    // The client setting limits remote-initiated streams; OuterRouteTarget's shared permits enforce the outgoing route partition, leaving the two existing serialized effect reservations.
    builder
        .initial_connection_window_size(CONNECTION_RECEIVE_WINDOW_BYTES as u32)
        .initial_window_size(PER_STREAM_RECEIVE_WINDOW_BYTES as u32)
        .max_send_buffer_size(PER_STREAM_RECEIVE_WINDOW_BYTES)
        .max_concurrent_streams(OUTER_MAX_CONCURRENT_STREAMS);
    let handshake = async {
        tokio::time::timeout_at(startup_deadline, builder.handshake(io))
            .await
            .map_err(|_| startup_failure())?
            .map_err(|_| {
                OuterSessionFailure::terminal(
                    OuterSessionStage::Connect,
                    OuterSessionOperation::None,
                    None,
                    "outer-session HTTP/2 handshake failed",
                )
                .with_reconnect_after(reconnect_after)
            })
    };
    tokio::pin!(handshake);
    let (sender, connection) = tokio::select! {
        biased;
        () = member_failure_cancelled() => {
            return Err(member_failure_terminal(reconnect_after));
        }
        result = &mut handshake => result?,
    };
    let admitted_generation = Arc::new(AtomicU64::new(0));
    let exchange_generation = Arc::clone(&admitted_generation);
    let (startup_ready, startup_observation) = tokio::sync::oneshot::channel();
    let exchange = async move {
        let pre_dispatch = async move {
            let mut sender = sender.ready().await.map_err(|_| {
                OuterSessionFailure::reconnect(
                    OuterSessionStage::Admission,
                    OuterSessionOperation::None,
                    None,
                    "outer-session physical connection closed",
                    reconnect_after,
                )
            })?;
            let admission_uri = format!(
                "{}/api/nanohost/transport/session/admit",
                authority.trim_end_matches('/')
            );
            let admission = Request::builder()
                .method(Method::POST)
                .uri(admission_uri)
                .header(
                    NANOHOST_TRANSPORT_REVISION_HEADER,
                    NANOHOST_TRANSPORT_REVISION.trim(),
                )
                .header("authorization", format!("Bearer {authorization_secret}"))
                .header("content-type", "application/json")
                .body(())
                .map_err(|_| {
                    OuterSessionFailure::terminal(
                        OuterSessionStage::Admission,
                        OuterSessionOperation::None,
                        None,
                        "outer-session admission request invalid",
                    )
                    .with_reconnect_after(reconnect_after)
                })?;
            let (response, mut request_body) =
                sender.send_request(admission, false).map_err(|_| {
                    OuterSessionFailure::reconnect(
                        OuterSessionStage::Admission,
                        OuterSessionOperation::None,
                        None,
                        "outer-session admission send failed",
                        reconnect_after,
                    )
                })?;
            request_body
                .send_data(Bytes::from_static(b"{}"), true)
                .map_err(|_| {
                    OuterSessionFailure::reconnect(
                        OuterSessionStage::Admission,
                        OuterSessionOperation::None,
                        None,
                        "outer-session admission body send failed",
                        reconnect_after,
                    )
                })?;
            let response = response.await.map_err(|_| {
                OuterSessionFailure::reconnect(
                    OuterSessionStage::Admission,
                    OuterSessionOperation::None,
                    None,
                    "outer-session admission response failed",
                    reconnect_after,
                )
            })?;
            let status = response.status();
            if status != StatusCode::OK {
                let mut reason = "outer-session admission rejected";
                if status == StatusCode::CONFLICT {
                    // Read only the bounded existing error envelope. Other conflicts retain
                    // their ordinary admission failure, including incomplete or invalid bodies.
                    let mut body = response.into_body();
                    let mut bytes = BytesMut::new();
                    let mut complete = true;
                    while let Some(chunk) = body.data().await {
                        let Ok(chunk) = chunk else {
                            complete = false;
                            break;
                        };
                        if bytes.len() + chunk.len()
                            > crate::sandbox_bridge::NANOHOST_CONTROL_IN_FLIGHT_BYTES
                            || body.flow_control().release_capacity(chunk.len()).is_err()
                        {
                            complete = false;
                            break;
                        }
                        bytes.extend_from_slice(&chunk);
                    }
                    if complete
                        && serde_json::from_slice::<serde_json::Value>(&bytes)
                            .ok()
                            .is_some_and(|error| {
                                error.get("code").and_then(serde_json::Value::as_str)
                                    == Some("nanohost_protocol_mismatch")
                            })
                    {
                        reason = "nanohost_protocol_mismatch";
                    }
                }
                // A consumed physical admission cannot be repeated on this connection. Only
                // credentials and an actual protocol mismatch hold; other failures reconnect
                // through the existing fresh-physical-IO path, without retrying an allocation.
                let failure = if status == StatusCode::UNAUTHORIZED
                    || reason == "nanohost_protocol_mismatch"
                {
                    OuterSessionFailure::terminal(
                        OuterSessionStage::Admission,
                        OuterSessionOperation::None,
                        Some(status.as_u16()),
                        reason,
                    )
                    .with_reconnect_after(reconnect_after)
                } else {
                    OuterSessionFailure::reconnect(
                        OuterSessionStage::Admission,
                        OuterSessionOperation::None,
                        Some(status.as_u16()),
                        reason,
                        reconnect_after,
                    )
                };
                return Err(failure);
            }
            if required_header(response.headers(), NANOHOST_TRANSPORT_REVISION_HEADER).ok()
                != Some(NANOHOST_TRANSPORT_REVISION.trim())
            {
                return Err(OuterSessionFailure::terminal(
                    OuterSessionStage::Admission,
                    OuterSessionOperation::None,
                    Some(status.as_u16()),
                    "nanohost_protocol_mismatch",
                )
                .with_reconnect_after(reconnect_after));
            }

            let mut response_body = response.into_body();
            let mut admission_bytes = BytesMut::new();
            while let Some(chunk) = response_body.data().await {
                let chunk = chunk.map_err(|_| {
                    OuterSessionFailure::reconnect(
                        OuterSessionStage::Admission,
                        OuterSessionOperation::None,
                        Some(StatusCode::OK.as_u16()),
                        "outer-session admission response failed",
                        reconnect_after,
                    )
                })?;
                if admission_bytes.len() + chunk.len()
                    > crate::sandbox_bridge::NANOHOST_CONTROL_IN_FLIGHT_BYTES
                {
                    return Err(OuterSessionFailure::terminal(
                        OuterSessionStage::Admission,
                        OuterSessionOperation::None,
                        Some(StatusCode::OK.as_u16()),
                        "outer-session admission response exceeded bound",
                    )
                    .with_reconnect_after(reconnect_after));
                }
                response_body
                    .flow_control()
                    .release_capacity(chunk.len())
                    .map_err(|_| {
                        OuterSessionFailure::terminal(
                            OuterSessionStage::Admission,
                            OuterSessionOperation::None,
                            Some(StatusCode::OK.as_u16()),
                            "outer-session admission flow control failed",
                        )
                        .with_reconnect_after(reconnect_after)
                    })?;
                admission_bytes.extend_from_slice(&chunk);
            }
            let admission: serde_json::Value =
                serde_json::from_slice(&admission_bytes).map_err(|_| {
                    OuterSessionFailure::terminal(
                        OuterSessionStage::Admission,
                        OuterSessionOperation::None,
                        Some(StatusCode::OK.as_u16()),
                        "outer-session admission response invalid",
                    )
                    .with_reconnect_after(reconnect_after)
                })?;
            let connection_generation = admission
                .get("connectionGeneration")
                .and_then(serde_json::Value::as_u64)
                .filter(|generation| {
                    *generation > 0
                        && reconnect_after.is_none_or(|predecessor| *generation > predecessor)
                })
                .ok_or_else(|| {
                    OuterSessionFailure::terminal(
                        OuterSessionStage::Admission,
                        OuterSessionOperation::None,
                        Some(StatusCode::OK.as_u16()),
                        "outer-session admission generation invalid",
                    )
                    .with_reconnect_after(reconnect_after)
                })?;
            let response_identity = admission
                .get("identityId")
                .and_then(serde_json::Value::as_str);
            let response_deployment = admission
                .get("deploymentId")
                .and_then(serde_json::Value::as_str);
            let authoritative = admission.get("role").and_then(serde_json::Value::as_str)
                == Some("authoritative")
                && admission
                    .get("mayCarryWork")
                    .and_then(serde_json::Value::as_bool)
                    == Some(true);
            if response_identity != Some(context.identity_id.as_str())
                || response_deployment != Some(context.deployment_id.as_str())
                || !authoritative
            {
                return Err(OuterSessionFailure::terminal(
                    OuterSessionStage::Admission,
                    OuterSessionOperation::None,
                    Some(StatusCode::OK.as_u16()),
                    "outer-session admission binding invalid",
                )
                .with_reconnect_after(Some(connection_generation)));
            }
            exchange_generation.store(connection_generation, Ordering::Release);

            let mut sender = sender.ready().await.map_err(|_| {
                OuterSessionFailure::reconnect(
                    OuterSessionStage::Readiness,
                    OuterSessionOperation::None,
                    None,
                    "outer-session physical connection closed",
                    Some(connection_generation),
                )
            })?;
            let readiness_deadline = readiness_gate()
                .map_err(|failure| failure.with_reconnect_after(Some(connection_generation)))?;
            let hard_bound_failure = || {
                OuterSessionFailure::terminal(
                    OuterSessionStage::Readiness,
                    OuterSessionOperation::None,
                    None,
                    "epoch rebuild hard bound exceeded",
                )
                .with_reconnect_after(Some(connection_generation))
            };
            let readiness_exchange = async {
                let readiness_uri = format!(
                    "{}/api/nanohost/transport/session/readiness",
                    authority.trim_end_matches('/')
                );
                let readiness = Request::builder()
                    .method(Method::POST)
                    .uri(readiness_uri)
                    .header("content-type", "application/json")
                    .body(())
                    .map_err(|_| {
                        OuterSessionFailure::terminal(
                            OuterSessionStage::Readiness,
                            OuterSessionOperation::None,
                            None,
                            "outer-session readiness request invalid",
                        )
                        .with_reconnect_after(Some(connection_generation))
                    })?;
                if readiness_deadline.is_some_and(|deadline| tokio::time::Instant::now() > deadline)
                {
                    return Err(hard_bound_failure());
                }
                if MEMBER_FAILURE_WATCH
                    .try_with(|signal| signal.observed_failed())
                    .unwrap_or(false)
                {
                    return Err(member_failure_terminal(Some(connection_generation)));
                }
                let (response, mut request_body) =
                    sender.send_request(readiness, false).map_err(|_| {
                        OuterSessionFailure::reconnect(
                            OuterSessionStage::Readiness,
                            OuterSessionOperation::None,
                            None,
                            "outer-session physical connection closed",
                            Some(connection_generation),
                        )
                    })?;
                request_body.send_data(readiness_body, true).map_err(|_| {
                    OuterSessionFailure::reconnect(
                        OuterSessionStage::Readiness,
                        OuterSessionOperation::None,
                        None,
                        "outer-session physical connection closed",
                        Some(connection_generation),
                    )
                })?;
                let response = response.await.map_err(|_| {
                    OuterSessionFailure::reconnect(
                        OuterSessionStage::Readiness,
                        OuterSessionOperation::None,
                        None,
                        "outer-session physical connection closed",
                        Some(connection_generation),
                    )
                })?;
                if response.status() != StatusCode::NO_CONTENT {
                    return Err(OuterSessionFailure::terminal(
                        OuterSessionStage::Readiness,
                        OuterSessionOperation::None,
                        Some(response.status().as_u16()),
                        "outer-session readiness rejected",
                    )
                    .with_reconnect_after(Some(connection_generation)));
                }
                let mut response_body = response.into_body();
                while let Some(chunk) = response_body.data().await {
                    let chunk = chunk.map_err(|_| {
                        OuterSessionFailure::reconnect(
                            OuterSessionStage::Readiness,
                            OuterSessionOperation::None,
                            Some(StatusCode::NO_CONTENT.as_u16()),
                            "outer-session physical connection closed",
                            Some(connection_generation),
                        )
                    })?;
                    if !chunk.is_empty() {
                        return Err(OuterSessionFailure::terminal(
                            OuterSessionStage::Readiness,
                            OuterSessionOperation::None,
                            Some(StatusCode::NO_CONTENT.as_u16()),
                            "outer-session readiness response invalid",
                        )
                        .with_reconnect_after(Some(connection_generation)));
                    }
                    response_body
                        .flow_control()
                        .release_capacity(chunk.len())
                        .map_err(|_| {
                            OuterSessionFailure::terminal(
                                OuterSessionStage::Readiness,
                                OuterSessionOperation::None,
                                Some(StatusCode::NO_CONTENT.as_u16()),
                                "outer-session readiness flow control failed",
                            )
                            .with_reconnect_after(Some(connection_generation))
                        })?;
                }
                if readiness_deadline.is_some_and(|deadline| tokio::time::Instant::now() > deadline)
                {
                    return Err(hard_bound_failure());
                }
                Ok(())
            };
            if let Some(deadline) = readiness_deadline {
                tokio::time::timeout_at(deadline, readiness_exchange)
                    .await
                    .map_err(|_| hard_bound_failure())??;
            } else {
                readiness_exchange.await?;
            }

            // The startup deadline ends only after the complete readiness acknowledgement.
            if tokio::time::Instant::now() > startup_deadline {
                return Err(startup_failure().with_reconnect_after(Some(connection_generation)));
            }
            Ok((connection_generation, sender, request_body, response_body))
        };
        tokio::pin!(pre_dispatch);
        let (connection_generation, sender, _admission_request, _admission_response) = tokio::select! {
            biased;
            () = member_failure_cancelled() => {
                return Err(member_failure_terminal(reconnect_after));
            }
            result = &mut pre_dispatch => result?,
        };
        if MEMBER_FAILURE_WATCH
            .try_with(|signal| signal.observed_failed())
            .unwrap_or(false)
        {
            return Err(member_failure_terminal(reconnect_after));
        }
        // The observation guard must outlive dispatch. Dropping it with the
        // pre-dispatch future clears the admission the caller just published.
        if let Some(inspection) = &_inspection_lifetime {
            inspection.admit(
                &context.identity_id,
                &context.deployment_id,
                connection_generation,
            );
        }
        let _ = startup_ready.send(());
        dispatch(connection_generation, sender)
            .await
            .map_err(|mut failure| {
                if reconnect_after.is_some()
                    && failure.disposition == OuterSessionDisposition::Reconnect
                    && failure.reason == FIRST_EFFECT_POLL_RESPONSE_LOST
                {
                    failure.disposition = OuterSessionDisposition::Terminal;
                }
                failure.with_reconnect_after(Some(connection_generation))
            })?;
        Ok(connection_generation)
    };
    let lost_inspection = inspection.clone();
    let mut connection = tokio::spawn(async move {
        let result = connection.await;
        let _ = writeln!(
            std::io::stderr().lock(),
            "{}",
            format_h2_driver_close(&result)
        );
        if let Some(inspection) = lost_inspection {
            inspection.clear();
        }
        result
    });
    tokio::pin!(exchange);
    let startup_timeout = async {
        if matches!(
            tokio::time::timeout_at(startup_deadline, startup_observation).await,
            Ok(Ok(()))
        ) {
            std::future::pending::<()>().await;
        }
    };
    tokio::select! {
        biased;
        result = &mut exchange => {
            connection.abort();
            result
        },
        () = startup_timeout => {
            connection.abort();
            let generation = admitted_generation.load(Ordering::Acquire);
            Err(startup_failure().with_reconnect_after((generation != 0).then_some(generation).or(reconnect_after)))
        },
        result = &mut connection => {
            if let Err(error) = result {
                let outcome = if error.is_cancelled() {
                    "cancelled"
                } else if error.is_panic() {
                    "panicked"
                } else {
                    "unknown"
                };
                let _ = writeln!(std::io::stderr().lock(), "nanohost physical connection ended: source=driver_task outcome={outcome} initiator=local reason=none io=none");
            }
            let generation = admitted_generation.load(Ordering::Acquire);
            Err(OuterSessionFailure::reconnect(
                OuterSessionStage::Connect,
                OuterSessionOperation::None,
                None,
                "outer-session physical connection closed",
                (generation != 0).then_some(generation).or(reconnect_after),
            ))
        }
    }
}

/// Polls the next fixed effect path in fair round-robin order.
///
/// A fully accepted live bridge makes loss of a later `bridge.open` poll response ordinary physical-connection loss because NanoHost cannot accept a second bridge command in that state.
///
/// # Errors
///
/// Retries a complete HTTP `503` inside one bounded poll recovery window.
/// Rejects transport failure, other unsuccessful responses, an oversized
/// or malformed command, missing `requestId`, a body operation
/// selector, or bulk/credential/physical-connection fields. A correlated raw
/// import admission refusal returns only its identity and local failure reason
/// for the existing typed effect result, without exposing unverified content.
#[cfg(test)]
pub async fn poll_effect_command(
    authority: &str,
    sender: &mut h2::client::SendRequest<Bytes>,
    cursor: &mut usize,
    live_bridge: bool,
    staging_root: &std::path::Path,
) -> Result<Option<PolledEffectCommand>, OuterSessionFailure> {
    let kind = effect_kind_for_cursor(*cursor);
    let index = *cursor % EFFECT_PATHS.len();
    let original_cursor = *cursor;
    // Reserve zero for the first poll so a completed cycle cannot reopen its terminal window.
    *cursor = index + 1;
    // Keep retries on this generation inside one existing outer recovery interval.
    // The window starts before the original request, and a retry keeps its first-poll fences.
    let deadline = tokio::time::Instant::now() + crate::OUTER_SESSION_RECONNECT_DELAY;
    let mut polled = poll_effect_command_once(
        authority,
        sender,
        original_cursor,
        live_bridge,
        staging_root,
        deadline,
    )
    .await;
    while let Err(failure) = &polled {
        if failure.status() != Some(StatusCode::SERVICE_UNAVAILABLE.as_u16())
            || !matches!(
                failure.reason(),
                "effect command poll rejected" | "reference.import command poll rejected"
            )
        {
            break;
        }
        let retry_at = tokio::time::Instant::now() + crate::EFFECT_POLL_IDLE_DELAY;
        if retry_at >= deadline {
            break;
        }
        tokio::time::sleep_until(retry_at).await;
        if tokio::time::Instant::now() >= deadline {
            break;
        }
        polled = match tokio::time::timeout_at(
            deadline,
            poll_effect_command_once(
                authority,
                sender,
                original_cursor,
                live_bridge,
                staging_root,
                deadline,
            ),
        )
        .await
        {
            Ok(result) => result,
            Err(_) => Err(OuterSessionFailure::terminal(
                OuterSessionStage::Poll,
                OuterSessionOperation::from(kind),
                None,
                if kind == RuntimeEffectKind::OpenBridge && !live_bridge {
                    "bridge.open command delivery unknown"
                } else {
                    "effect command poll retry deadline expired"
                },
            )),
        };
    }
    polled
}

#[cfg(test)]
async fn poll_effect_command_once(
    authority: &str,
    sender: &mut h2::client::SendRequest<Bytes>,
    cursor: usize,
    live_bridge: bool,
    staging_root: &std::path::Path,
    deadline: tokio::time::Instant,
) -> Result<Option<PolledEffectCommand>, OuterSessionFailure> {
    let (path, _, kind) = EFFECT_PATHS[cursor % EFFECT_PATHS.len()];
    let first_poll = cursor == 0;
    let operation = OuterSessionOperation::from(kind);
    if kind == RuntimeEffectKind::ImportReference {
        return poll_reference_import(authority, sender, path, staging_root, deadline).await;
    }
    let (status, body, trace_context, origin_physical_epoch) =
        match send_effect_request(authority, sender, path, b"{}", None).await {
            Ok(response) => response,
            Err((status, error)) => {
                let _ = live_bridge;
                let physical_close = matches!(
                    error,
                    "effect connection closed"
                        | "effect request send failed"
                        | "effect request body send failed"
                        | "effect response failed"
                );
                let error = if first_poll
                    && matches!(
                        error,
                        "effect request body send failed" | "effect response failed"
                    ) {
                    FIRST_EFFECT_POLL_RESPONSE_LOST
                } else {
                    error
                };
                return Err(if physical_close {
                    OuterSessionFailure::reconnect(
                        OuterSessionStage::Poll,
                        operation,
                        status.map(|status| status.as_u16()),
                        error,
                        None,
                    )
                } else {
                    OuterSessionFailure::terminal(
                        OuterSessionStage::Poll,
                        operation,
                        status.map(|status| status.as_u16()),
                        error,
                    )
                });
            }
        };
    if status == StatusCode::NO_CONTENT {
        return Ok(None);
    }
    if status != StatusCode::OK {
        return Err(OuterSessionFailure::terminal(
            OuterSessionStage::Poll,
            operation,
            Some(status.as_u16()),
            "effect command poll rejected",
        ));
    }
    let terminal = |reason| {
        OuterSessionFailure::terminal(
            OuterSessionStage::Poll,
            operation,
            Some(status.as_u16()),
            reason,
        )
    };
    let input: serde_json::Value = if kind == RuntimeEffectKind::CollectWorkspace {
        crate::workspace_collect::validate_collect_command(&body)
            .map_err(|_| terminal("workspace.collect command invalid"))?
            .input()
    } else {
        serde_json::from_slice(&body).map_err(|_| terminal("effect command body invalid"))?
    };
    let object = input
        .as_object()
        .ok_or_else(|| terminal("effect command body invalid"))?;
    let request_id = object
        .get("requestId")
        .and_then(serde_json::Value::as_str)
        .filter(|value| is_lowercase_hex(value, 64))
        .ok_or_else(|| terminal("effect command requestId invalid"))?
        .to_string();
    if kind != RuntimeEffectKind::CollectWorkspace {
        let allowed: &[&str] = match kind {
            RuntimeEffectKind::ExportFile => &[
                "backendSessionId",
                "finalStatusAccepted",
                "leaseId",
                "maxByteLength",
                "packageSnapshotId",
                "presence",
                "relativePath",
                "requestId",
                "sandboxId",
                "slot",
                "terminalBarrierProved",
                "purpose",
                "submissionRequestId",
                "turnId",
                "launchId",
            ],
            RuntimeEffectKind::AcquireImage
            | RuntimeEffectKind::BuildImage
            | RuntimeEffectKind::InspectImage
            | RuntimeEffectKind::CreateSandbox
            | RuntimeEffectKind::DeleteSandbox
            | RuntimeEffectKind::OpenBridge
            | RuntimeEffectKind::CloseBridge
            | RuntimeEffectKind::InspectStorage
            | RuntimeEffectKind::PurgeStorage => {
                unreachable!("migrated to /objects/exchange")
            }
            RuntimeEffectKind::ImportReference | RuntimeEffectKind::CollectWorkspace => {
                unreachable!("separate raw import or additive collection parser")
            }
        };
        if object.keys().any(|key| !allowed.contains(&key.as_str())) {
            return Err(terminal("effect command contains forbidden field"));
        }
    }
    Ok(Some(PolledEffectCommand {
        kind,
        request_id,
        origin_physical_epoch,
        input,
        trace_context,
        file_data: None,
        admission_failure: None,
    }))
}

/// Exchanges one complete bounded `HostObjectInventory` snapshot for the full `HostDesiredSet`.
///
/// This route is the sole H1 60 s lease renewal on transport revision 5.
pub async fn exchange_objects(
    authority: &str,
    sender: &mut h2::client::SendRequest<Bytes>,
    inventory: &crate::object_contract::HostObjectInventory,
) -> Result<(crate::object_contract::HostDesiredSet, String), OuterSessionFailure> {
    let body_value = serde_json::to_value(inventory).map_err(|_| {
        OuterSessionFailure::terminal(
            OuterSessionStage::Poll,
            OuterSessionOperation::None,
            None,
            "object exchange inventory serialization invalid",
        )
    })?;
    let body_text = crate::object_contract::canonical_json_string(&body_value);
    if body_text.len() > crate::object_contract::MAX_SNAPSHOT_BYTES {
        return Err(OuterSessionFailure::terminal(
            OuterSessionStage::Poll,
            OuterSessionOperation::None,
            None,
            "object exchange inventory exceeds snapshot bound",
        ));
    }
    let request = Request::builder()
        .method(Method::POST)
        .uri(format!(
            "{}/api/nanohost/transport/objects/exchange",
            authority.trim_end_matches('/')
        ))
        .header("content-type", "application/json")
        .body(())
        .map_err(|_| {
            OuterSessionFailure::terminal(
                OuterSessionStage::Poll,
                OuterSessionOperation::None,
                None,
                "object exchange request invalid",
            )
        })?;
    let mut ready = sender.clone().ready().await.map_err(|_| {
        OuterSessionFailure::reconnect(
            OuterSessionStage::Poll,
            OuterSessionOperation::None,
            None,
            "object exchange connection closed",
            None,
        )
    })?;
    let (response, mut request_body) = ready.send_request(request, false).map_err(|_| {
        OuterSessionFailure::reconnect(
            OuterSessionStage::Poll,
            OuterSessionOperation::None,
            None,
            "object exchange send failed",
            None,
        )
    })?;
    send_h2_bytes(&mut request_body, Bytes::from(body_text), true)
        .await
        .map_err(|_| {
            OuterSessionFailure::reconnect(
                OuterSessionStage::Poll,
                OuterSessionOperation::None,
                None,
                "object exchange body send failed",
                None,
            )
        })?;
    #[cfg(all(test, target_os = "linux"))]
    crate::slow_pull_tests::note_poll_send();
    let response = response.await.map_err(|_| {
        OuterSessionFailure::reconnect(
            OuterSessionStage::Poll,
            OuterSessionOperation::None,
            None,
            "object exchange response failed",
            None,
        )
    })?;
    let status = response.status();
    let mut response_body = response.into_body();
    let mut bytes = BytesMut::new();
    while let Some(chunk) = response_body.data().await {
        let chunk = chunk.map_err(|_| {
            OuterSessionFailure::reconnect(
                OuterSessionStage::Poll,
                OuterSessionOperation::None,
                Some(status.as_u16()),
                "object exchange response body failed",
                None,
            )
        })?;
        if bytes.len() + chunk.len() > crate::object_contract::MAX_SNAPSHOT_BYTES {
            return Err(OuterSessionFailure::terminal(
                OuterSessionStage::Poll,
                OuterSessionOperation::None,
                Some(status.as_u16()),
                "object exchange desired snapshot exceeds bound",
            ));
        }
        response_body
            .flow_control()
            .release_capacity(chunk.len())
            .map_err(|_| {
                OuterSessionFailure::reconnect(
                    OuterSessionStage::Poll,
                    OuterSessionOperation::None,
                    Some(status.as_u16()),
                    "object exchange flow control failed",
                    None,
                )
            })?;
        bytes.extend_from_slice(&chunk);
    }
    if status == StatusCode::SERVICE_UNAVAILABLE {
        return Err(OuterSessionFailure::reconnect(
            OuterSessionStage::Poll,
            OuterSessionOperation::None,
            Some(status.as_u16()),
            "object exchange temporarily unavailable",
            None,
        ));
    }
    if status != StatusCode::OK {
        return Err(OuterSessionFailure::terminal(
            OuterSessionStage::Poll,
            OuterSessionOperation::None,
            Some(status.as_u16()),
            "object exchange rejected",
        ));
    }
    let raw_value: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| {
        OuterSessionFailure::terminal(
            OuterSessionStage::Poll,
            OuterSessionOperation::None,
            Some(status.as_u16()),
            "object exchange desired JSON invalid",
        )
    })?;
    let canonical_bytes = crate::object_contract::canonical_json_string(&raw_value);
    let desired: crate::object_contract::HostDesiredSet =
        serde_json::from_value(raw_value).map_err(|_| {
            OuterSessionFailure::terminal(
                OuterSessionStage::Poll,
                OuterSessionOperation::None,
                Some(status.as_u16()),
                "object exchange desired schema invalid",
            )
        })?;
    Ok((desired, canonical_bytes))
}

/// Fetches and completely verifies one active `image.build` object's Dockerfile bytes under the
/// object-addressed byte route `POST /api/nanohost/transport/objects/bytes/build-input`.
pub async fn fetch_object_build_input(
    authority: &str,
    sender: &mut h2::client::SendRequest<Bytes>,
    object_id: &str,
    expected_digest: &str,
    expected_byte_length: u64,
) -> Result<String, &'static str> {
    const OBJECT_ID_HEADER: &str = "x-openkit-object-id";
    let body = serde_json::json!({
        "objectId": object_id,
        "dockerfileDigest": expected_digest,
    })
    .to_string();
    let request = Request::builder()
        .method(Method::POST)
        .uri(format!(
            "{}/api/nanohost/transport/objects/bytes/build-input",
            authority.trim_end_matches('/')
        ))
        .header("content-type", "application/json")
        .body(())
        .map_err(|_| "image.build input request invalid")?;
    let mut ready = sender
        .clone()
        .ready()
        .await
        .map_err(|_| "image.build input connection closed")?;
    let (response, mut request_body) = ready
        .send_request(request, false)
        .map_err(|_| "image.build input request send failed")?;
    request_body
        .send_data(Bytes::from(body), true)
        .map_err(|_| "image.build input request body send failed")?;
    let response = response
        .await
        .map_err(|_| "image.build input response failed")?;
    if response.status() != StatusCode::OK {
        let _ = writeln!(
            std::io::stderr().lock(),
            "nanohost effect failure: stage=input operation=BuildImage status={}",
            response.status().as_u16()
        );
        return Err("image.build input rejected");
    }
    let headers = response.headers();
    if required_header(headers, "content-type")? != FILE_CONTENT_TYPE
        || required_header(headers, OBJECT_ID_HEADER)? != object_id
        || required_header(headers, SHA256_HEADER)? != expected_digest
    {
        return Err("image.build input metadata invalid");
    }
    let byte_length_text = required_header(headers, BYTE_LENGTH_HEADER)?;
    let byte_length = byte_length_text
        .parse::<u64>()
        .ok()
        .filter(|length| {
            length.to_string() == byte_length_text
                && *length == expected_byte_length
                && (1..=FILE_DATA_BODY_MAX_BYTES).contains(length)
        })
        .ok_or("image.build input byte length invalid")?;
    let content_length_text = required_header(headers, "content-length")?;
    let content_length = content_length_text
        .parse::<u64>()
        .ok()
        .filter(|length| length.to_string() == content_length_text)
        .ok_or("image.build input content length invalid")?;
    if content_length != byte_length {
        return Err("image.build input length mismatch");
    }
    let mut response_body = response.into_body();
    let mut bytes = BytesMut::with_capacity(byte_length as usize);
    while let Some(chunk) = response_body.data().await {
        let chunk = chunk.map_err(|_| "image.build input response failed")?;
        if bytes.len() as u64 + chunk.len() as u64 > byte_length {
            return Err("image.build input body exceeded declared length");
        }
        for consumed in chunk.chunks(FILE_DATA_APPLICATION_CHUNK_BYTES) {
            bytes.extend_from_slice(consumed);
            response_body
                .flow_control()
                .release_capacity(consumed.len())
                .map_err(|_| "image.build input flow control failed")?;
        }
    }
    if bytes.len() as u64 != byte_length
        || format!("sha256:{:x}", Sha256::digest(&bytes)) != expected_digest
    {
        return Err("image.build input body digest or length mismatch");
    }
    String::from_utf8(bytes.to_vec()).map_err(|_| "image.build input UTF-8 invalid")
}

/// Fetches and completely verifies one active `transfer.import` object's payload and optional
/// provider-binding prefix under `POST /api/nanohost/transport/objects/bytes/import` (R6).
pub async fn fetch_transfer_import_bytes(
    authority: &str,
    sender: &mut h2::client::SendRequest<Bytes>,
    object_id: &str,
    staging_root: &std::path::Path,
) -> Result<(RawImportEntry, Option<serde_json::Value>), &'static str> {
    const OBJECT_ID_HEADER: &str = "x-openkit-object-id";
    let body = serde_json::json!({ "objectId": object_id }).to_string();
    let request = Request::builder()
        .method(Method::POST)
        .uri(format!(
            "{}/api/nanohost/transport/objects/bytes/import",
            authority.trim_end_matches('/')
        ))
        .header("content-type", "application/json")
        .body(())
        .map_err(|_| "transfer.import request invalid")?;
    let mut ready = sender
        .clone()
        .ready()
        .await
        .map_err(|_| "transfer.import connection closed")?;
    let (response, mut request_body) = ready
        .send_request(request, false)
        .map_err(|_| "transfer.import request send failed")?;
    request_body
        .send_data(Bytes::from(body), true)
        .map_err(|_| "transfer.import request body send failed")?;
    let response = response
        .await
        .map_err(|_| "transfer.import response failed")?;
    if response.status() != StatusCode::OK {
        return Err("transfer.import bytes rejected");
    }
    let headers = response.headers();
    if required_header(headers, OBJECT_ID_HEADER)? != object_id
        || required_header(headers, REQUEST_ID_HEADER)? != object_id
        || required_header(headers, "content-type")? != FILE_CONTENT_TYPE
    {
        return Err("transfer.import metadata invalid");
    }
    let incarnation_id = required_header(headers, IMPORT_INCARNATION_HEADER)
        .ok()
        .filter(|value| crate::runtime_identity::canonical_v7(value, "sbxi_"))
        .ok_or("transfer.import incarnation selector invalid")?
        .to_owned();
    let generation = required_header(headers, IMPORT_ATTACHMENT_GENERATION_HEADER)?;
    let attachment_generation = generation
        .parse::<u64>()
        .ok()
        .filter(|value| {
            (1..=9_007_199_254_740_991).contains(value) && value.to_string() == generation
        })
        .ok_or("transfer.import attachment generation invalid")?;
    let slot = required_header(headers, SLOT_HEADER)?.to_string();
    if !is_valid_slot(&slot) {
        return Err("transfer.import slot invalid");
    }
    let relative_path = decode_relative_path(required_header(headers, RELATIVE_PATH_HEADER)?)?;
    let entry_kind = required_header(headers, ENTRY_KIND_HEADER)?;
    let content_length_text = required_header(headers, "content-length")?;
    let content_length = content_length_text
        .parse::<u64>()
        .ok()
        .filter(|length| length.to_string() == content_length_text)
        .ok_or("transfer.import content length invalid")?;
    let provider_metadata_length = match headers.get("x-openkit-provider-binding-bytes") {
        None => 0,
        Some(value) => {
            let value = value
                .to_str()
                .map_err(|_| "transfer.import provider metadata length invalid")?;
            let length = value
                .parse::<usize>()
                .ok()
                .filter(|length| {
                    *length > 0 && *length <= 1024 * 1024 && length.to_string() == value
                })
                .ok_or("transfer.import provider metadata length invalid")?;
            if slot != "runtime-credential" || entry_kind != "file" {
                return Err("transfer.import provider carriage invalid");
            }
            length
        }
    };
    let mut provider_binding = None;
    let entry = match entry_kind {
        "directory" => {
            if slot != "worker-supply"
                || content_length != 0
                || [SHA256_HEADER, BYTE_LENGTH_HEADER, EXECUTABLE_HEADER]
                    .iter()
                    .any(|name| headers.contains_key(*name))
            {
                return Err("transfer.import directory metadata invalid");
            }
            let mut body = response.into_body();
            while let Some(chunk) = body.data().await {
                if !chunk
                    .map_err(|_| "transfer.import response failed")?
                    .is_empty()
                {
                    return Err("transfer.import directory body invalid");
                }
            }
            crate::sandbox_bridge::ImportEntry::Directory
        }
        "file" => {
            let executable = match required_header(headers, EXECUTABLE_HEADER)? {
                "true" if slot == "worker-supply" => true,
                "false" => false,
                _ => return Err("transfer.import executable invalid"),
            };
            let sha256 = required_header(headers, SHA256_HEADER)?.to_string();
            if !sha256
                .strip_prefix("sha256:")
                .is_some_and(|digest| is_lowercase_hex(digest, 64))
            {
                return Err("transfer.import digest invalid");
            }
            let byte_length_text = required_header(headers, BYTE_LENGTH_HEADER)?;
            let byte_length = byte_length_text
                .parse::<u64>()
                .ok()
                .filter(|length| {
                    length.to_string() == byte_length_text
                        && *length
                            <= if matches!(
                                slot.as_str(),
                                "artifact-input" | "turn-inputs" | "context"
                            ) {
                                crate::file_transfer::FILE_BYTES
                            } else {
                                FILE_DATA_BODY_MAX_BYTES
                            }
                })
                .ok_or("transfer.import byte length invalid")?;
            if content_length != byte_length + provider_metadata_length as u64
                || (provider_metadata_length > 0
                    && (executable || byte_length == 0 || byte_length > 1024 * 1024))
            {
                return Err("transfer.import length mismatch");
            }
            let mut provider_metadata = Vec::with_capacity(provider_metadata_length);
            let mut response_body = response.into_body();
            let mut stage = if matches!(
                slot.as_str(),
                "runtime-credential" | "runtime-credential-replace"
            ) {
                crate::file_transfer::FileStage::create_memory(byte_length)
            } else {
                crate::file_transfer::FileStage::create(staging_root, byte_length, byte_length)
            }
            .map_err(|_| "transfer.import capacity unavailable")?;
            let mut observed = 0_u64;
            while let Some(chunk) = response_body.data().await {
                let chunk = chunk.map_err(|_| "transfer.import response failed")?;
                let metadata_bytes =
                    (provider_metadata_length - provider_metadata.len()).min(chunk.len());
                if metadata_bytes > 0 {
                    provider_metadata.extend_from_slice(&chunk[..metadata_bytes]);
                    response_body
                        .flow_control()
                        .release_capacity(metadata_bytes)
                        .map_err(|_| "transfer.import flow control failed")?;
                }
                let material = &chunk[metadata_bytes..];
                if observed + material.len() as u64 > byte_length {
                    return Err("transfer.import body exceeded declared length");
                }
                for consumed in material.chunks(FILE_DATA_APPLICATION_CHUNK_BYTES) {
                    std::io::Write::write_all(&mut stage, consumed)
                        .map_err(|_| "transfer.import staging failed")?;
                    observed += consumed.len() as u64;
                    response_body
                        .flow_control()
                        .release_capacity(consumed.len())
                        .map_err(|_| "transfer.import flow control failed")?;
                }
            }
            if provider_metadata.len() != provider_metadata_length {
                return Err("transfer.import provider metadata truncated");
            }
            if provider_metadata_length > 0 {
                let metadata: serde_json::Value = serde_json::from_slice(&provider_metadata)
                    .map_err(|_| "transfer.import provider metadata invalid")?;
                crate::openshell_provider_delivery::prepare_static_binding(&metadata)
                    .map_err(|_| "transfer.import provider intent invalid")?;
                provider_binding = Some(metadata);
            }
            let file = stage
                .complete(Some((byte_length, &sha256)))
                .map_err(|_| "transfer.import body digest or length mismatch")?;
            crate::sandbox_bridge::ImportEntry::File { executable, file }
        }
        _ => return Err("transfer.import entry kind invalid"),
    };
    Ok((
        RawImportEntry {
            incarnation_id,
            attachment_generation,
            slot,
            relative_path,
            entry,
        },
        provider_binding,
    ))
}

/// Streams one exported file payload under `POST /api/nanohost/transport/objects/bytes/export`.
pub async fn upload_transfer_export_bytes(
    authority: &str,
    sender: &mut h2::client::SendRequest<Bytes>,
    object_id: &str,
    max_byte_length: u64,
    result: &RetainedExportResult,
) -> Result<(), &'static str> {
    const OBJECT_ID_HEADER: &str = "x-openkit-object-id";
    if result.request_id() != object_id
        || !is_lowercase_hex(object_id, 64)
        || result.byte_length() > max_byte_length
    {
        return Err("transfer.export payload invalid");
    }
    let mut source = result.reader()?;
    let relative_path = encode_relative_path(result.relative_path())?;
    let request = Request::builder()
        .method(Method::POST)
        .uri(format!(
            "{}/api/nanohost/transport/objects/bytes/export",
            authority.trim_end_matches('/')
        ))
        .header("content-type", FILE_CONTENT_TYPE)
        .header("content-length", result.byte_length().to_string())
        .header(OBJECT_ID_HEADER, object_id)
        .header(REQUEST_ID_HEADER, result.request_id())
        .header(SLOT_HEADER, result.slot())
        .header(RELATIVE_PATH_HEADER, relative_path)
        .header(SHA256_HEADER, result.sha256())
        .header(BYTE_LENGTH_HEADER, result.byte_length().to_string())
        .body(())
        .map_err(|_| "transfer.export request invalid")?;
    let mut ready = sender
        .clone()
        .ready()
        .await
        .map_err(|_| "transfer.export connection closed")?;
    let (response, mut request_body) = ready
        .send_request(request, false)
        .map_err(|_| "transfer.export request send failed")?;
    let mut offset = 0_u64;
    let mut buffer = [0_u8; FILE_DATA_APPLICATION_CHUNK_BYTES];
    while offset < result.byte_length() {
        let wanted =
            (result.byte_length() - offset).min(FILE_DATA_APPLICATION_CHUNK_BYTES as u64) as usize;
        request_body.reserve_capacity(wanted);
        let available = std::future::poll_fn(|context| request_body.poll_capacity(context))
            .await
            .ok_or("transfer.export flow control closed")?
            .map_err(|_| "transfer.export flow control failed")?;
        let sent = available.min(wanted);
        if sent == 0 {
            continue;
        }
        std::io::Read::read_exact(&mut source, &mut buffer[..sent])
            .map_err(|_| "transfer.export retained source changed")?;
        request_body
            .send_data(Bytes::copy_from_slice(&buffer[..sent]), false)
            .map_err(|_| "transfer.export chunk send failed")?;
        offset += sent as u64;
    }
    request_body
        .send_data(Bytes::new(), true)
        .map_err(|_| "transfer.export finish send failed")?;
    let response = response
        .await
        .map_err(|_| "transfer.export response failed")?;
    if response.status() != StatusCode::NO_CONTENT {
        return Err("transfer.export upload rejected");
    }
    let mut response_body = response.into_body();
    if response_body
        .data()
        .await
        .transpose()
        .map_err(|_| "transfer.export response body failed")?
        .is_some()
    {
        return Err("transfer.export non-empty ack rejected");
    }
    Ok(())
}

/// Fetches ephemeral runtime-env check values under `POST /api/nanohost/transport/objects/bytes/collect-checks` (R6).
pub async fn fetch_transfer_collect_checks(
    authority: &str,
    sender: &mut h2::client::SendRequest<Bytes>,
    object_id: &str,
) -> Result<serde_json::Value, &'static str> {
    const OBJECT_ID_HEADER: &str = "x-openkit-object-id";
    let body = serde_json::json!({ "objectId": object_id }).to_string();
    let request = Request::builder()
        .method(Method::POST)
        .uri(format!(
            "{}/api/nanohost/transport/objects/bytes/collect-checks",
            authority.trim_end_matches('/')
        ))
        .header("content-type", "application/json")
        .body(())
        .map_err(|_| "transfer.collect checks request invalid")?;
    let mut ready = sender
        .clone()
        .ready()
        .await
        .map_err(|_| "transfer.collect checks connection closed")?;
    let (response, mut request_body) = ready
        .send_request(request, false)
        .map_err(|_| "transfer.collect checks send failed")?;
    request_body
        .send_data(Bytes::from(body), true)
        .map_err(|_| "transfer.collect checks body send failed")?;
    let response = response
        .await
        .map_err(|_| "transfer.collect checks response failed")?;
    if response.status() != StatusCode::OK {
        return Err("transfer.collect checks rejected");
    }
    if required_header(response.headers(), OBJECT_ID_HEADER)? != object_id {
        return Err("transfer.collect checks object id mismatch");
    }
    let mut response_body = response.into_body();
    let mut bytes = BytesMut::new();
    while let Some(chunk) = response_body.data().await {
        let chunk = chunk.map_err(|_| "transfer.collect checks read failed")?;
        if bytes.len() + chunk.len() > 256 * 1024 {
            return Err("transfer.collect checks exceeded bound");
        }
        bytes.extend_from_slice(&chunk);
        response_body
            .flow_control()
            .release_capacity(chunk.len())
            .map_err(|_| "transfer.collect checks flow control failed")?;
    }
    serde_json::from_slice(&bytes).map_err(|_| "transfer.collect checks JSON invalid")
}

/// Streams a workspace collection candidate archive under `POST /api/nanohost/transport/objects/bytes/collect`.
pub async fn upload_transfer_collect_candidate(
    authority: &str,
    sender: &mut h2::client::SendRequest<Bytes>,
    object_id: &str,
    result: &crate::workspace_collect::WorkspaceCollectDelivery,
) -> Result<(), &'static str> {
    const OBJECT_ID_HEADER: &str = "x-openkit-object-id";
    let attempt = async {
        if result.request_id() != object_id
            || !is_lowercase_hex(object_id, 64)
            || result.body_len() > FILE_DATA_BODY_MAX_BYTES
            || !crate::workspace_collect::collect_result_is_admissible(result.body_len())
        {
            return Err("transfer.collect candidate invalid");
        }
        let mut builder = Request::builder()
            .method(Method::POST)
            .uri(format!(
                "{}/api/nanohost/transport/objects/bytes/collect",
                authority.trim_end_matches('/')
            ))
            .header(OBJECT_ID_HEADER, object_id);
        for header in crate::workspace_collect::delivery_headers(result) {
            builder = builder.header(header.name, header.value);
        }
        let request = builder
            .body(())
            .map_err(|_| "transfer.collect candidate request invalid")?;
        let mut ready = sender
            .clone()
            .ready()
            .await
            .map_err(|_| "transfer.collect candidate connection closed")?;
        let (response, mut request_body) = ready
            .send_request(request, false)
            .map_err(|_| "transfer.collect candidate send failed")?;
        let length = result.body_len();
        let mut offset = 0_u64;
        tokio::pin!(response);
        if length == 0 {
            request_body
                .send_data(Bytes::new(), true)
                .map_err(|_| "transfer.collect candidate finish failed")?;
        }
        while offset < length {
            let wanted = (length - offset).min(FILE_DATA_APPLICATION_CHUNK_BYTES as u64) as usize;
            request_body.reserve_capacity(wanted);
            let available = tokio::select! {
                early = &mut response => {
                    let _ = early.map_err(|_| "transfer.collect candidate response failed")?;
                    return Err("transfer.collect candidate rejected early");
                },
                available = std::future::poll_fn(|context| request_body.poll_capacity(context)) => available,
            }
            .ok_or("transfer.collect candidate flow control closed")?
            .map_err(|_| "transfer.collect candidate flow control failed")?;
            let sent = available.min(wanted);
            if sent == 0 {
                continue;
            }
            let bytes = result
                .body_chunk(offset, sent)
                .map_err(|_| "transfer.collect candidate chunk read failed")?;
            offset += bytes.len() as u64;
            request_body
                .send_data(Bytes::from(bytes), offset == length)
                .map_err(|_| "transfer.collect candidate chunk send failed")?;
        }
        let response = response
            .await
            .map_err(|_| "transfer.collect candidate response failed")?;
        if response.status() != StatusCode::NO_CONTENT {
            return Err("transfer.collect candidate upload rejected");
        }
        let mut response_body = response.into_body();
        if response_body
            .data()
            .await
            .transpose()
            .map_err(|_| "transfer.collect candidate ack read failed")?
            .is_some()
        {
            return Err("transfer.collect candidate non-empty ack rejected");
        }
        Ok(())
    };
    tokio::time::timeout(std::time::Duration::from_secs(120), attempt)
        .await
        .unwrap_or(Err("transfer.collect candidate upload timed out"))
}

/// Obsolete test-only compile stub for the deleted `/effects/image.build/input` route.
#[cfg(test)]
async fn fetch_image_build_input(
    _authority: &str,
    _sender: &mut h2::client::SendRequest<Bytes>,
    _request_id: &str,
    _expected_digest: &str,
    _expected_byte_length: u64,
) -> Result<String, &'static str> {
    panic!("obsolete route /api/nanohost/transport/effects/image.build/input deleted; replaced by /api/nanohost/transport/objects/bytes/build-input")
}

/// Polls and completely verifies the one raw `reference.import` response.
#[cfg(test)]
async fn poll_reference_import(
    authority: &str,
    sender: &mut h2::client::SendRequest<Bytes>,
    path: &str,
    staging_root: &std::path::Path,
    deadline: tokio::time::Instant,
) -> Result<Option<PolledEffectCommand>, OuterSessionFailure> {
    let operation = OuterSessionOperation::ImportReference;
    let terminal_without_status =
        |reason| OuterSessionFailure::terminal(OuterSessionStage::Poll, operation, None, reason);
    let reconnect_without_status = |reason| {
        OuterSessionFailure::reconnect(OuterSessionStage::Poll, operation, None, reason, None)
    };
    let request = Request::builder()
        .method(Method::POST)
        .uri(format!("{}{}", authority.trim_end_matches('/'), path))
        .header("content-type", "application/json")
        .body(())
        .map_err(|_| terminal_without_status("reference.import poll invalid"))?;
    let mut ready = sender
        .clone()
        .ready()
        .await
        .map_err(|_| reconnect_without_status("effect connection closed"))?;
    let (response, mut request_body) = ready
        .send_request(request, false)
        .map_err(|_| reconnect_without_status("reference.import poll send failed"))?;
    request_body
        .send_data(Bytes::from_static(b"{}"), true)
        .map_err(|_| reconnect_without_status("reference.import poll body send failed"))?;
    #[cfg(all(test, target_os = "linux"))]
    crate::slow_pull_tests::note_poll_send();
    let response = response
        .await
        .map_err(|_| reconnect_without_status("reference.import response failed"))?;
    let trace_context = crate::telemetry::extract(response.headers());
    let status = response.status();
    let terminal = |reason| {
        OuterSessionFailure::terminal(
            OuterSessionStage::Poll,
            operation,
            Some(status.as_u16()),
            reason,
        )
    };
    let reconnect = |reason| {
        OuterSessionFailure::reconnect(
            OuterSessionStage::Poll,
            operation,
            Some(status.as_u16()),
            reason,
            None,
        )
    };
    if status == StatusCode::NO_CONTENT {
        let mut body = response.into_body();
        if body
            .data()
            .await
            .transpose()
            .map_err(|_| reconnect("reference.import response failed"))?
            .is_some()
        {
            return Err(terminal("reference.import empty response invalid"));
        }
        return Ok(None);
    }
    if status != StatusCode::OK {
        if status == StatusCode::SERVICE_UNAVAILABLE {
            // A partial error response cannot trigger a retry on this physical session.
            tokio::time::timeout_at(
                deadline,
                collect_effect_response_body(status, response.into_body()),
            )
            .await
            .map_err(|_| terminal("effect command poll retry deadline expired"))?
            .map_err(|(_, reason)| terminal(reason))?;
        }
        return Err(terminal("reference.import command poll rejected"));
    }
    let headers = response.headers();
    // Correlation must be proved before a malformed payload can become an effect result.
    // Missing, duplicate or invalid identity retains the session protocol failure.
    let request_id = required_header(headers, REQUEST_ID_HEADER)
        .map_err(terminal)?
        .to_string();
    if !is_lowercase_hex(&request_id, 64) {
        return Err(terminal("reference.import requestId invalid"));
    }
    let mut provider_binding = None;
    let admitted = async {
        let headers = response.headers();
        let incarnation_id = required_header(headers, IMPORT_INCARNATION_HEADER)
            .ok()
            .filter(|value| crate::runtime_identity::canonical_v7(value, "sbxi_"))
            .ok_or_else(|| terminal("reference.import incarnation selector invalid"))?
            .to_owned();
        let generation = required_header(headers, IMPORT_ATTACHMENT_GENERATION_HEADER)
            .map_err(|_| terminal("reference.import attachment generation invalid"))?;
        let attachment_generation = generation
            .parse::<u64>()
            .ok()
            .filter(|value| {
                (1..=9_007_199_254_740_991).contains(value) && value.to_string() == generation
            })
            .ok_or_else(|| terminal("reference.import attachment generation invalid"))?;
        if required_header(headers, "content-type").map_err(terminal)? != FILE_CONTENT_TYPE {
            return Err(terminal("reference.import content type invalid"));
        }
        let slot = required_header(headers, SLOT_HEADER)
            .map_err(terminal)?
            .to_string();
        if !is_valid_slot(&slot) {
            return Err(terminal("reference.import slot invalid"));
        }
        let encoded_path = required_header(headers, RELATIVE_PATH_HEADER).map_err(terminal)?;
        let relative_path = decode_relative_path(encoded_path).map_err(terminal)?;
        let entry_kind = required_header(headers, ENTRY_KIND_HEADER).map_err(terminal)?;
        let content_length_text = required_header(headers, "content-length").map_err(terminal)?;
        let content_length = content_length_text
            .parse::<u64>()
            .ok()
            .filter(|length| length.to_string() == content_length_text)
            .ok_or_else(|| terminal("reference.import content length invalid"))?;
        let provider_metadata_length = match headers.get("x-openkit-provider-binding-bytes") {
            None => 0,
            Some(value) => {
                let value = value
                    .to_str()
                    .map_err(|_| terminal("reference.import Provider metadata length invalid"))?;
                let length = value
                    .parse::<usize>()
                    .ok()
                    .filter(|length| {
                        *length > 0 && *length <= 1024 * 1024 && length.to_string() == value
                    })
                    .ok_or_else(|| terminal("reference.import Provider metadata length invalid"))?;
                if slot != "runtime-credential" || entry_kind != "file" {
                    return Err(terminal("reference.import Provider carriage invalid"));
                }
                length
            }
        };
        let entry = match entry_kind {
            "directory" => {
                if slot != "worker-supply"
                    || content_length != 0
                    || [SHA256_HEADER, BYTE_LENGTH_HEADER, EXECUTABLE_HEADER]
                        .iter()
                        .any(|name| headers.contains_key(*name))
                {
                    return Err(terminal("reference.import directory metadata invalid"));
                }
                // Complete the empty body before the command can reach any Sandbox effect.
                let mut body = response.into_body();
                while let Some(chunk) = body.data().await {
                    if !chunk
                        .map_err(|_| reconnect("reference.import response failed"))?
                        .is_empty()
                    {
                        return Err(terminal("reference.import directory body invalid"));
                    }
                }
                crate::sandbox_bridge::ImportEntry::Directory
            }
            "file" => {
                let executable =
                    match required_header(headers, EXECUTABLE_HEADER).map_err(terminal)? {
                        "true" if slot == "worker-supply" => true,
                        "false" => false,
                        _ => return Err(terminal("reference.import executable invalid")),
                    };
                let sha256 = required_header(headers, SHA256_HEADER)
                    .map_err(terminal)?
                    .to_string();
                if !sha256
                    .strip_prefix("sha256:")
                    .is_some_and(|digest| is_lowercase_hex(digest, 64))
                {
                    return Err(terminal("reference.import digest invalid"));
                }
                let byte_length_text =
                    required_header(headers, BYTE_LENGTH_HEADER).map_err(terminal)?;
                let byte_length = byte_length_text
                    .parse::<u64>()
                    .ok()
                    .filter(|length| {
                        length.to_string() == byte_length_text
                            && *length
                                <= if matches!(
                                    slot.as_str(),
                                    "artifact-input" | "turn-inputs" | "context"
                                ) {
                                    crate::file_transfer::FILE_BYTES
                                } else {
                                    FILE_DATA_BODY_MAX_BYTES
                                }
                    })
                    .ok_or_else(|| terminal("reference.import byte length invalid"))?;
                if content_length != byte_length + provider_metadata_length as u64
                    || (provider_metadata_length > 0
                        && (executable || byte_length == 0 || byte_length > 1024 * 1024))
                {
                    return Err(terminal("reference.import length mismatch"));
                }
                let mut provider_metadata = Vec::with_capacity(provider_metadata_length);
                let mut response_body = response.into_body();
                let mut stage = if matches!(
                    slot.as_str(),
                    "runtime-credential" | "runtime-credential-replace"
                ) {
                    crate::file_transfer::FileStage::create_memory(byte_length)
                } else {
                    crate::file_transfer::FileStage::create(staging_root, byte_length, byte_length)
                }
                .map_err(|_| terminal("reference.import capacity unavailable"))?;
                let mut observed = 0_u64;
                while let Some(chunk) = response_body.data().await {
                    let chunk = chunk.map_err(|_| reconnect("reference.import response failed"))?;
                    let metadata_bytes =
                        (provider_metadata_length - provider_metadata.len()).min(chunk.len());
                    if metadata_bytes > 0 {
                        provider_metadata.extend_from_slice(&chunk[..metadata_bytes]);
                        response_body
                            .flow_control()
                            .release_capacity(metadata_bytes)
                            .map_err(|_| terminal("reference.import flow control failed"))?;
                    }
                    let material = &chunk[metadata_bytes..];
                    if observed + material.len() as u64 > byte_length {
                        return Err(terminal("reference.import body exceeded declared length"));
                    }
                    for consumed in material.chunks(FILE_DATA_APPLICATION_CHUNK_BYTES) {
                        std::io::Write::write_all(&mut stage, consumed)
                            .map_err(|_| terminal("reference.import staging failed"))?;
                        observed += consumed.len() as u64;
                        response_body
                            .flow_control()
                            .release_capacity(consumed.len())
                            .map_err(|_| terminal("reference.import flow control failed"))?;
                    }
                }
                if provider_metadata.len() != provider_metadata_length {
                    return Err(terminal("reference.import Provider metadata truncated"));
                }
                if provider_metadata_length > 0 {
                    let metadata: serde_json::Value = serde_json::from_slice(&provider_metadata)
                        .map_err(|_| terminal("reference.import Provider metadata invalid"))?;
                    crate::openshell_provider_delivery::prepare_static_binding(&metadata)
                        .map_err(|_| terminal("reference.import Provider intent invalid"))?;
                    provider_binding = Some(metadata);
                }
                let file = stage
                    .complete(Some((byte_length, &sha256)))
                    .map_err(|_| terminal("reference.import body digest or length mismatch"))?;
                crate::sandbox_bridge::ImportEntry::File { executable, file }
            }
            _ => return Err(terminal("reference.import entry kind invalid")),
        };
        Ok(RawImportEntry {
            incarnation_id,
            attachment_generation,
            slot,
            relative_path,
            entry,
        })
    }
    .await;
    let (file_data, admission_failure) = match admitted {
        Ok(entry) => (Some(entry), None),
        // No helper ran. Only the correlated local validation failure is settled;
        // physical transport loss still uses its existing reconnect/unknown fence.
        Err(failure) if failure.disposition() == OuterSessionDisposition::Terminal => {
            (None, Some(failure.reason()))
        }
        Err(failure) => return Err(failure),
    };
    Ok(Some(PolledEffectCommand {
        kind: RuntimeEffectKind::ImportReference,
        request_id,
        origin_physical_epoch: None,
        input: provider_binding.map_or_else(
            || serde_json::json!({}),
            |binding| serde_json::json!({"providerBinding": binding}),
        ),
        trace_context,
        file_data,
        admission_failure,
    }))
}

/// Submits one bounded correlated result on its fixed matching path.
///
/// # Errors
///
/// Rejects malformed identity, an oversized result, transport failure, or a
/// definitive response other than an empty `204`. Exact empty `503` image settlement deferral
/// redelivers the same result once per second without ending the epoch. Callers retain a result for a successor rather
/// than re-executing the accepted local effect.
#[cfg(test)]
pub async fn submit_effect_result(
    authority: &str,
    sender: &mut h2::client::SendRequest<Bytes>,
    command: &PolledEffectCommand,
    result: serde_json::Value,
) -> Result<(), OuterSessionFailure> {
    let operation = OuterSessionOperation::from(command.kind);
    let terminal_without_status =
        |reason| OuterSessionFailure::terminal(OuterSessionStage::Result, operation, None, reason);
    if command.request_id.is_empty() {
        return Err(terminal_without_status("effect result requestId invalid"));
    }
    let (_, path, _) = EFFECT_PATHS
        .iter()
        .find(|(_, _, kind)| *kind == command.kind)
        .ok_or_else(|| terminal_without_status("effect result path unavailable"))?;
    let mut body = result
        .as_object()
        .cloned()
        .ok_or_else(|| terminal_without_status("effect result body invalid"))?;
    if body.contains_key("requestId") {
        return Err(terminal_without_status("effect result body invalid"));
    }
    body.insert(
        "requestId".to_string(),
        serde_json::Value::String(command.request_id.clone()),
    );
    let body = serde_json::to_vec(&body)
        .map_err(|_| terminal_without_status("effect result body invalid"))?;
    if body.len() > crate::sandbox_bridge::NANOHOST_CONTROL_IN_FLIGHT_BYTES {
        return Err(terminal_without_status("effect result body exceeded bound"));
    }
    loop {
        let (status, response, _, _) =
            match send_effect_request(authority, sender, path, &body, Some(&command.trace_context))
                .await
            {
                Ok(response) => response,
                Err((status, error)) => {
                    let delivery_uncertain = matches!(
                        error,
                        "effect connection closed"
                            | "effect request send failed"
                            | "effect request body send failed"
                            | "effect response failed"
                    );
                    return Err(if delivery_uncertain {
                        OuterSessionFailure::reconnect(
                            OuterSessionStage::Result,
                            operation,
                            status.map(|status| status.as_u16()),
                            error,
                            None,
                        )
                    } else {
                        OuterSessionFailure::terminal(
                            OuterSessionStage::Result,
                            operation,
                            status.map(|status| status.as_u16()),
                            error,
                        )
                    });
                }
            };
        if status == StatusCode::SERVICE_UNAVAILABLE
            && response.is_empty()
            && matches!(
                command.kind,
                RuntimeEffectKind::AcquireImage | RuntimeEffectKind::BuildImage
            )
        {
            // The Core defers only a validated preparation result whose local persistence failed.
            // Keep the single completed result; never re-execute its command or poll another effect.
            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
            continue;
        }
        if status == StatusCode::SERVICE_UNAVAILABLE
            && command.kind == RuntimeEffectKind::CreateSandbox
        {
            return Err(OuterSessionFailure::reconnect(
                OuterSessionStage::Result,
                operation,
                Some(status.as_u16()),
                "Create receipt settlement deferred",
                None,
            ));
        }
        if status != StatusCode::NO_CONTENT || !response.is_empty() {
            return Err(OuterSessionFailure::terminal(
                OuterSessionStage::Result,
                operation,
                Some(status.as_u16()),
                "effect result rejected",
            ));
        }
        return Ok(());
    }
}

/// Sends one retained complete `file.export` body on its fixed result path.
///
/// # Errors
///
/// Returns `file export result delivery uncertain` only when a successor may
/// resend the unchanged retained tuple. Any received non-204 status is a
/// definitive rejection and must not be retried.
#[cfg(test)]
pub async fn submit_file_export_result(
    authority: &str,
    sender: &mut h2::client::SendRequest<Bytes>,
    command: &PolledEffectCommand,
    result: &RetainedExportResult,
) -> Result<(), OuterSessionFailure> {
    let operation = OuterSessionOperation::ExportFile;
    let terminal_without_status =
        |reason| OuterSessionFailure::terminal(OuterSessionStage::Result, operation, None, reason);
    let reconnect_without_status = |reason| {
        OuterSessionFailure::reconnect(OuterSessionStage::Result, operation, None, reason, None)
    };
    if command.kind != RuntimeEffectKind::ExportFile
        || command.request_id != result.request_id()
        || !is_lowercase_hex(result.request_id(), 64)
        || result.byte_length()
            > command
                .input
                .get("maxByteLength")
                .and_then(serde_json::Value::as_u64)
                .unwrap_or(0)
    {
        return Err(terminal_without_status("file export result invalid"));
    }
    let mut source = result.reader().map_err(terminal_without_status)?;
    let (_, path, _) = EFFECT_PATHS
        .iter()
        .find(|(_, _, kind)| *kind == RuntimeEffectKind::ExportFile)
        .ok_or_else(|| terminal_without_status("file export result path unavailable"))?;
    let relative_path =
        encode_relative_path(result.relative_path()).map_err(terminal_without_status)?;
    let mut request = Request::builder()
        .method(Method::POST)
        .uri(format!("{}{}", authority.trim_end_matches('/'), path))
        .header("content-type", FILE_CONTENT_TYPE)
        .header("content-length", result.byte_length().to_string())
        .header(REQUEST_ID_HEADER, result.request_id())
        .header(SLOT_HEADER, result.slot())
        .header(RELATIVE_PATH_HEADER, relative_path)
        .header(SHA256_HEADER, result.sha256())
        .header(BYTE_LENGTH_HEADER, result.byte_length().to_string())
        .body(())
        .map_err(|_| terminal_without_status("file export result invalid"))?;
    crate::telemetry::inject(&command.trace_context, request.headers_mut());
    let mut ready = sender
        .clone()
        .ready()
        .await
        .map_err(|_| reconnect_without_status("file export result delivery uncertain"))?;
    let (response, mut request_body) = ready
        .send_request(request, false)
        .map_err(|_| reconnect_without_status("file export result delivery uncertain"))?;
    let mut offset = 0_u64;
    let mut buffer = [0_u8; FILE_DATA_APPLICATION_CHUNK_BYTES];
    while offset < result.byte_length() {
        let wanted =
            (result.byte_length() - offset).min(FILE_DATA_APPLICATION_CHUNK_BYTES as u64) as usize;
        request_body.reserve_capacity(wanted);
        let available = std::future::poll_fn(|context| request_body.poll_capacity(context))
            .await
            .ok_or_else(|| reconnect_without_status("file export result delivery uncertain"))?
            .map_err(|_| reconnect_without_status("file export result delivery uncertain"))?;
        let sent = available.min(wanted);
        if sent == 0 {
            continue;
        }
        std::io::Read::read_exact(&mut source, &mut buffer[..sent])
            .map_err(|_| terminal_without_status("file export retained source changed"))?;
        request_body
            .send_data(Bytes::copy_from_slice(&buffer[..sent]), false)
            .map_err(|_| reconnect_without_status("file export result delivery uncertain"))?;
        offset += sent as u64;
    }
    request_body
        .send_data(Bytes::new(), true)
        .map_err(|_| reconnect_without_status("file export result delivery uncertain"))?;
    let response = response
        .await
        .map_err(|_| reconnect_without_status("file export result delivery uncertain"))?;
    let status = response.status();
    if status != StatusCode::NO_CONTENT {
        return Err(OuterSessionFailure::terminal(
            OuterSessionStage::Result,
            operation,
            Some(status.as_u16()),
            "file export result rejected",
        ));
    }
    let mut response_body = response.into_body();
    if response_body
        .data()
        .await
        .transpose()
        .map_err(|_| {
            OuterSessionFailure::reconnect(
                OuterSessionStage::Result,
                operation,
                Some(status.as_u16()),
                "file export result delivery uncertain",
                None,
            )
        })?
        .is_some()
    {
        return Err(OuterSessionFailure::terminal(
            OuterSessionStage::Result,
            operation,
            Some(status.as_u16()),
            "file export result rejected",
        ));
    }
    Ok(())
}

/// Sends one `workspace.collect` result on the fixed file-data reservation.
///
/// JSON outcomes are exact bytes. A candidate is `application/octet-stream` with
/// the snapshot-pair headers. This does not share `submit_effect_result`, which
/// rewrites JSON and rejects a body that already contains `requestId`.
///
/// # Errors
///
/// A reconnect failure leaves collection delivery unknown; the successor polls
/// for a new Core request. Any received non-204 status is a definitive rejection.
#[cfg(test)]
pub async fn submit_workspace_collect_result(
    authority: &str,
    sender: &mut h2::client::SendRequest<Bytes>,
    command: &PolledEffectCommand,
    result: &crate::workspace_collect::WorkspaceCollectDelivery,
) -> Result<(), OuterSessionFailure> {
    let attempt = async {
        let operation = OuterSessionOperation::CollectWorkspace;
        let terminal_without_status = |reason| {
            OuterSessionFailure::terminal(OuterSessionStage::Result, operation, None, reason)
        };
        let reconnect_without_status = |reason| {
            OuterSessionFailure::reconnect(OuterSessionStage::Result, operation, None, reason, None)
        };
        if command.kind != RuntimeEffectKind::CollectWorkspace
            || command.request_id != result.request_id()
            || !is_lowercase_hex(result.request_id(), 64)
            || result.body_len() > FILE_DATA_BODY_MAX_BYTES
            || !crate::workspace_collect::collect_result_is_admissible(result.body_len())
        {
            return Err(terminal_without_status("workspace collect result invalid"));
        }
        let (_, path, _) = EFFECT_PATHS
            .iter()
            .find(|(_, _, kind)| *kind == RuntimeEffectKind::CollectWorkspace)
            .ok_or_else(|| terminal_without_status("workspace collect result path unavailable"))?;
        let mut request = Request::builder().method(Method::POST).uri(format!(
            "{}{}",
            authority.trim_end_matches('/'),
            path
        ));
        for header in crate::workspace_collect::delivery_headers(result) {
            request = request.header(header.name, header.value);
        }
        let mut request = request
            .body(())
            .map_err(|_| terminal_without_status("workspace collect result invalid"))?;
        crate::telemetry::inject(&command.trace_context, request.headers_mut());
        let mut ready =
            sender.clone().ready().await.map_err(|_| {
                reconnect_without_status("workspace collect result delivery uncertain")
            })?;
        let (response, mut request_body) = ready
            .send_request(request, false)
            .map_err(|_| reconnect_without_status("workspace collect result delivery uncertain"))?;
        let length = result.body_len();
        let mut offset = 0u64;
        tokio::pin!(response);
        if length == 0 {
            request_body.send_data(Bytes::new(), true).map_err(|_| {
                reconnect_without_status("workspace collect result delivery uncertain")
            })?;
        }
        while offset < length {
            let wanted = (length - offset).min(FILE_DATA_APPLICATION_CHUNK_BYTES as u64) as usize;
            request_body.reserve_capacity(wanted);
            let available = tokio::select! {
            early = &mut response => {
                let early = early.map_err(|_| reconnect_without_status("workspace collect result delivery uncertain"))?;
                return Err(OuterSessionFailure::terminal(OuterSessionStage::Result,
                    operation, Some(early.status().as_u16()), "workspace collect result rejected"));
            },
            available = std::future::poll_fn(|context| request_body.poll_capacity(context)) => available,
        }.ok_or_else(|| reconnect_without_status("workspace collect result delivery uncertain"))?
            .map_err(|_| reconnect_without_status("workspace collect result delivery uncertain"))?;
            let sent = available.min(wanted);
            if sent == 0 {
                continue;
            }
            let bytes = result.body_chunk(offset, sent).map_err(|_| {
                reconnect_without_status("workspace collect result delivery uncertain")
            })?;
            offset += bytes.len() as u64;
            request_body
                .send_data(Bytes::from(bytes), offset == length)
                .map_err(|_| {
                    reconnect_without_status("workspace collect result delivery uncertain")
                })?;
        }
        let response = response
            .await
            .map_err(|_| reconnect_without_status("workspace collect result delivery uncertain"))?;
        let status = response.status();
        if status != StatusCode::NO_CONTENT {
            return Err(OuterSessionFailure::terminal(
                OuterSessionStage::Result,
                operation,
                Some(status.as_u16()),
                "workspace collect result rejected",
            ));
        }
        let mut response_body = response.into_body();
        if response_body
            .data()
            .await
            .transpose()
            .map_err(|_| {
                OuterSessionFailure::reconnect(
                    OuterSessionStage::Result,
                    operation,
                    Some(status.as_u16()),
                    "workspace collect result delivery uncertain",
                    None,
                )
            })?
            .is_some()
        {
            return Err(OuterSessionFailure::terminal(
                OuterSessionStage::Result,
                operation,
                Some(status.as_u16()),
                "workspace collect result rejected",
            ));
        }
        Ok(())
    };
    tokio::time::timeout(std::time::Duration::from_secs(120), attempt)
        .await
        .unwrap_or_else(|_| {
            Err(OuterSessionFailure::reconnect(
                OuterSessionStage::Result,
                OuterSessionOperation::CollectWorkspace,
                None,
                "workspace collect result delivery uncertain",
                None,
            ))
        })
}

/// Returns one required non-duplicated visible-ASCII response header.
fn required_header<'a>(headers: &'a HeaderMap, name: &str) -> Result<&'a str, &'static str> {
    let mut values = headers.get_all(name).iter();
    let value = values.next().ok_or("file-data header missing")?;
    if values.next().is_some() {
        return Err("file-data header duplicated");
    }
    value.to_str().map_err(|_| "file-data header invalid")
}

/// Returns whether one identity is exact lowercase hexadecimal text.
fn is_lowercase_hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

/// Returns whether one package slot matches the closed ASCII slot grammar.
fn is_valid_slot(value: &str) -> bool {
    let mut bytes = value.bytes();
    value.len() <= 128
        && bytes
            .next()
            .is_some_and(|byte| byte.is_ascii_alphanumeric())
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

/// Decodes and verifies the canonical uppercase-percent relative-path header.
fn decode_relative_path(encoded: &str) -> Result<PathBuf, &'static str> {
    if encoded.is_empty()
        || encoded.len() > 4096
        || encoded.starts_with('/')
        || encoded.ends_with('/')
        || encoded.contains("//")
        || !encoded.is_ascii()
    {
        return Err("file-data relative path invalid");
    }
    let source = encoded.as_bytes();
    let mut decoded = Vec::with_capacity(source.len());
    let mut index = 0;
    while index < source.len() {
        if source[index] == b'%' {
            if index + 2 >= source.len() {
                return Err("file-data relative path invalid");
            }
            let high = decode_hex(source[index + 1])?;
            let low = decode_hex(source[index + 2])?;
            decoded.push((high << 4) | low);
            index += 3;
        } else {
            decoded.push(source[index]);
            index += 1;
        }
    }
    let decoded = String::from_utf8(decoded).map_err(|_| "file-data relative path invalid")?;
    if decoded.contains('\\') || decoded.chars().any(char::is_control) {
        return Err("file-data relative path invalid");
    }
    let path = PathBuf::from(&decoded);
    if path.is_absolute()
        || path
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
        || path.components().collect::<PathBuf>() != path
        || encode_relative_path(&path)? != encoded
    {
        return Err("file-data relative path invalid");
    }
    Ok(path)
}

/// Encodes one normalized UTF-8 relative path into its canonical header form.
fn encode_relative_path(path: &Path) -> Result<String, &'static str> {
    if path.as_os_str().is_empty()
        || path.is_absolute()
        || path
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
        || path.components().collect::<PathBuf>() != path
    {
        return Err("file-data relative path invalid");
    }
    let path = path.to_str().ok_or("file-data relative path invalid")?;
    let mut encoded = String::with_capacity(path.len());
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    for byte in path.bytes() {
        if byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')' | b'/'
            )
        {
            encoded.push(char::from(byte));
        } else {
            encoded.push('%');
            encoded.push(char::from(HEX[(byte >> 4) as usize]));
            encoded.push(char::from(HEX[(byte & 0x0f) as usize]));
        }
    }
    if encoded.len() > 4096 {
        return Err("file-data relative path invalid");
    }
    Ok(encoded)
}

/// Decodes one canonical uppercase hexadecimal digit.
fn decode_hex(byte: u8) -> Result<u8, &'static str> {
    match byte {
        b'0'..=b'9' => Ok(byte - b'0'),
        b'A'..=b'F' => Ok(byte - b'A' + 10),
        _ => Err("file-data relative path invalid"),
    }
}

/// Sends one ordinary fixed-path JSON request and collects its bounded response.
///
/// Failures carry the received status, if any, and a fixed non-secret reason;
/// response-body failure must not erase headers already received.
#[cfg(test)]
async fn send_effect_request(
    authority: &str,
    sender: &mut h2::client::SendRequest<Bytes>,
    path: &str,
    body: &[u8],
    context: Option<&opentelemetry::Context>,
) -> Result<
    (StatusCode, BytesMut, opentelemetry::Context, Option<String>),
    (Option<StatusCode>, &'static str),
> {
    let mut request = Request::builder()
        .method(Method::POST)
        .uri(format!("{}{}", authority.trim_end_matches('/'), path))
        .header("content-type", "application/json")
        .body(())
        .map_err(|_| (None, "effect request invalid"))?;
    if let Some(context) = context {
        crate::telemetry::inject(context, request.headers_mut());
    }
    let mut ready = sender
        .clone()
        .ready()
        .await
        .map_err(|_| (None, "effect connection closed"))?;
    let (response, mut request_body) = ready
        .send_request(request, false)
        .map_err(|_| (None, "effect request send failed"))?;
    request_body
        .send_data(Bytes::copy_from_slice(body), true)
        .map_err(|_| (None, "effect request body send failed"))?;
    #[cfg(all(test, target_os = "linux"))]
    if EFFECT_PATHS.iter().any(|(poll, _, _)| *poll == path) {
        crate::slow_pull_tests::note_poll_send();
    }
    let response = response
        .await
        .map_err(|_| (None, "effect response failed"))?;
    let context = crate::telemetry::extract(response.headers());
    let mut origin = response.headers().get_all(ORIGIN_EPOCH_HEADER).iter();
    let origin_physical_epoch = origin
        .next()
        .and_then(|value| value.to_str().ok())
        .filter(|_| origin.next().is_none())
        .map(str::to_owned);
    let status = response.status();
    let bytes = collect_effect_response_body(status, response.into_body()).await?;
    Ok((status, bytes, context, origin_physical_epoch))
}

/// Collects a complete control response using the existing in-flight byte limit.
#[cfg(test)]
async fn collect_effect_response_body(
    status: StatusCode,
    mut response_body: h2::RecvStream,
) -> Result<BytesMut, (Option<StatusCode>, &'static str)> {
    let mut bytes = BytesMut::new();
    while let Some(chunk) = response_body.data().await {
        let chunk = chunk.map_err(|_| (Some(status), "effect response failed"))?;
        if bytes.len() + chunk.len() > crate::sandbox_bridge::NANOHOST_CONTROL_IN_FLIGHT_BYTES {
            return Err((Some(status), "effect response exceeded bound"));
        }
        response_body
            .flow_control()
            .release_capacity(chunk.len())
            .map_err(|_| (Some(status), "effect response flow control failed"))?;
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

/// Test-only bounded request used to prove predecessor and replay fencing.
#[cfg(test)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OuterSessionEnvelope {
    nanohost_id: String,
    connection_generation: u64,
    request_id: String,
    operation: String,
    byte_length: usize,
}

#[cfg(test)]
impl OuterSessionEnvelope {
    /// Creates one untrusted envelope for validation by [`OuterSessionState::accept`].
    pub fn new(
        nanohost_id: &str,
        connection_generation: u64,
        request_id: &str,
        operation: &str,
        byte_length: usize,
    ) -> Self {
        Self {
            nanohost_id: nanohost_id.to_string(),
            connection_generation,
            request_id: request_id.to_string(),
            operation: operation.to_string(),
            byte_length,
        }
    }

    /// Returns the exact request identity carried by the envelope.
    pub fn request_id(&self) -> &str {
        &self.request_id
    }
}

/// Test-only predecessor-fenced state for one connection generation.
#[cfg(test)]
pub struct OuterSessionState {
    nanohost_id: String,
    connection_generation: u64,
    predecessor_generation: Option<u64>,
    predecessor_closed: bool,
    accepted_requests: std::collections::BTreeSet<String>,
    cancelled: bool,
}

#[cfg(test)]
impl OuterSessionState {
    /// Creates one inactive successor or one predecessor-free current generation.
    pub fn new(
        nanohost_id: &str,
        connection_generation: u64,
        predecessor_generation: Option<u64>,
    ) -> Self {
        Self {
            nanohost_id: nanohost_id.to_string(),
            connection_generation,
            predecessor_generation,
            predecessor_closed: predecessor_generation.is_none(),
            accepted_requests: std::collections::BTreeSet::new(),
            cancelled: false,
        }
    }

    /// Records exact predecessor closure before a successor may carry work.
    ///
    /// # Errors
    ///
    /// Returns an error when the supplied generation is not the declared predecessor.
    pub fn close_predecessor(&mut self, generation: u64) -> Result<(), &'static str> {
        if self.predecessor_generation != Some(generation) {
            return Err("outer-session predecessor mismatch");
        }
        self.predecessor_closed = true;
        Ok(())
    }

    /// Accepts one exact, bounded, non-replayed request for the current generation.
    ///
    /// # Errors
    ///
    /// Rejects cancelled state, an open predecessor, identity or generation mismatch,
    /// malformed identity, replay, or a control envelope above the owned byte ceiling.
    pub fn accept(&mut self, envelope: &OuterSessionEnvelope) -> Result<(), &'static str> {
        if self.cancelled {
            return Err("outer session cancelled");
        }
        if !self.predecessor_closed {
            return Err("outer-session predecessor remains open");
        }
        if envelope.nanohost_id != self.nanohost_id
            || envelope.connection_generation != self.connection_generation
        {
            return Err("outer-session identity mismatch");
        }
        if envelope.request_id.is_empty()
            || envelope.operation.is_empty()
            || envelope.request_id.contains(['\r', '\n', '\0'])
            || envelope.operation.contains(['\r', '\n', '\0'])
            || envelope.byte_length > crate::sandbox_bridge::NANOHOST_CONTROL_IN_FLIGHT_BYTES
        {
            return Err("outer-session envelope rejected");
        }
        if !self.accepted_requests.insert(envelope.request_id.clone()) {
            return Err("outer-session request replay");
        }
        Ok(())
    }

    /// Verifies that one result belongs to an accepted request on this generation.
    ///
    /// # Errors
    ///
    /// Rejects cancelled state, unknown requests, and mismatched result identity.
    pub fn validate_result_identity(
        &self,
        request_id: &str,
        result_request_id: &str,
    ) -> Result<(), &'static str> {
        if self.cancelled
            || request_id != result_request_id
            || !self.accepted_requests.contains(request_id)
        {
            return Err("outer-session result identity mismatch");
        }
        Ok(())
    }

    /// Cancels the current generation and rejects every later request or result.
    pub fn cancel(&mut self) {
        self.cancelled = true;
    }
}

#[cfg(test)]
#[path = "nanocore_tls_tests.rs"]
pub(crate) mod native_tls_tests;

#[cfg(test)]
#[path = "nanocore_connection_tests.rs"]
mod nanocore_connection_tests;

#[cfg(test)]
#[path = "nanocore_tls_io_tests.rs"]
mod nanocore_tls_io_tests;

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicBool;

    use super::*;
    use crate::credential_slots::{CredentialSlot, SelectedCredential};
    use crate::sandbox_bridge::{
        CAPABILITY_IN_FLIGHT_BYTES, CONNECTION_RECEIVE_WINDOW_BYTES, INFERENCE_IN_FLIGHT_BYTES,
        NANOHOST_CONTROL_IN_FLIGHT_BYTES, OUTER_MAX_CONCURRENT_STREAMS,
        PER_STREAM_RECEIVE_WINDOW_BYTES, WORKER_CONTROL_IN_FLIGHT_BYTES,
    };

    const TEST_IMPORT_INCARNATION: &str = "sbxi_018f1234-5678-7abc-8123-456789abcdef";

    /// Provider metadata framing must not become credential bytes or implicit native authority.
    #[tokio::test]
    async fn provider_import_prefix_preserves_sealed_material_and_rejects_unknown_authority() {
        use sha2::{Digest, Sha256};
        use std::os::fd::AsRawFd;

        for unknown_authority in [false, true] {
            let mut binding = serde_json::json!({
                "declarationId": "provider", "grantId": "grant", "planId": "plan",
                "receiptId": "receipt", "vaultReferenceId": "reference", "materialVersion": 1,
                "providerInstanceId": "logical-provider", "providerType": "generic",
                "credentialKey": "GITHUB_TOKEN", "profileId": "github_mcp",
                "deploymentId": "deployment", "workspaceId": "workspace",
                "accessShape": {
                    "id": "github_mcp", "credentialKey": "GITHUB_TOKEN",
                    "endpoints": [{
                        "name": "github_api", "host": "api.github.com", "port": 443,
                        "binaries": ["/usr/bin/curl"]
                    }]
                },
                "policyIntent": {"additionalFilesystemGrants": [], "additionalNetworkEndpoints": []}
            });
            if unknown_authority {
                binding["futureAuthority"] = serde_json::json!(true);
            }
            let prefix = serde_json::to_vec(&binding).unwrap();
            let material = b"synthetic-provider-bearer\0with-binary-tail\xff";
            let digest = format!("sha256:{:x}", Sha256::digest(material));
            let metadata_length = prefix.len();
            let body_length = prefix.len() + material.len();
            // First split inside JSON; the next DATA frame crosses from JSON into credential bytes.
            let split = prefix.len() / 2;
            let first = prefix[..split].to_vec();
            let mut crossing = prefix[split..].to_vec();
            crossing.extend_from_slice(&material[..3]);
            let tail = material[3..].to_vec();
            let (client_io, server_io) = tokio::io::duplex(65536);
            let (mut sender, connection) = h2::client::handshake(client_io).await.unwrap();
            let driver = tokio::spawn(async move {
                let _ = connection.await;
            });
            let server = tokio::spawn(async move {
                let mut connection = h2::server::handshake(server_io).await.unwrap();
                let (request, mut respond) = connection.accept().await.unwrap().unwrap();
                assert_eq!(
                    request.uri().path(),
                    "/api/nanohost/transport/effects/reference.import"
                );
                let headers = Response::builder()
                    .status(200)
                    .header("content-type", FILE_CONTENT_TYPE)
                    .header("content-length", body_length.to_string())
                    .header(REQUEST_ID_HEADER, "a".repeat(64))
                    .header(IMPORT_INCARNATION_HEADER, TEST_IMPORT_INCARNATION)
                    .header(IMPORT_ATTACHMENT_GENERATION_HEADER, "1")
                    .header(SLOT_HEADER, "runtime-credential")
                    .header(RELATIVE_PATH_HEADER, "provider/plan/receipt")
                    .header(ENTRY_KIND_HEADER, "file")
                    .header(EXECUTABLE_HEADER, "false")
                    .header(SHA256_HEADER, digest)
                    .header(BYTE_LENGTH_HEADER, material.len().to_string())
                    .header(
                        "x-openkit-provider-binding-bytes",
                        metadata_length.to_string(),
                    );
                let mut response = respond
                    .send_response(headers.body(()).unwrap(), false)
                    .unwrap();
                response.send_data(Bytes::from(first), false).unwrap();
                response.send_data(Bytes::from(crossing), false).unwrap();
                response.send_data(Bytes::from(tail), true).unwrap();
                let _ = connection.accept().await;
            });
            let parsed = poll_reference_import(
                "http://core:80",
                &mut sender,
                "/api/nanohost/transport/effects/reference.import",
                std::env::temp_dir().as_path(),
                test_startup_deadline(),
            )
            .await;
            driver.abort();
            server.abort();
            let _ = driver.await;
            let _ = server.await;
            let command = parsed
                .expect("correlated import response")
                .expect("one import command");
            assert_eq!(command.request_id, "a".repeat(64));
            if unknown_authority {
                // A correlated refusal is not an admitted SDK command or sealed material capability.
                assert!(command.admission_failure.is_some());
                assert!(command.file_data.is_none());
                assert!(command.input.get("providerBinding").is_none());
                continue;
            }
            assert!(command.admission_failure.is_none());
            assert_eq!(
                command.input,
                serde_json::json!({"providerBinding": binding})
            );
            let raw = command.file_data.expect("admitted private credential body");
            assert_eq!(raw.slot, "runtime-credential");
            assert_eq!(
                raw.relative_path.as_path(),
                std::path::Path::new("provider/plan/receipt")
            );
            match raw.entry {
                crate::sandbox_bridge::ImportEntry::File { executable, file } => {
                    assert!(!executable);
                    assert_eq!(file.length(), material.len() as u64);
                    let mut reader = file.reader().unwrap();
                    let seals = unsafe { libc::fcntl(reader.as_raw_fd(), libc::F_GET_SEALS) };
                    assert!(
                        seals >= 0,
                        "private credential body must be sealable memory"
                    );
                    let required = libc::F_SEAL_WRITE
                        | libc::F_SEAL_GROW
                        | libc::F_SEAL_SHRINK
                        | libc::F_SEAL_SEAL;
                    assert_eq!(seals & required, required);
                    let mut observed = Vec::new();
                    std::io::Read::read_to_end(&mut reader, &mut observed).unwrap();
                    assert!(
                        observed.as_slice() == material,
                        "sealed body differs from raw material"
                    );
                }
                crate::sandbox_bridge::ImportEntry::Directory => {
                    panic!("Provider material became a directory")
                }
            }
        }
    }

    /// Parses Core dispatcher output before intervening with an unowned authority field.
    #[tokio::test]
    async fn core_produced_fixed_commands_reject_unknown_top_level_fields() {
        let fixtures: serde_json::Value =
            serde_json::from_str(include_str!("core-effect-command-fixture.json")).unwrap();
        for fixture in fixtures.as_array().unwrap() {
            let operation = fixture["kind"].as_str().unwrap();
            let (index, (_, _, kind)) = EFFECT_PATHS
                .iter()
                .enumerate()
                .find(|(_, (path, _, _))| path.rsplit('/').next() == Some(operation))
                .unwrap();
            let bridge = *kind == RuntimeEffectKind::OpenBridge;
            for (extra, legacy_bridge) in [(false, false), (true, false), (false, true)] {
                if legacy_bridge && !bridge {
                    continue;
                }
                let mut command = fixture["command"].clone();
                let dockerfile = fixture["input"]["dockerfile"]
                    .as_str()
                    .unwrap_or_default()
                    .as_bytes()
                    .to_vec();
                if extra {
                    command
                        .as_object_mut()
                        .unwrap()
                        .insert("futureAuthority".into(), serde_json::json!(true));
                }
                if legacy_bridge {
                    command.as_object_mut().unwrap().remove("sandboxBindingRef");
                }
                let (client_io, server_io) = tokio::io::duplex(65536);
                let raw_import = *kind == RuntimeEffectKind::ImportReference && !extra;
                let additive_collect = *kind == RuntimeEffectKind::CollectWorkspace;
                let body = if raw_import {
                    match command["entryKind"].as_str().unwrap() {
                        "directory" => Vec::new(),
                        "file" => command["body"]["hex"]
                            .as_str()
                            .unwrap()
                            .as_bytes()
                            .as_chunks::<2>()
                            .0
                            .iter()
                            .map(|pair| {
                                u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap()
                            })
                            .collect(),
                        _ => panic!("invalid fixture import entry kind"),
                    }
                } else {
                    serde_json::to_vec(&command).unwrap()
                };
                let server = tokio::spawn(async move {
                    let mut connection = h2::server::handshake(server_io).await.unwrap();
                    let (_, mut respond) = connection.accept().await.unwrap().unwrap();
                    let mut headers = Response::builder()
                        .status(200)
                        .header(
                            ORIGIN_EPOCH_HEADER,
                            "hepoch_019af584-0000-7abc-8123-456789abcdef",
                        )
                        .header(
                            "content-type",
                            if raw_import {
                                FILE_CONTENT_TYPE
                            } else {
                                "application/json"
                            },
                        );
                    if raw_import {
                        headers = headers
                            .header("content-length", body.len().to_string())
                            .header(REQUEST_ID_HEADER, command["requestId"].as_str().unwrap())
                            .header(
                                IMPORT_INCARNATION_HEADER,
                                command["incarnationId"].as_str().unwrap(),
                            )
                            .header(
                                IMPORT_ATTACHMENT_GENERATION_HEADER,
                                command["attachmentGeneration"]
                                    .as_u64()
                                    .unwrap()
                                    .to_string(),
                            )
                            .header(SLOT_HEADER, command["slot"].as_str().unwrap())
                            .header(
                                RELATIVE_PATH_HEADER,
                                command["relativePath"].as_str().unwrap(),
                            )
                            .header(ENTRY_KIND_HEADER, command["entryKind"].as_str().unwrap());
                        if command["entryKind"] == "file" {
                            headers = headers
                                .header(
                                    EXECUTABLE_HEADER,
                                    command["executable"].as_bool().unwrap().to_string(),
                                )
                                .header(SHA256_HEADER, command["sha256"].as_str().unwrap())
                                .header(BYTE_LENGTH_HEADER, body.len().to_string());
                        }
                    }
                    let mut response = respond
                        .send_response(headers.body(()).unwrap(), false)
                        .unwrap();
                    response.send_data(Bytes::from(body), true).unwrap();
                    while let Some(request) = connection.accept().await {
                        let (request, mut respond) = request.unwrap();
                        assert!(request.uri().path().ends_with("/image.build/input"));
                        let bytes = &dockerfile;
                        let headers = Response::builder()
                            .status(200)
                            .header("content-type", FILE_CONTENT_TYPE)
                            .header("content-length", bytes.len().to_string())
                            .header(REQUEST_ID_HEADER, command["requestId"].as_str().unwrap())
                            .header(SHA256_HEADER, command["dockerfileDigest"].as_str().unwrap())
                            .header(BYTE_LENGTH_HEADER, bytes.len().to_string());
                        respond
                            .send_response(headers.body(()).unwrap(), false)
                            .unwrap()
                            .send_data(Bytes::copy_from_slice(bytes), true)
                            .unwrap();
                    }
                });
                let (mut sender, driver) = h2::client::handshake(client_io).await.unwrap();
                let driver = tokio::spawn(driver);
                let mut cursor = index;
                let result = poll_effect_command(
                    "http://nanocore.test",
                    &mut sender,
                    &mut cursor,
                    false,
                    std::env::temp_dir().as_path(),
                )
                .await;
                if legacy_bridge || (extra && !additive_collect) {
                    assert!(
                        result.is_err(),
                        "{operation} admitted changed authority fields (extra={extra}, legacy={legacy_bridge})"
                    );
                } else {
                    assert!(
                        matches!(result, Ok(Some(_))),
                        "{operation} refused its Core-produced command"
                    );
                    let command = result.unwrap().unwrap();
                    let input = &command.input;
                    let text = |key: &str| input[key].as_str().unwrap();
                    match kind {
                        RuntimeEffectKind::CreateSandbox => {
                            let policy = crate::openshell_policy::render_sandbox_policy(
                                &input["policyIntent"],
                            )
                            .expect("Core-produced sandbox policy must parse for execution");
                            let endpoint =
                                &policy.network_policies["scoped_package_read"].endpoints[0];
                            assert!(endpoint.allow_encoded_slash);
                            assert_eq!(
                                endpoint.access,
                                openshell_sdk::raw::proto::NetworkAccessPreset::ReadOnly as i32
                            );
                            assert_eq!(endpoint.protocol, "rest");
                            assert_eq!(
                                endpoint.enforcement,
                                openshell_sdk::raw::proto::NetworkEnforcementMode::Enforce as i32
                            );
                            assert_eq!(endpoint.host, "packages.example.com");
                            assert_eq!(endpoint.port, 443);
                            assert!(endpoint.rules.is_empty());
                            let storage = crate::parse_storage_attachment(input.get("storage"))
                                .expect("Core-produced storage must parse for execution");
                            crate::parse_sandbox_environment(input.get("environment"))
                                .expect("Core-produced environment must parse for execution");
                            assert!(crate::storage_targets_allowed(&policy, &storage));
                            crate::openshell_client::LifecycleEffectRequest::new(
                                &command.request_id,
                                text("leaseId"),
                                text("sandboxId"),
                                crate::openshell_client::LifecycleEffectKind::CreateSandbox,
                            )
                            .validate()
                            .unwrap();
                        }
                        RuntimeEffectKind::DeleteSandbox | RuntimeEffectKind::CloseBridge => {
                            crate::openshell_client::LifecycleEffectRequest::new(
                                &command.request_id,
                                text("leaseId"),
                                text("sandboxId"),
                                if *kind == RuntimeEffectKind::DeleteSandbox {
                                    crate::openshell_client::LifecycleEffectKind::DeleteSandbox
                                } else {
                                    crate::openshell_client::LifecycleEffectKind::CloseBridge
                                },
                            )
                            .validate()
                            .unwrap();
                        }
                        RuntimeEffectKind::OpenBridge => {
                            // Sandbox identity comes from the admitted create, never bridge carriage.
                            let sandbox = fixtures
                                .as_array()
                                .unwrap()
                                .iter()
                                .find(|item| item["kind"] == "sandbox.create")
                                .unwrap()["command"]["sandboxId"]
                                .as_str()
                                .unwrap()
                                .to_string();
                            crate::openshell_client::WorkerBootstrapRequest {
                                request_id: command.request_id.clone(),
                                sandbox_id: sandbox,
                                sandbox_integration_binding_ref: text(
                                    "sandboxIntegrationBindingRef",
                                )
                                .to_string(),
                                sandbox_binding_ref: text("sandboxBindingRef").to_string(),
                            }
                            .validate()
                            .unwrap();
                        }
                        RuntimeEffectKind::AcquireImage => {
                            crate::image_acquisition::ImageEffectRequest::reference(
                                &command.request_id,
                                text("imageReference"),
                            )
                            .validate()
                            .unwrap();
                        }
                        RuntimeEffectKind::BuildImage => {
                            crate::image_acquisition::ImageEffectRequest::build(
                                &command.request_id,
                                text("contextDigest"),
                                text("dockerfileDigest"),
                                text("argumentsDigest"),
                            )
                            .validate()
                            .unwrap();
                            let definition = crate::image_acquisition::BuildDefinition {
                                context_ref: text("contextRef").into(),
                                context_digest: text("contextDigest").into(),
                                dockerfile: text("dockerfile").into(),
                                arguments: input["arguments"]
                                    .as_object()
                                    .unwrap()
                                    .iter()
                                    .map(|(key, value)| {
                                        (key.clone(), value.as_str().unwrap().into())
                                    })
                                    .collect(),
                                egress_grants: input["egress"]
                                    .as_array()
                                    .unwrap()
                                    .iter()
                                    .map(|grant| {
                                        format!(
                                            "{}:{}",
                                            grant["host"].as_str().unwrap(),
                                            u16::try_from(grant["port"].as_u64().unwrap()).unwrap()
                                        )
                                    })
                                    .collect(),
                                time_limit: std::time::Duration::from_secs(
                                    input["timeLimitSeconds"].as_u64().unwrap(),
                                ),
                                output_limit_bytes: input["outputLimitBytes"].as_u64().unwrap(),
                                layer_limit: u32::try_from(input["layerLimit"].as_u64().unwrap())
                                    .unwrap(),
                            };
                            crate::image_acquisition::BuildPlan::validate(
                                definition,
                                &std::collections::BTreeSet::from(["docker.io".into()]),
                                std::path::Path::new("/run/openkit/pin/docker.sock"),
                                std::path::Path::new("/var/lib/openkit/pin/build"),
                            )
                            .unwrap();
                        }
                        RuntimeEffectKind::InspectImage => {
                            crate::persistent_volume::validate_digest(text("imageDigest")).unwrap();
                        }
                        RuntimeEffectKind::InspectStorage | RuntimeEffectKind::PurgeStorage => {
                            crate::persistent_volume::validate_opaque_ref(text("storageRef"))
                                .unwrap();
                            assert!(
                                input["attachmentGeneration"]
                                    .as_u64()
                                    .is_some_and(
                                        |value| value > 0 && value <= 9_007_199_254_740_991
                                    )
                            );
                        }
                        RuntimeEffectKind::ExportFile | RuntimeEffectKind::ImportReference => {
                            let (sandbox_id, slot, path, sha256, byte_length, presence, file_kind) =
                                if let Some(raw) = &command.file_data {
                                    let (sha256, byte_length, file_kind) = match &raw.entry {
                                        crate::sandbox_bridge::ImportEntry::File { executable, file } => (
                                            file.digest().to_string(),
                                            file.length(),
                                            crate::sandbox_bridge::FileEffectKind::ImportReference { executable: *executable },
                                        ),
                                        crate::sandbox_bridge::ImportEntry::Directory => (
                                            String::new(),
                                            0,
                                            crate::sandbox_bridge::FileEffectKind::ImportDirectory,
                                        ),
                                    };
                                    (
                                        fixture["command"]["sandboxId"]
                                            .as_str()
                                            .unwrap()
                                            .to_string(),
                                        raw.slot.clone(),
                                        raw.relative_path.clone(),
                                        sha256,
                                        byte_length,
                                        crate::sandbox_bridge::FileEffectPresence::Required,
                                        file_kind,
                                    )
                                } else {
                                    assert_eq!(input["finalStatusAccepted"], true);
                                    assert_eq!(input["terminalBarrierProved"], true);
                                    (
                                        text("sandboxId").into(),
                                        text("slot").into(),
                                        text("relativePath").into(),
                                        String::new(),
                                        input["maxByteLength"].as_u64().unwrap(),
                                        match text("presence") {
                                            "required" => {
                                                crate::sandbox_bridge::FileEffectPresence::Required
                                            }
                                            "optional" => {
                                                crate::sandbox_bridge::FileEffectPresence::Optional
                                            }
                                            _ => panic!("invalid file presence"),
                                        },
                                        crate::sandbox_bridge::FileEffectKind::ExportFile,
                                    )
                                };
                            crate::sandbox_bridge::FileEffectRequest {
                                artifact_submission: false,
                                request_id: command.request_id.clone(),
                                sandbox_id,
                                slot,
                                relative_path: path,
                                sha256,
                                byte_length,
                                presence,
                                kind: file_kind,
                            }
                            .validate()
                            .unwrap();
                        }
                        RuntimeEffectKind::CollectWorkspace => {
                            crate::workspace_collect::validate_collect_command(
                                &serde_json::to_vec(input).unwrap(),
                            )
                            .unwrap();
                        }
                    }
                }
                drop(sender);
                driver.abort();
                server.abort();
            }
        }
    }

    #[tokio::test]
    async fn image_settlement_deferral_redelivers_without_new_effect_or_connection() {
        for (kind, nonempty) in [
            (RuntimeEffectKind::AcquireImage, false),
            (RuntimeEffectKind::BuildImage, false),
            (RuntimeEffectKind::InspectImage, false),
            (RuntimeEffectKind::AcquireImage, true),
        ] {
            let (client_io, server_io) = tokio::io::duplex(4096);
            let (mut sender, connection) = h2::client::handshake(client_io)
                .await
                .expect("client handshake");
            let client_driver = tokio::spawn(connection);
            let requests = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
            let observed = requests.clone();
            let server = tokio::spawn(async move {
                let mut connection = h2::server::handshake(server_io)
                    .await
                    .expect("server handshake");
                let mut count = 0;
                while let Some(request) = connection.accept().await {
                    let (request, mut respond) = request.expect("result request");
                    let path = request.uri().path().to_string();
                    let mut body = request.into_body();
                    let mut bytes = Vec::new();
                    while let Some(chunk) = body.data().await {
                        let chunk = chunk.expect("body");
                        body.flow_control()
                            .release_capacity(chunk.len())
                            .expect("flow control");
                        bytes.extend_from_slice(&chunk);
                    }
                    observed.lock().expect("observations").push((path, bytes));
                    count += 1;
                    let mut stream = respond
                        .send_response(
                            Response::builder()
                                .status(if count == 1 {
                                    StatusCode::SERVICE_UNAVAILABLE
                                } else {
                                    StatusCode::NO_CONTENT
                                })
                                .body(())
                                .expect("response"),
                            !nonempty,
                        )
                        .expect("send response");
                    if nonempty {
                        stream
                            .send_data(Bytes::from_static(b"invalid"), true)
                            .expect("body");
                    }
                }
            });
            let command = PolledEffectCommand {
                kind,
                request_id: "a".repeat(64),
                origin_physical_epoch: None,
                input: serde_json::json!({}),
                trace_context: opentelemetry::Context::new(),
                file_data: None,
                admission_failure: None,
            };
            let started = tokio::time::Instant::now();
            let delivered = submit_effect_result(
                "http://nanocore.test",
                &mut sender,
                &command,
                serde_json::json!({"digest": format!("sha256:{}", "b".repeat(64))}),
            )
            .await;
            client_driver.abort();
            server.abort();
            let observations = requests.lock().expect("observations");
            if !nonempty
                && matches!(
                    kind,
                    RuntimeEffectKind::AcquireImage | RuntimeEffectKind::BuildImage
                )
            {
                assert!(started.elapsed() >= std::time::Duration::from_secs(1));
                assert!(
                    delivered.is_ok(),
                    "image result must be deferred, not rejected: {delivered:?}"
                );
                assert_eq!(observations.len(), 2);
                assert_eq!(
                    observations[0], observations[1],
                    "only identical result delivery may repeat"
                );
            } else {
                assert_eq!(
                    delivered
                        .expect_err("non-image deferral is forbidden")
                        .disposition(),
                    OuterSessionDisposition::Terminal
                );
                assert_eq!(observations.len(), 1);
            }
        }
    }

    /// Serves one in-memory Core whose result path answers with `statuses` in order; a missing
    /// status closes the physical connection after the whole body was read. Records every request
    /// path and body.
    type ObservedRequests = std::sync::Arc<std::sync::Mutex<Vec<(String, Vec<u8>)>>>;

    fn result_core(
        server_io: tokio::io::DuplexStream,
        statuses: Vec<StatusCode>,
    ) -> (tokio::task::JoinHandle<()>, ObservedRequests) {
        let requests = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let observed = requests.clone();
        let server = tokio::spawn(async move {
            let mut connection = h2::server::handshake(server_io)
                .await
                .expect("server handshake");
            let results = std::sync::Arc::new(std::sync::Mutex::new(
                statuses
                    .into_iter()
                    .collect::<std::collections::VecDeque<_>>(),
            ));
            let (close, mut closed) = tokio::sync::mpsc::unbounded_channel::<()>();
            loop {
                let request = tokio::select! {
                    request = connection.accept() => request,
                    _ = closed.recv() => return,
                };
                let Some(request) = request else { return };
                let (request, mut respond) = request.expect("request");
                let observed = observed.clone();
                let results = results.clone();
                let close = close.clone();
                // The connection is polled by `accept`; each body is consumed by its own task.
                tokio::spawn(async move {
                    let path = request.uri().path().to_string();
                    let mut body = request.into_body();
                    let mut bytes = Vec::new();
                    while let Some(chunk) = body.data().await {
                        let chunk = chunk.expect("body");
                        body.flow_control()
                            .release_capacity(chunk.len())
                            .expect("flow control");
                        bytes.extend_from_slice(&chunk);
                    }
                    observed
                        .lock()
                        .expect("observations")
                        .push((path.clone(), bytes));
                    let status = if path.ends_with("/result") {
                        match results.lock().expect("results").pop_front() {
                            Some(status) => status,
                            // An operator restart or decommission closes the physical connection.
                            None => {
                                let _ = close.send(());
                                return;
                            }
                        }
                    } else {
                        StatusCode::NO_CONTENT
                    };
                    respond
                        .send_response(
                            Response::builder()
                                .status(status)
                                .body(())
                                .expect("response"),
                            true,
                        )
                        .expect("send response");
                });
            }
        });
        (server, requests)
    }

    /// One verified export staged through the production `stage_export` boundary.
    fn staged_export(
        bytes: &[u8],
    ) -> (
        PolledEffectCommand,
        crate::sandbox_bridge::RetainedExportResult,
        std::path::PathBuf,
    ) {
        use crate::sandbox_bridge::{FileEffectKind, FileEffectPresence, FileEffectRequest};
        let root = std::env::temp_dir().join(format!(
            "nanohost-b3-export-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let request = FileEffectRequest {
            artifact_submission: true,
            request_id: "e".repeat(64),
            sandbox_id: "sandbox-live".into(),
            slot: "main-worktree".into(),
            relative_path: std::path::PathBuf::from("slot-a/report.md"),
            sha256: String::new(),
            byte_length: 1024,
            kind: FileEffectKind::ExportFile,
            presence: FileEffectPresence::Optional,
        };
        let mut stage = crate::file_transfer::FileStage::create(&root, request.byte_length, 0)
            .expect("private file stage");
        std::io::Write::write_all(&mut stage, bytes).expect("export bytes");
        let retained =
            crate::sandbox_bridge::stage_export(&request, stage, false).expect("verified export");
        let command = PolledEffectCommand {
            kind: RuntimeEffectKind::ExportFile,
            request_id: request.request_id.clone(),
            origin_physical_epoch: None,
            input: serde_json::json!({"maxByteLength": 1024}),
            trace_context: opentelemetry::Context::new(),
            file_data: None,
            admission_failure: None,
        };
        (command, retained, root)
    }

    /// B3: the raw export sender treats a received non-204 as a definite refusal, never retries it,
    /// and the production pending-slot rule drops the refused tuple.
    #[tokio::test]
    async fn raw_export_non_204_is_a_terminal_refusal_and_is_not_retained() {
        let bytes = b"exported report bytes";
        let (command, retained, root) = staged_export(bytes);
        let (client_io, server_io) = tokio::io::duplex(65536);
        let (mut sender, connection) = h2::client::handshake(client_io).await.expect("client");
        let client_driver = tokio::spawn(connection);
        let (server, requests) = result_core(server_io, vec![StatusCode::SERVICE_UNAVAILABLE]);
        let failure = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            submit_file_export_result("http://nanocore.test", &mut sender, &command, &retained),
        )
        .await
        .expect("the raw export sender settled within 10 s")
        .expect_err("a received 503 is a definite refusal");
        assert_eq!(failure.disposition(), OuterSessionDisposition::Terminal);
        assert_eq!(failure.status(), Some(503));
        assert_eq!(failure.reason(), "file export result rejected");
        assert_eq!(
            requests.lock().expect("observations").len(),
            1,
            "a definite refusal is never retried"
        );
        let mut pending = Some((command, crate::ExecutedEffectResult::FileExport(retained)));
        crate::clear_pending_after_failure(&mut pending, &failure);
        assert!(pending.is_none(), "a refused export is not retained");
        client_driver.abort();
        server.abort();
        let _ = std::fs::remove_dir_all(root);
    }

    /// B3: a physical close after the export body is sent keeps the original bytes for the
    /// successor through the production pending-slot rule, and the successor resends them exactly.
    #[tokio::test]
    async fn raw_export_physical_close_retains_original_bytes_for_the_successor() {
        let bytes = b"exported report bytes";
        let (command, retained, root) = staged_export(bytes);
        let (client_io, server_io) = tokio::io::duplex(65536);
        let (mut sender, connection) = h2::client::handshake(client_io).await.expect("client");
        let client_driver = tokio::spawn(connection);
        // No scripted status: the Core reads the whole body and closes the physical connection.
        let (server, requests) = result_core(server_io, Vec::new());
        let failure = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            submit_file_export_result("http://nanocore.test", &mut sender, &command, &retained),
        )
        .await
        .expect("the raw export sender settled within 10 s")
        .expect_err("a closed connection cannot acknowledge the export");
        assert_eq!(failure.disposition(), OuterSessionDisposition::Reconnect);
        assert_eq!(failure.reason(), "file export result delivery uncertain");
        let first = requests.lock().expect("observations").clone();
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].1, bytes, "the whole original body was sent");
        let mut pending = Some((command, crate::ExecutedEffectResult::FileExport(retained)));
        crate::clear_pending_after_failure(&mut pending, &failure);
        let (command, result) =
            pending.expect("an unacknowledged export is kept for the successor");
        let crate::ExecutedEffectResult::FileExport(retained) = result else {
            panic!("the retained slot keeps the export tuple");
        };
        // The successor connection receives the same bytes from the retained file.
        let (client_io, server_io) = tokio::io::duplex(65536);
        let (mut successor, connection) = h2::client::handshake(client_io).await.expect("client");
        let successor_driver = tokio::spawn(connection);
        let (successor_server, successor_requests) =
            result_core(server_io, vec![StatusCode::NO_CONTENT]);
        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            submit_file_export_result("http://nanocore.test", &mut successor, &command, &retained),
        )
        .await
        .expect("the successor resend settled within 10 s")
        .expect("the successor acknowledges the retained export");
        assert_eq!(
            successor_requests.lock().expect("observations")[0].1,
            bytes,
            "the successor resend is byte-identical"
        );
        client_driver.abort();
        server.abort();
        successor_driver.abort();
        successor_server.abort();
        let _ = std::fs::remove_dir_all(root);
    }

    /// The raw entry boundary must reject unsafe carriage before exposing a Sandbox command.
    #[tokio::test]
    async fn physical_skill_import_carriage_admits_only_exact_entries() {
        let empty_digest =
            "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
        let cases = [
            (
                "file",
                "worker-supply",
                Some("true"),
                true,
                "",
                b"\x00\xff\x01".as_slice(),
                true,
            ),
            (
                "file",
                "worker-supply",
                Some("false"),
                true,
                "",
                b"\x00\xff\x01".as_slice(),
                true,
            ),
            (
                "",
                "worker-supply",
                Some("false"),
                true,
                "",
                b"".as_slice(),
                false,
            ),
            (
                "duplicate",
                "worker-supply",
                Some("false"),
                true,
                "",
                b"".as_slice(),
                false,
            ),
            (
                "symlink",
                "worker-supply",
                Some("false"),
                true,
                "",
                b"".as_slice(),
                false,
            ),
            (
                "file",
                "worker-supply",
                Some("duplicate"),
                true,
                "",
                b"".as_slice(),
                false,
            ),
            (
                "file",
                "worker-supply",
                Some("false"),
                false,
                "",
                b"".as_slice(),
                false,
            ),
            (
                "directory",
                "worker-supply",
                None,
                false,
                "reset",
                b"".as_slice(),
                false,
            ),
            (
                "directory",
                "worker-supply",
                None,
                false,
                "",
                b"".as_slice(),
                true,
            ),
            (
                "file",
                "worker-supply",
                Some("true"),
                true,
                "",
                b"".as_slice(),
                true,
            ),
            (
                "file",
                "worker-supply",
                Some("false"),
                true,
                "",
                b"".as_slice(),
                true,
            ),
            (
                "file",
                "package-config",
                Some("false"),
                true,
                "",
                b"".as_slice(),
                true,
            ),
            (
                "directory",
                "context",
                None,
                false,
                "",
                b"".as_slice(),
                false,
            ),
            (
                "file",
                "context",
                Some("true"),
                true,
                "",
                b"".as_slice(),
                false,
            ),
            (
                "file",
                "worker-supply",
                None,
                true,
                "",
                b"".as_slice(),
                false,
            ),
            (
                "file",
                "worker-supply",
                Some("1"),
                true,
                "",
                b"".as_slice(),
                false,
            ),
            (
                "symlink",
                "worker-supply",
                None,
                false,
                "",
                b"".as_slice(),
                false,
            ),
            (
                "directory",
                "worker-supply",
                Some("false"),
                false,
                "",
                b"".as_slice(),
                false,
            ),
            (
                "directory",
                "worker-supply",
                None,
                true,
                "",
                b"".as_slice(),
                false,
            ),
            (
                "directory",
                "worker-supply",
                None,
                false,
                "",
                b"x".as_slice(),
                false,
            ),
            (
                "directory",
                "worker-supply",
                None,
                false,
                "../escape",
                b"".as_slice(),
                false,
            ),
        ];
        let mut mismatches = Vec::new();
        for (index, (kind, slot, executable, file_metadata, path, body, accepted)) in
            cases.into_iter().enumerate()
        {
            let (client_io, server_io) = tokio::io::duplex(65536);
            let (mut sender, connection) = h2::client::handshake(client_io).await.unwrap();
            let driver = tokio::spawn(async move {
                let _ = connection.await;
            });
            let server = tokio::spawn(async move {
                let mut connection = h2::server::handshake(server_io).await.unwrap();
                let (_, mut respond) = connection.accept().await.unwrap().unwrap();
                let mut headers = Response::builder()
                    .status(200)
                    .header("content-type", FILE_CONTENT_TYPE)
                    .header(
                        "content-length",
                        if kind == "file" { body.len() } else { 0 }.to_string(),
                    )
                    .header(REQUEST_ID_HEADER, "a".repeat(64))
                    .header(IMPORT_INCARNATION_HEADER, TEST_IMPORT_INCARNATION)
                    .header(IMPORT_ATTACHMENT_GENERATION_HEADER, "1")
                    .header(SLOT_HEADER, slot)
                    .header(
                        RELATIVE_PATH_HEADER,
                        if path.is_empty() {
                            "session/supply/inputs/skill/empty"
                        } else {
                            path
                        },
                    );
                if kind == "duplicate" {
                    headers = headers
                        .header(ENTRY_KIND_HEADER, "file")
                        .header(ENTRY_KIND_HEADER, "file");
                } else if !kind.is_empty() {
                    headers = headers.header(ENTRY_KIND_HEADER, kind);
                }
                if let Some(executable) = executable {
                    if executable == "duplicate" {
                        headers = headers
                            .header(EXECUTABLE_HEADER, "false")
                            .header(EXECUTABLE_HEADER, "false");
                    } else {
                        headers = headers.header(EXECUTABLE_HEADER, executable);
                    }
                }
                if file_metadata {
                    headers = headers
                        .header(SHA256_HEADER, if body.is_empty() { empty_digest } else {
                            "sha256:47ffa3ea45a70b8a41c2c0825df323c00a8b7a01c1ea06083cc41dddcc001123"
                        })
                        .header(BYTE_LENGTH_HEADER, body.len().to_string());
                }
                let mut response = respond
                    .send_response(headers.body(()).unwrap(), false)
                    .unwrap();
                if path == "reset" {
                    response.send_reset(h2::Reason::INTERNAL_ERROR);
                } else {
                    response
                        .send_data(Bytes::copy_from_slice(body), true)
                        .unwrap();
                }
                let _ = connection.accept().await;
            });
            let result = poll_reference_import(
                "http://core:80",
                &mut sender,
                "/api/nanohost/transport/effects/reference.import",
                std::env::temp_dir().as_path(),
                test_startup_deadline(),
            )
            .await;
            let admitted = result
                .as_ref()
                .ok()
                .and_then(|command| command.as_ref())
                .is_some_and(|command| command.admission_failure.is_none());
            if admitted != accepted {
                mismatches.push(format!(
                    "case {index}: {kind}/{slot}/{executable:?}, accepted={} expected={accepted}",
                    admitted
                ));
            }
            if let (true, Ok(command)) = (accepted, result) {
                let command = command.expect("one admitted command");
                let raw = command.file_data.expect("one admitted entry");
                assert_eq!(raw.slot, slot);
                match raw.entry {
                    crate::sandbox_bridge::ImportEntry::Directory => assert_eq!(kind, "directory"),
                    crate::sandbox_bridge::ImportEntry::File {
                        executable: actual,
                        file,
                    } => {
                        assert_eq!(kind, "file");
                        assert_eq!(Some(actual.to_string().as_str()), executable);
                        let mut observed = Vec::new();
                        std::io::Read::read_to_end(&mut file.reader().unwrap(), &mut observed)
                            .unwrap();
                        assert_eq!(observed, body);
                    }
                }
            }
            driver.abort();
            server.abort();
        }
        assert!(mismatches.is_empty(), "{}", mismatches.join("; "));
    }

    #[test]
    fn wp5_outer_session_is_one_authenticated_outbound_h2_client_runner() {
        assert_eq!(OUTER_MAX_CONCURRENT_STREAMS, 18);
        assert_eq!(CONNECTION_RECEIVE_WINDOW_BYTES, 5 * 1024 * 1024);
        assert_eq!(PER_STREAM_RECEIVE_WINDOW_BYTES, 256 * 1024);
        assert_eq!(WORKER_CONTROL_IN_FLIGHT_BYTES, 1024 * 1024);
        assert_eq!(INFERENCE_IN_FLIGHT_BYTES, 2 * 1024 * 1024);
        assert_eq!(CAPABILITY_IN_FLIGHT_BYTES, 1024 * 1024);
        assert_eq!(NANOHOST_CONTROL_IN_FLIGHT_BYTES, 512 * 1024);
        assert!(
            WORKER_CONTROL_IN_FLIGHT_BYTES
                + INFERENCE_IN_FLIGHT_BYTES
                + CAPABILITY_IN_FLIGHT_BYTES
                + NANOHOST_CONTROL_IN_FLIGHT_BYTES
                < CONNECTION_RECEIVE_WINDOW_BYTES
        );

        // Preserve the production runner's body even if it contains a test-only fixture branch.
        let source = include_str!("nanocore_session.rs")
            .split_once("\n#[cfg(test)]\nmod tests {")
            .expect("NanoCore session production section")
            .0;
        assert!(
            source.contains("h2::client::Builder::new()"),
            "NanoHost must own the outer HTTP/2 client runner"
        );
        assert!(source.contains("initial_connection_window_size(CONNECTION_RECEIVE_WINDOW_BYTES"));
        assert!(source.contains("initial_window_size(PER_STREAM_RECEIVE_WINDOW_BYTES"));
        assert!(source.contains("/api/nanohost/transport/session/admit"));
        assert!(source.contains("authorization"));
        assert!(source.contains("send_request"));
        assert!(source.contains("send_data(Bytes::from_static(b\"{}\"), true)"));
        let admission_request = source
            .split_once("let admission = Request::builder()")
            .expect("ordinary admission request")
            .1
            .split_once("let (response")
            .expect("admission send boundary")
            .0;
        assert!(!admission_request.contains("connectionGeneration"));
        assert!(!admission_request.contains("predecessorGeneration"));
        assert!(source.contains("connection_generation"));
        assert!(source.contains("reconnect"));
        assert!(!source.contains("h2::server::Builder::new()"));
        assert!(!source.contains("priority"));
        assert!(source.contains("requestId"));
        for operation in [
            "sandbox.create",
            "sandbox.delete",
            "bridge.open",
            "bridge.close",
            "image.acquire",
            "image.build",
            "file.export",
            "reference.import",
        ] {
            let command_path = format!("/api/nanohost/transport/effects/{operation}");
            let result_path = format!("{command_path}/result");
            assert!(source.contains(&command_path), "missing {command_path}");
            assert!(source.contains(&result_path), "missing {result_path}");
        }
        assert!(!source.contains("attempt-session.cleanup"));
        assert!(!source.contains("/effects/{operation}"));
        for bridge_rule in [
            "sandboxIntegrationBindingRef",
            "x-openkit-integration-binding",
            "/worker-control/harness/poll",
            "/worker-control/harness/result",
            "bridge.open",
            "accepted",
            "unknown",
        ] {
            assert!(
                source.contains(bridge_rule),
                "missing static Harness bridge rule {bridge_rule}"
            );
        }
        assert!(!source.contains("workerControlToken"));
        assert!(!source.contains("workerInferenceToken"));
        assert!(source.contains("reconnect"));
        assert!(source.contains("retained"));
        for raw_rule in [
            "application/octet-stream",
            "x-openkit-request-id",
            "x-openkit-slot",
            "x-openkit-relative-path",
            "x-openkit-sha256",
            "x-openkit-byte-length",
            "256 * 1024 * 1024",
            "64 * 1024",
            "release_capacity",
        ] {
            assert!(
                source.contains(raw_rule),
                "missing file-data rule {raw_rule}"
            );
        }
        assert!(source.contains("reference.import"));
        assert!(source.contains("file.export"));
        assert!(source.contains("file_data"));
        assert!(source.contains("control_readiness"));

        let admission = source
            .find("/api/nanohost/transport/session/admit")
            .expect("authoritative admission request");
        let readiness_gate = source
            .find("readiness_gate()")
            .expect("caller-owned readiness gate");
        let readiness = source
            .find("/api/nanohost/transport/session/readiness")
            .expect("durable readiness request");
        let dispatch = source
            .find("dispatch(connection_generation, sender)")
            .expect("first effect dispatcher boundary");
        assert!(admission < readiness_gate && readiness_gate < readiness && readiness < dispatch);
        let readiness_exchange = &source[readiness..dispatch];
        assert!(readiness_exchange.contains("send_data(readiness_body, true)"));
        assert!(readiness_exchange.contains("StatusCode::NO_CONTENT"));
        assert!(readiness_exchange.contains("return Err"));
        assert!(readiness_exchange.contains("response.into_body()"));
        let timed_exchange = source
            .split_once("let readiness_exchange = async {")
            .expect("complete readiness exchange future")
            .1
            .split_once("if let Some(deadline) = readiness_deadline")
            .expect("absolute readiness deadline")
            .0;
        assert!(timed_exchange.contains("is_some_and"));
        assert!(timed_exchange.contains("sender.send_request(readiness, false)"));
        assert!(timed_exchange.contains("send_data(readiness_body, true)"));
        assert!(timed_exchange.contains("response.into_body()"));
        assert!(readiness_exchange.contains("tokio::time::timeout_at"));

        let main_source = include_str!("main.rs")
            .split_once("#[cfg(test)]")
            .expect("NanoHost main production section")
            .0;
        let epoch_start = main_source
            .find("EpochCoordinator::start(")
            .expect("fresh Runtime Epoch start");
        let session_start = main_source
            .find("run_outer_session(")
            .expect("authoritative outer session activation");
        assert!(epoch_start < session_start);
    }

    #[test]
    fn initial_harness_poll_reads_core_and_is_credential_free() {
        let headers = http::HeaderMap::new();
        let body = br#"{"schemaVersion":2}"#;
        assert!(is_initial_harness_poll(
            &Method::POST,
            "/worker-control/harness/poll",
            &headers,
            body,
        ));
        assert!(!is_initial_harness_poll(
            &Method::POST,
            "/worker-control/harness/result",
            &headers,
            body,
        ));
        assert!(is_initial_harness_poll(
            &Method::POST,
            "/worker-control/harness/poll",
            &headers,
            br#"{"schemaVersion":2,"note":"ignored"}"#,
        ));
        assert!(is_initial_harness_poll(
            &Method::POST,
            "/worker-control/harness/poll",
            &headers,
            br#"{"schemaVersion":2,"retiredMarker":0}"#,
        ));
        for invalid in [
            br#"{}"#.as_slice(),
            br#"{"schemaVersion":3}"#.as_slice(),
            br#"{"schemaVersion":"2"}"#.as_slice(),
        ] {
            assert!(!is_initial_harness_poll(
                &Method::POST,
                HARNESS_POLL_PATH,
                &headers,
                invalid
            ));
        }
        let mut credential_headers = http::HeaderMap::new();
        credential_headers.insert(
            http::header::AUTHORIZATION,
            http::HeaderValue::from_static("Bearer forbidden"),
        );
        assert!(!is_initial_harness_poll(
            &Method::POST,
            "/worker-control/harness/poll",
            &credential_headers,
            body,
        ));
        credential_headers.remove(http::header::AUTHORIZATION);
        credential_headers.insert(
            "x-openkit-integration-binding",
            http::HeaderValue::from_static("client-forbidden"),
        );
        assert!(!is_initial_harness_poll(
            &Method::POST,
            "/worker-control/harness/poll",
            &credential_headers,
            body,
        ));
    }

    /// The aggregate capability reservation must never widen one collected request beyond 512 KiB.
    #[tokio::test]
    async fn capability_request_body_keeps_512_kib_bound() {
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            let projection = OuterRouteProjection::new();
            let (outer_client_io, outer_server_io) = tokio::io::duplex(1024 * 1024);
            let (seen_tx, mut seen_rx) = tokio::sync::mpsc::unbounded_channel();
            let outer_server = tokio::spawn(async move {
                let mut connection = h2::server::handshake(outer_server_io)
                    .await
                    .expect("outer handshake");
                while let Some(incoming) = connection.accept().await {
                    let (request, mut respond) = incoming.expect("outer request");
                    let seen_tx = seen_tx.clone();
                    tokio::spawn(async move {
                        let mut body = request.into_body();
                        let mut count = 0;
                        while let Some(chunk) = body.data().await {
                            let chunk = chunk.expect("outer body chunk");
                            count += chunk.len();
                            body.flow_control()
                                .release_capacity(chunk.len())
                                .expect("outer consumption");
                        }
                        seen_tx.send(count).expect("outer observation");
                        respond
                            .send_response(
                                Response::builder().status(StatusCode::OK).body(()).unwrap(),
                                true,
                            )
                            .expect("outer response");
                    });
                }
            });
            let (outer_sender, outer_connection) = h2::client::handshake(outer_client_io)
                .await
                .expect("outer client");
            let outer_driver = tokio::spawn(outer_connection);
            projection.bind("http://core.test", outer_sender).await;
            let (nested_client_io, nested_server_io) = tokio::io::duplex(1024 * 1024);
            let (result_tx, mut result_rx) = tokio::sync::mpsc::unbounded_channel();
            let nested_server = tokio::spawn(async move {
                let mut connection = h2::server::handshake(nested_server_io)
                    .await
                    .expect("nested handshake");
                while let Some(incoming) = connection.accept().await {
                    let (request, respond) = incoming.expect("nested request");
                    let projection = projection.clone();
                    let result_tx = result_tx.clone();
                    tokio::spawn(async move {
                        let result = projection
                            .forward(
                                RouteFamily::Capabilities,
                                request,
                                respond,
                                "binding",
                                "sandbox-binding",
                            )
                            .await;
                        result_tx.send(result).expect("forward result");
                    });
                }
            });
            let (mut sender, nested_connection) = h2::client::handshake(nested_client_io)
                .await
                .expect("nested client");
            let nested_driver = tokio::spawn(nested_connection);
            for (length, expected_status) in [
                (512 * 1024, StatusCode::OK),
                (512 * 1024 + 1, StatusCode::PAYLOAD_TOO_LARGE),
            ] {
                let request = Request::builder()
                    .method(Method::POST)
                    .uri("/capabilities/mcp/catalog")
                    .body(())
                    .unwrap();
                let (response, mut output) = sender
                    .send_request(request, false)
                    .expect("capability request");
                super::send_h2_bytes(&mut output, Bytes::from(vec![b'x'; length]), true)
                    .await
                    .expect("capability upload");
                assert_eq!(
                    response.await.expect("capability response").status(),
                    expected_status
                );
                if expected_status == StatusCode::OK {
                    assert_eq!(result_rx.recv().await, Some(Ok(false)));
                    assert_eq!(seen_rx.recv().await, Some(512 * 1024));
                } else {
                    assert_eq!(
                        result_rx.recv().await,
                        Some(Err("sandbox route body exceeded bound"))
                    );
                    assert!(
                        seen_rx.try_recv().is_err(),
                        "oversized request must not reach outer dispatch"
                    );
                }
            }
            nested_driver.abort();
            nested_server.abort();
            outer_driver.abort();
            outer_server.abort();
        })
        .await
        .expect("capability collection bound must settle");
    }

    /// The outer family ceilings belong to the physical session even when independent nested connections forward into it.
    #[tokio::test]
    async fn outer_route_family_limits_apply_across_nested_connections() {
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            let projection = OuterRouteProjection::new();
            let (outer_client_io, outer_server_io) = tokio::io::duplex(256 * 1024);
            let (seen_tx, mut seen_rx) = tokio::sync::mpsc::unbounded_channel();
            let outer_server = tokio::spawn(async move {
                let mut connection = h2::server::handshake(outer_server_io).await.unwrap();
                while let Some(incoming) = connection.accept().await {
                    let (request, mut respond) = incoming.unwrap();
                    let seen_tx = seen_tx.clone();
                    tokio::spawn(async move {
                        if request.uri().path().ends_with("/fresh") {
                            respond.send_response(Response::builder().status(StatusCode::NO_CONTENT).body(()).unwrap(), true).unwrap();
                        } else {
                            seen_tx.send(request.uri().path().to_string()).unwrap();
                            let _ = std::future::poll_fn(|cx| respond.poll_reset(cx)).await;
                        }
                    });
                }
            });
            let (outer_sender, outer_connection) = h2::client::handshake(outer_client_io).await.unwrap();
            let outer_driver = tokio::spawn(outer_connection);
            projection.bind("http://core.test", outer_sender).await;
            let mut clients = Vec::new();
            let mut tasks = Vec::new();
            let (done_tx, mut done_rx) = tokio::sync::mpsc::unbounded_channel();
            for _ in 0..2 {
                let (client_io, server_io) = tokio::io::duplex(256 * 1024);
                let projection = projection.clone();
                let done_tx = done_tx.clone();
                tasks.push(tokio::spawn(async move {
                    let mut connection = h2::server::handshake(server_io).await.unwrap();
                    while let Some(incoming) = connection.accept().await {
                        let (request, respond) = incoming.unwrap();
                        let projection = projection.clone();
                        let done_tx = done_tx.clone();
                        tokio::spawn(async move {
                            let family = crate::sandbox_bridge::route_family(request.uri().path()).unwrap();
                            let result = projection.forward(family, request, respond, "binding", "sandbox-binding").await;
                            done_tx.send(result).unwrap();
                        });
                    }
                }));
                let (client, connection) = h2::client::handshake(client_io).await.unwrap();
                tasks.push(tokio::spawn(async move { let _ = connection.await; }));
                clients.push(client);
            }
            for (prefix, limit) in [("inference", 8), ("capabilities", 4), ("worker-control", 4)] {
                let mut held = Vec::new();
                for index in 0..limit {
                    let path = format!("/{prefix}/held/{index}");
                    let request = Request::builder().method(Method::POST).uri(&path).body(()).unwrap();
                    let (response, output) = clients[index % 2].send_request(request, true).unwrap();
                    held.push((response, output));
                    assert_eq!(seen_rx.recv().await, Some(path));
                }
                let request = Request::builder().method(Method::POST).uri(format!("/{prefix}/overflow")).body(()).unwrap();
                let (overflow, _) = clients[1].send_request(request, true).unwrap();
                // Race the real outer observation with the response so the base's missing admission fails directly rather than timing out.
                tokio::select! {
                    response = overflow => assert_eq!(response.unwrap().status(), StatusCode::TOO_MANY_REQUESTS),
                    arrival = seen_rx.recv() => panic!("outer family overflow reached semantic dispatch: {arrival:?}"),
                }
                assert!(done_rx.recv().await.unwrap().is_err());
                if prefix != "worker-control" {
                    let request = Request::builder().method(Method::POST).uri("/worker-control/fresh").body(()).unwrap();
                    let (fresh, _) = clients[0].send_request(request, true).unwrap();
                    let response = fresh.await.unwrap();
                    assert_eq!(response.status(), StatusCode::NO_CONTENT);
                    let mut body = response.into_body();
                    while let Some(chunk) = body.data().await {
                        assert!(chunk.unwrap().is_empty(), "204 must carry no response bytes");
                    }
                    assert_eq!(done_rx.recv().await, Some(Ok(false)));
                }
                for (_, output) in &mut held { output.send_reset(h2::Reason::CANCEL); }
                for _ in 0..limit { assert!(done_rx.recv().await.unwrap().is_err()); }
                let request = Request::builder().method(Method::POST).uri(format!("/{prefix}/fresh")).body(()).unwrap();
                let (fresh, _) = clients[1].send_request(request, true).unwrap();
                let response = fresh.await.unwrap();
                assert_eq!(response.status(), StatusCode::NO_CONTENT);
                let mut body = response.into_body();
                while let Some(chunk) = body.data().await {
                    assert!(chunk.unwrap().is_empty(), "204 must carry no response bytes");
                }
                assert_eq!(done_rx.recv().await, Some(Ok(false)));
            }
            for task in tasks { task.abort(); }
            outer_driver.abort();
            outer_server.abort();
        }).await.expect("outer family reservation regression must settle");
    }

    /// Private route identity ignores queries and never accepts client binding authority.
    #[tokio::test]
    async fn harness_projection_rejects_client_headers_by_path_before_outer_dispatch() {
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            let projection = OuterRouteProjection::new();
            let (outer_client_io, outer_server_io) = tokio::io::duplex(64 * 1024);
            let (seen_tx, mut seen_rx) = tokio::sync::mpsc::unbounded_channel();
            let outer_server = tokio::spawn(async move {
                let mut connection = h2::server::handshake(outer_server_io).await.unwrap();
                while let Some(incoming) = connection.accept().await {
                    let (mut request, mut respond) = incoming.unwrap();
                    let seen_tx = seen_tx.clone();
                    tokio::spawn(async move {
                        while let Some(chunk) = request.body_mut().data().await {
                            let chunk = chunk.unwrap();
                            request.body_mut().flow_control()
                                .release_capacity(chunk.len()).unwrap();
                        }
                        seen_tx.send((
                            request.uri().path_and_query().unwrap().as_str().to_string(),
                            request.headers().clone(),
                        )).unwrap();
                        let status = if request.uri().path() == HARNESS_RESULT_PATH {
                            StatusCode::CONFLICT
                        } else {
                            StatusCode::NO_CONTENT
                        };
                        respond.send_response(Response::builder()
                            .status(status).body(()).unwrap(), true).unwrap();
                    });
                }
            });
            let (outer_sender, outer_connection) = h2::client::handshake(outer_client_io)
                .await.unwrap();
            let outer_driver = tokio::spawn(outer_connection);
            projection.bind("http://core.test", outer_sender).await;
            let (client_io, server_io) = tokio::io::duplex(64 * 1024);
            let (done_tx, mut done_rx) = tokio::sync::mpsc::unbounded_channel();
            let nested_server = tokio::spawn(async move {
                let mut connection = h2::server::handshake(server_io).await.unwrap();
                while let Some(incoming) = connection.accept().await {
                    let (request, respond) = incoming.unwrap();
                    let projection = projection.clone();
                    let done_tx = done_tx.clone();
                    tokio::spawn(async move {
                        let result = projection.forward(
                            RouteFamily::WorkerControl, request, respond, "trusted-bridge-binding",
                            "trusted-sandbox-binding",
                        ).await;
                        done_tx.send(result).unwrap();
                    });
                }
            });
            let (mut client, connection) = h2::client::handshake(client_io).await.unwrap();
            let nested_driver = tokio::spawn(connection);
            // A result refusal is carried as HTTP on the same route. The next poll
            // still reaches Core and proves live carriage through the same binding.
            let mut failures = Vec::new();
            for (route, expected) in [
                (HARNESS_RESULT_PATH, StatusCode::CONFLICT),
                (HARNESS_POLL_PATH, StatusCode::NO_CONTENT),
            ] {
                for query in ["", "?proof=sec2a"] {
                    let path = format!("{route}{query}");
                    let request = Request::builder().method(Method::POST).uri(&path)
                        .header("content-type", "application/json")
                        .header("x-fixture-metadata", "preserved").body(()).unwrap();
                    let (response, mut body) = client.send_request(request, false).unwrap();
                    body.send_data(Bytes::from_static(br#"{"schemaVersion":2}"#), true).unwrap();
                    let status = response.await.unwrap().status();
                    let result = done_rx.recv().await.unwrap();
                    let forwarded = seen_rx.try_recv().ok();
                    let exact_projection = forwarded.is_some_and(|(forwarded_path, headers)| {
                        forwarded_path == path
                            && headers.get_all("x-openkit-integration-binding").iter().count() == 1
                            && headers.get("x-openkit-integration-binding")
                                .is_some_and(|value| value == "trusted-bridge-binding")
                            && (if route == HARNESS_POLL_PATH {
                                headers.get_all(SANDBOX_BINDING_HEADER).iter().count() == 1
                                    && headers.get(SANDBOX_BINDING_HEADER)
                                        .is_some_and(|value| value == "trusted-sandbox-binding")
                            } else {
                                !headers.contains_key(SANDBOX_BINDING_HEADER)
                            })
                            && headers.get("x-fixture-metadata")
                                .is_some_and(|value| value == "preserved")
                            && !headers.contains_key("x-openkit-harness-binding")
                            && !headers.contains_key(http::header::AUTHORIZATION)
                    });
                    if status != expected || result != Ok(route == HARNESS_POLL_PATH) || !exact_projection {
                        failures.push(format!("{path}: clean projection status={status}, exact={exact_projection}"));
                    }
                }
                for header in ["authorization", "x-openkit-integration-binding",
                    "x-openkit-harness-binding", SANDBOX_BINDING_HEADER] {
                    let request = Request::builder().method(Method::POST)
                        .uri(format!("{route}?proof=sec2a"))
                        .header("content-type", "application/json")
                        .header(header, "client-supplied-binding").body(()).unwrap();
                    let (response, mut body) = client.send_request(request, false).unwrap();
                    body.send_data(Bytes::from_static(br#"{"schemaVersion":2}"#), true).unwrap();
                    let status = response.await.unwrap().status();
                    let result = done_rx.recv().await.unwrap();
                    let contacted = seen_rx.try_recv().is_ok();
                    if status != StatusCode::BAD_REQUEST || result.is_ok() || contacted {
                        failures.push(format!("{route}?proof=sec2a client {header}: status={status}, contacted={contacted}"));
                    }
                }
            }
            nested_driver.abort();
            nested_server.abort();
            outer_driver.abort();
            outer_server.abort();
            assert!(failures.is_empty(), "private Harness projection violations: {failures:#?}");
        }).await.expect("private Harness header refusal must settle");
    }

    #[tokio::test]
    async fn successor_bind_fences_one_inflight_predecessor_route() {
        let projection = OuterRouteProjection::new();
        let (outer_client_io, outer_server_io) = tokio::io::duplex(4096);
        let (outer_seen_tx, outer_seen_rx) = tokio::sync::oneshot::channel::<()>();
        tokio::spawn(async move {
            let mut connection = h2::server::handshake(outer_server_io)
                .await
                .expect("outer server handshake");
            let (_request, _respond) = connection
                .accept()
                .await
                .expect("outer request stream")
                .expect("accepted outer request");
            outer_seen_tx.send(()).expect("signal accepted outer route");
            std::future::pending::<()>().await;
        });
        let (outer_sender, outer_connection) = h2::client::handshake(outer_client_io)
            .await
            .expect("outer client handshake");
        tokio::spawn(outer_connection);
        projection
            .bind("http://predecessor.test", outer_sender.clone())
            .await;

        let (nested_client_io, nested_server_io) = tokio::io::duplex(4096);
        let projection_for_route = projection.clone();
        let nested_server = tokio::spawn(async move {
            let mut connection = h2::server::handshake(nested_server_io)
                .await
                .expect("nested server handshake");
            let (request, respond) = connection
                .accept()
                .await
                .expect("nested request stream")
                .expect("accepted nested request");
            projection_for_route
                .forward(
                    RouteFamily::Capabilities,
                    request,
                    respond,
                    "harness-binding",
                    "sandbox-binding",
                )
                .await
        });
        let (mut nested_sender, nested_connection) = h2::client::handshake(nested_client_io)
            .await
            .expect("nested client handshake");
        tokio::spawn(nested_connection);
        let request = Request::builder()
            .method(Method::POST)
            .uri("/capabilities/mcp/echo")
            .header("content-type", "application/json")
            .body(())
            .expect("nested request");
        let (nested_response, mut nested_body) = nested_sender
            .send_request(request, false)
            .expect("nested request send");
        nested_body
            .send_data(
                Bytes::from_static(br#"{"schemaVersion":2,"nextExpectedSequence":2}"#),
                true,
            )
            .expect("nested body send");
        outer_seen_rx.await.expect("outer route acceptance");

        projection.bind("http://successor.test", outer_sender).await;

        let route_result =
            tokio::time::timeout(std::time::Duration::from_millis(100), nested_server)
                .await
                .expect("predecessor route remained live after successor bind")
                .expect("nested route task");
        assert_eq!(route_result, Err("outer route predecessor fenced"));
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(100), nested_response)
                .await
                .expect("nested predecessor response remained live")
                .is_err()
        );
    }

    #[tokio::test]
    async fn wp5_r8_fetches_and_verifies_exact_image_build_input_before_dispatch() {
        let (client_io, server_io) = tokio::io::duplex(5 * 1024 * 1024);
        let (mut sender, connection) = h2::client::handshake(client_io)
            .await
            .expect("client handshake");
        let client_driver = tokio::spawn(connection);
        let dockerfile = "é".repeat(965_971);
        let dockerfile_bytes = dockerfile.as_bytes().to_vec();
        assert_eq!(dockerfile_bytes.len(), 1_931_942);
        let dockerfile_digest = format!("sha256:{:x}", Sha256::digest(&dockerfile_bytes));
        let request_id = "f".repeat(64);
        let server_request_id = request_id.clone();
        let server_digest = dockerfile_digest.clone();
        let server_bytes = dockerfile_bytes.clone();
        let (verified_sender, mut verified_receiver) = tokio::sync::oneshot::channel::<()>();
        let server = tokio::spawn(async move {
            let mut connection = h2::server::handshake(server_io)
                .await
                .expect("server handshake");
            for expected_path in [
                "/api/nanohost/transport/effects/image.build",
                "/api/nanohost/transport/effects/image.build/input",
            ] {
                let (request, mut respond) = connection
                    .accept()
                    .await
                    .expect("request stream")
                    .expect("accepted request");
                assert_eq!(request.method(), Method::POST);
                assert_eq!(request.uri().path(), expected_path);
                assert_eq!(
                    request.headers().get("content-type").unwrap(),
                    "application/json"
                );
                if expected_path.ends_with("/input") {
                    assert_eq!(
                        request.headers().get(REQUEST_ID_HEADER).unwrap(),
                        server_request_id.as_str()
                    );
                } else {
                    assert!(request.headers().get(REQUEST_ID_HEADER).is_none());
                }
                let mut body = request.into_body();
                let mut request_bytes = BytesMut::new();
                while let Some(chunk) = body.data().await {
                    let chunk = chunk.expect("request body");
                    body.flow_control()
                        .release_capacity(chunk.len())
                        .expect("request flow control");
                    request_bytes.extend_from_slice(&chunk);
                }
                assert_eq!(request_bytes.as_ref(), b"{}");
                if expected_path.ends_with("/input") {
                    let response = Response::builder()
                        .status(StatusCode::OK)
                        .header("content-type", FILE_CONTENT_TYPE)
                        .header("content-length", server_bytes.len().to_string())
                        .header(REQUEST_ID_HEADER, server_request_id.as_str())
                        .header(SHA256_HEADER, server_digest.as_str())
                        .header(BYTE_LENGTH_HEADER, server_bytes.len().to_string())
                        .header("date", "Mon, 10 Aug 2026 00:00:00 GMT")
                        .header("cache-control", "no-store")
                        .body(())
                        .expect("raw input response");
                    let mut response_body = respond
                        .send_response(response, false)
                        .expect("raw input response send");
                    let response_bytes = server_bytes.clone();
                    let mut send_response = tokio::spawn(async move {
                        let chunk_count = response_bytes
                            .chunks(FILE_DATA_APPLICATION_CHUNK_BYTES)
                            .count();
                        for (index, chunk) in response_bytes
                            .chunks(FILE_DATA_APPLICATION_CHUNK_BYTES)
                            .enumerate()
                        {
                            send_h2_bytes(
                                &mut response_body,
                                Bytes::copy_from_slice(chunk),
                                index + 1 == chunk_count,
                            )
                            .await
                            .expect("bounded raw input body");
                        }
                    });
                    tokio::select! {
                        result = &mut send_response => result.expect("raw response task"),
                        request = connection.accept() => {
                            let _ = request;
                            panic!("unexpected request while raw image input response was active");
                        }
                    }
                    tokio::select! {
                        verified = &mut verified_receiver => {
                            verified.expect("client verified complete raw response");
                        }
                        request = connection.accept() => {
                            let _ = request;
                            panic!("unexpected request before raw image input verification");
                        }
                    }
                } else {
                    let metadata = serde_json::json!({
                        "arguments": { "NODE_VERSION": "24.16.0" },
                        "argumentsDigest": format!("sha256:{}", "1".repeat(64)),
                        "contextDigest": "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
                        "contextRef": "build-context://empty/v1",
                        "dockerfileByteLength": server_bytes.len(),
                        "dockerfileDigest": server_digest.as_str(),
                        "egress": [{ "host": "registry.npmjs.org", "port": 443 }],
                        "layerLimit": 128,
                        "outputLimitBytes": 21_474_836_480_u64,
                        "requestId": server_request_id.as_str(),
                        "timeLimitSeconds": 1800,
                    });
                    let response = Response::builder()
                        .status(StatusCode::OK)
                        .header("content-type", "application/json")
                        .body(())
                        .expect("metadata response");
                    let mut response_body = respond
                        .send_response(response, false)
                        .expect("metadata response send");
                    send_h2_bytes(
                        &mut response_body,
                        Bytes::from(serde_json::to_vec(&metadata).expect("metadata JSON")),
                        true,
                    )
                    .await
                    .expect("metadata body");
                }
            }
        });

        let mut cursor = 5;
        let command = poll_effect_command(
            "http://sandbox-integration:80",
            &mut sender,
            &mut cursor,
            false,
            std::env::temp_dir().as_path(),
        )
        .await
        .expect("verified image.build command")
        .expect("pending image.build command");
        assert_eq!(command.kind, RuntimeEffectKind::BuildImage);
        assert_eq!(command.request_id, request_id);
        assert!(
            command
                .input
                .get("dockerfile")
                .and_then(serde_json::Value::as_str)
                == Some(dockerfile.as_str()),
            "verified image.build input bytes were not attached to the command"
        );
        assert_eq!(
            command
                .input
                .get("dockerfileDigest")
                .and_then(serde_json::Value::as_str),
            Some(dockerfile_digest.as_str())
        );
        assert!(command.input.get("dockerfileByteLength").is_none());
        verified_sender
            .send(())
            .expect("signal complete client verification");
        server.await.expect("server task");
        drop(sender);
        client_driver
            .await
            .expect("client driver task")
            .expect("client driver completion");
    }

    #[tokio::test]
    async fn wp5_r8_rejects_missing_duplicate_or_invalid_image_build_input_headers() {
        for case in ["missing", "duplicate", "invalid", "truncated"] {
            let (client_io, server_io) = tokio::io::duplex(4096);
            let (mut sender, connection) = h2::client::handshake(client_io)
                .await
                .expect("client handshake");
            let client_driver = tokio::spawn(connection);
            let dockerfile = b"FROM scratch\n";
            let dockerfile_digest = format!("sha256:{:x}", Sha256::digest(dockerfile));
            let request_id = "e".repeat(64);
            let server_request_id = request_id.clone();
            let server_digest = dockerfile_digest.clone();
            let server = tokio::spawn(async move {
                let mut connection = h2::server::handshake(server_io)
                    .await
                    .expect("server handshake");
                let (request, mut respond) = connection
                    .accept()
                    .await
                    .expect("request stream")
                    .expect("accepted request");
                assert_eq!(
                    request.uri().path(),
                    "/api/nanohost/transport/effects/image.build/input"
                );
                let mut body = request.into_body();
                let mut request_bytes = BytesMut::new();
                while let Some(chunk) = body.data().await {
                    let chunk = chunk.expect("request body");
                    body.flow_control()
                        .release_capacity(chunk.len())
                        .expect("request flow control");
                    request_bytes.extend_from_slice(&chunk);
                }
                assert_eq!(request_bytes.as_ref(), b"{}");

                let mut response = Response::builder()
                    .status(StatusCode::OK)
                    .header(
                        "content-type",
                        if case == "invalid" {
                            "text/plain"
                        } else {
                            FILE_CONTENT_TYPE
                        },
                    )
                    .header("content-length", dockerfile.len().to_string())
                    .header(REQUEST_ID_HEADER, server_request_id.as_str())
                    .header(BYTE_LENGTH_HEADER, dockerfile.len().to_string());
                if case != "missing" {
                    response = response.header(SHA256_HEADER, server_digest.as_str());
                }
                if case == "duplicate" {
                    response = response.header(REQUEST_ID_HEADER, server_request_id.as_str());
                }
                respond
                    .send_response(response.body(()).expect("invalid raw input response"), true)
                    .expect("invalid raw input response send");
            });

            assert!(
                fetch_image_build_input(
                    "http://sandbox-integration:80",
                    &mut sender,
                    &request_id,
                    &dockerfile_digest,
                    dockerfile.len() as u64,
                )
                .await
                .is_err(),
                "{case} image build input was accepted"
            );
            server.await.expect("server task");
            client_driver.abort();
        }
    }

    /// Refuses settlement when a poll has no proved identity or rejects session authority.
    #[tokio::test]
    async fn uncorrelated_reference_import_and_auth_rejections_remain_terminal() {
        for case in ["missing", "invalid", "duplicate", "unauthorized", "stale"] {
            let (client_io, server_io) = tokio::io::duplex(4096);
            let (mut sender, connection) = h2::client::handshake(client_io).await.unwrap();
            let driver = tokio::spawn(connection);
            let server = tokio::spawn(async move {
                let mut connection = h2::server::handshake(server_io).await.unwrap();
                let (_, mut respond) = connection.accept().await.unwrap().unwrap();
                let mut response = Response::builder().status(match case {
                    "unauthorized" => 401,
                    "stale" => 409,
                    _ => 200,
                });
                if case != "missing" {
                    response = response.header(
                        REQUEST_ID_HEADER,
                        if case == "invalid" {
                            "invalid".into()
                        } else {
                            "a".repeat(64)
                        },
                    );
                }
                if case == "duplicate" {
                    response = response.header(REQUEST_ID_HEADER, "a".repeat(64));
                }
                respond
                    .send_response(response.body(()).unwrap(), true)
                    .unwrap();
                // Drive the response until the client rejects and drops its sender.
                while connection.accept().await.is_some() {}
            });
            let failure = match poll_reference_import(
                "http://core:80",
                &mut sender,
                EFFECT_PATHS
                    .iter()
                    .find(|(_, _, kind)| *kind == RuntimeEffectKind::ImportReference)
                    .unwrap()
                    .0,
                std::env::temp_dir().as_path(),
                test_startup_deadline(),
            )
            .await
            {
                Err(failure) => failure,
                Ok(_) => panic!("{case} must retain its session failure"),
            };
            assert_eq!(
                failure.disposition(),
                OuterSessionDisposition::Terminal,
                "{case}"
            );
            assert_eq!(
                failure.status(),
                Some(match case {
                    "unauthorized" => 401,
                    "stale" => 409,
                    _ => 200,
                })
            );
            drop(sender);
            driver.abort();
            server.await.unwrap();
        }
    }

    /// Rejects one correlated malformed import without ending its physical session.
    #[tokio::test]
    async fn malformed_reference_import_settles_failure_then_continues_polling() {
        for case in ["missing-header", "digest-mismatch"] {
            let expected_reason = if case == "missing-header" {
                "file-data header missing"
            } else {
                "reference.import body digest or length mismatch"
            };
            let (client_io, server_io) = tokio::io::duplex(4096);
            let (mut sender, connection) = h2::client::handshake(client_io).await.unwrap();
            let driver = tokio::spawn(connection);
            let request_id = "a".repeat(64);
            let expected_request_id = request_id.clone();
            let (release_server, hold_server) = tokio::sync::oneshot::channel::<()>();
            let import_index = EFFECT_PATHS
                .iter()
                .position(|(_, _, kind)| *kind == RuntimeEffectKind::ImportReference)
                .unwrap();
            let next_path = EFFECT_PATHS[import_index + 1].0;
            let server = tokio::spawn(async move {
                let mut connection = h2::server::handshake(server_io).await.unwrap();
                for (index, path) in [
                    EFFECT_PATHS[import_index].0,
                    EFFECT_PATHS[import_index].1,
                    next_path,
                ]
                .into_iter()
                .enumerate()
                {
                    let (request, mut respond) = connection.accept().await.unwrap().unwrap();
                    assert_eq!(request.uri().path(), path);
                    let mut body = request.into_body();
                    let mut bytes = BytesMut::new();
                    while let Some(chunk) = body.data().await {
                        let chunk = chunk.unwrap();
                        body.flow_control().release_capacity(chunk.len()).unwrap();
                        bytes.extend_from_slice(&chunk);
                    }
                    if index == 1 {
                        assert_eq!(
                            serde_json::from_slice::<serde_json::Value>(&bytes).unwrap(),
                            serde_json::json!({
                                "requestId": expected_request_id,
                                "failureCode": "effect_failed"
                            })
                        );
                    } else {
                        assert_eq!(bytes.as_ref(), b"{}");
                    }
                    let response = if index == 0 {
                        // Correlation is canonical; only the entry metadata or content is invalid.
                        let response = Response::builder()
                            .status(200)
                            .header("content-type", FILE_CONTENT_TYPE)
                            .header("content-length", "0")
                            .header(REQUEST_ID_HEADER, expected_request_id.as_str())
                            .header(IMPORT_INCARNATION_HEADER, TEST_IMPORT_INCARNATION)
                            .header(IMPORT_ATTACHMENT_GENERATION_HEADER, "1")
                            .header(SLOT_HEADER, "worker-supply")
                            .header(RELATIVE_PATH_HEADER, "session/supply/empty");
                        if case == "missing-header" {
                            response
                        } else {
                            response
                                .header(ENTRY_KIND_HEADER, "file")
                                .header(EXECUTABLE_HEADER, "false")
                                .header(BYTE_LENGTH_HEADER, "0")
                                .header(SHA256_HEADER, format!("sha256:{}", "0".repeat(64)))
                        }
                    } else {
                        Response::builder().status(204)
                    };
                    respond
                        .send_response(response.body(()).unwrap(), true)
                        .unwrap();
                }
                tokio::select! {
                    _ = hold_server => {}
                    request = connection.accept() => panic!("unexpected request: {}", request.is_some()),
                }
            });
            let mut cursor = import_index;
            let mut command = poll_effect_command(
                "http://core:80",
                &mut sender,
                &mut cursor,
                false,
                std::env::temp_dir().as_path(),
            )
            .await
            .unwrap_or_else(|failure| {
                panic!("correlated malformed import must remain effect-local: {failure}")
            })
            .expect("correlated rejected effect");
            assert_eq!(command.request_id, request_id);
            assert_eq!(command.admission_failure, Some(expected_reason));
            assert!(
                command.file_data.is_none(),
                "invalid input must not reach the Sandbox helper"
            );
            let root = std::env::temp_dir()
                .join(format!("malformed-import-{}-{case}", std::process::id()));
            let (mut coordinator, _) =
                crate::epoch_coordinator::EpochCoordinator::collection_fixture(&root);
            assert_eq!(
                crate::execute_effect_command(&mut coordinator, &mut command).err(),
                Some(expected_reason)
            );
            drop(coordinator);
            std::fs::remove_dir_all(&root).unwrap();
            submit_effect_result(
                "http://core:80",
                &mut sender,
                &command,
                serde_json::json!({"failureCode": "effect_failed"}),
            )
            .await
            .unwrap();
            assert!(
                poll_effect_command(
                    "http://core:80",
                    &mut sender,
                    &mut cursor,
                    false,
                    std::env::temp_dir().as_path()
                )
                .await
                .unwrap()
                .is_none()
            );
            let _ = release_server.send(());
            server.await.unwrap();
            driver.abort();
        }
    }

    #[tokio::test]
    async fn wp5_r7_submits_one_exact_typed_failure_then_continues_polling() {
        let (client_io, server_io) = tokio::io::duplex(4096);
        let (mut sender, connection) = h2::client::handshake(client_io)
            .await
            .expect("client handshake");
        let client_driver = tokio::spawn(connection);
        let request_id = "a".repeat(64);
        let expected_request_id = request_id.clone();
        let (release_server, hold_server) = tokio::sync::oneshot::channel::<()>();
        let server = tokio::spawn(async move {
            let mut connection = h2::server::handshake(server_io)
                .await
                .expect("server handshake");
            for (index, expected_path) in [
                "/api/nanohost/transport/effects/image.acquire/result",
                "/api/nanohost/transport/effects/image.acquire",
            ]
            .into_iter()
            .enumerate()
            {
                let (request, mut respond) = connection
                    .accept()
                    .await
                    .expect("request stream")
                    .expect("accepted request");
                assert_eq!(request.uri().path(), expected_path);
                let mut body = request.into_body();
                let mut bytes = BytesMut::new();
                while let Some(chunk) = body.data().await {
                    let chunk = chunk.expect("request body");
                    body.flow_control()
                        .release_capacity(chunk.len())
                        .expect("request flow control");
                    bytes.extend_from_slice(&chunk);
                }
                if index == 0 {
                    let value: serde_json::Value =
                        serde_json::from_slice(&bytes).expect("typed failure JSON");
                    let object = value.as_object().expect("typed failure object");
                    assert_eq!(object.len(), 2);
                    assert_eq!(
                        object.get("requestId").and_then(serde_json::Value::as_str),
                        Some(expected_request_id.as_str())
                    );
                    assert_eq!(
                        object
                            .get("failureCode")
                            .and_then(serde_json::Value::as_str),
                        Some("effect_failed")
                    );
                } else {
                    assert_eq!(bytes.as_ref(), b"{}");
                }
                respond
                    .send_response(
                        Response::builder()
                            .status(StatusCode::NO_CONTENT)
                            .body(())
                            .expect("empty response"),
                        true,
                    )
                    .expect("response send");
            }
            tokio::select! {
                _ = hold_server => {}
                request = connection.accept() => {
                    let _ = request;
                    panic!("unexpected third request");
                }
            }
        });
        let command = PolledEffectCommand {
            kind: RuntimeEffectKind::AcquireImage,
            request_id,
            origin_physical_epoch: None,
            input: serde_json::json!({ "imageReference": "openkit/worker:test" }),
            trace_context: opentelemetry::Context::new(),
            file_data: None,
            admission_failure: None,
        };

        submit_effect_result(
            "http://sandbox-integration:80",
            &mut sender,
            &command,
            serde_json::json!({ "failureCode": "effect_failed" }),
        )
        .await
        .expect("empty 204 typed-failure acknowledgement");
        let mut cursor = 4;
        assert!(
            poll_effect_command(
                "http://sandbox-integration:80",
                &mut sender,
                &mut cursor,
                false,
                std::env::temp_dir().as_path()
            )
            .await
            .expect("next poll after definite failure")
            .is_none()
        );
        let _ = release_server.send(());
        server.await.expect("server task");
        client_driver.abort();

        let source = include_str!("nanocore_session.rs")
            .split_once("#[cfg(test)]")
            .expect("NanoCore session production section")
            .0;
        assert!(source.contains("pub enum OuterSessionDisposition"));
        assert!(source.contains("pub enum OuterSessionStage"));
        assert!(source.contains("impl std::fmt::Display for OuterSessionFailure"));
        for disposition in ["Reconnect", "Terminal"] {
            assert!(
                source.contains(disposition),
                "missing {disposition} disposition"
            );
        }
        for stage in [
            "Connect",
            "Admission",
            "Readiness",
            "Poll",
            "Execute",
            "Result",
        ] {
            assert!(source.contains(stage), "missing {stage} stage");
        }
        for operation in [
            "sandbox.create",
            "sandbox.delete",
            "bridge.open",
            "bridge.close",
            "image.acquire",
            "image.build",
            "file.export",
            "reference.import",
        ] {
            assert!(source.contains(operation), "missing {operation} operation");
        }
        assert!(source.contains("100..=599"));
        assert!(source.contains(
            "nanohost outer session failure: disposition={} stage={} operation={} status={}"
        ));
        let display = source
            .split_once("impl std::fmt::Display for OuterSessionFailure")
            .expect("closed outer-session display")
            .1
            .split_once("pub async fn run_outer_session")
            .expect("end of failure display")
            .0;
        for forbidden in [
            "generation",
            "request_id",
            "lease",
            "sandbox",
            "image_reference",
            "endpoint",
            "header",
            "body",
            "credential",
        ] {
            assert!(!display.contains(forbidden), "display leaks {forbidden}");
        }
    }

    #[derive(Clone, Copy)]
    enum TestEffectResponse {
        NoContent,
        Rejected(StatusCode),
        PhysicalClose,
        OversizedBody,
    }

    #[derive(Clone, Copy)]
    enum TestReadinessResponse {
        Status(StatusCode),
        PhysicalClose,
        /// The hard bound already elapsed, so the client must not send readiness.
        NotRequested,
    }

    const TEST_RECEIPT_STORE_ID: &str =
        "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const TEST_PHYSICAL_EPOCH: &str = "hepoch_019af584-1111-7abc-8123-456789abcdef";

    fn scripted_outer_server(
        generation: u64,
        readiness_response: TestReadinessResponse,
        readiness_delay: Option<std::time::Duration>,
        effects: Vec<(&'static str, TestEffectResponse)>,
    ) -> (tokio::io::DuplexStream, tokio::task::JoinHandle<()>) {
        let (client_io, server_io) = tokio::io::duplex(4096);
        let server = tokio::spawn(async move {
            let mut connection = h2::server::handshake(server_io)
                .await
                .expect("server handshake");
            for expected_path in [
                "/api/nanohost/transport/session/admit",
                "/api/nanohost/transport/session/readiness",
            ] {
                if expected_path == "/api/nanohost/transport/session/readiness"
                    && matches!(readiness_response, TestReadinessResponse::NotRequested)
                {
                    let accepted = connection
                        .accept()
                        .await
                        .transpose()
                        .expect("readiness connection");
                    assert!(
                        accepted.is_none(),
                        "readiness request arrived after the deadline"
                    );
                    return;
                }
                let (request, mut respond) = connection
                    .accept()
                    .await
                    .expect("request stream")
                    .expect("accepted request");
                assert_eq!(request.uri().path(), expected_path);
                let mut body = request.into_body();
                let mut request_bytes = BytesMut::new();
                while let Some(chunk) = body.data().await {
                    let chunk = chunk.expect("request body");
                    body.flow_control()
                        .release_capacity(chunk.len())
                        .expect("request flow control");
                    request_bytes.extend_from_slice(&chunk);
                }
                if expected_path == "/api/nanohost/transport/session/admit" {
                    assert_eq!(request_bytes.as_ref(), b"{}");
                } else {
                    let body: serde_json::Value =
                        serde_json::from_slice(&request_bytes).expect("readiness JSON");
                    let sequence = body["hostSequence"].as_u64().expect("Host sequence");
                    assert!(sequence > 0);
                    assert_eq!(
                        body,
                        serde_json::json!({
                            "physicalEpoch": TEST_PHYSICAL_EPOCH,
                            "receiptStoreId": TEST_RECEIPT_STORE_ID,
                            "freshEmpty": true,
                            "predecessorFenced": true,
                            "ready": true,
                            "deleteRepeat": true,
                            "hostSequence": sequence,
                            "liveSandboxes": [],
                            "liveMounts": [],
                        })
                    );
                }

                match expected_path {
                    "/api/nanohost/transport/session/admit" => {
                        let response = serde_json::json!({
                            "connectionGeneration": generation,
                            "deploymentId": "deployment-a",
                            "identityId": "nanohost-a",
                            "mayCarryWork": true,
                            "role": "authoritative",
                        });
                        let mut response_body = respond
                            .send_response(
                                Response::builder()
                                    .status(StatusCode::OK)
                                    .header(
                                        NANOHOST_TRANSPORT_REVISION_HEADER,
                                        NANOHOST_TRANSPORT_REVISION.trim(),
                                    )
                                    .body(())
                                    .expect("admission response"),
                                false,
                            )
                            .expect("admission response send");
                        response_body
                            .send_data(
                                Bytes::from(serde_json::to_vec(&response).expect("admission JSON")),
                                true,
                            )
                            .expect("admission response body");
                    }
                    "/api/nanohost/transport/session/readiness" => {
                        let TestReadinessResponse::Status(readiness_status) = readiness_response
                        else {
                            return;
                        };
                        if let Some(delay) = readiness_delay {
                            tokio::time::sleep(delay).await;
                        }
                        let response = respond.send_response(
                            Response::builder()
                                .status(readiness_status)
                                .body(())
                                .expect("readiness response"),
                            true,
                        );
                        if readiness_delay.is_some() && response.is_err() {
                            return;
                        }
                        response.expect("readiness response send");
                    }
                    _ => unreachable!("closed request list"),
                }
            }

            for (expected_path, response) in effects {
                let (request, mut respond) = connection
                    .accept()
                    .await
                    .expect("effect request stream")
                    .expect("accepted effect request");
                assert_eq!(request.uri().path(), expected_path);
                let mut body = request.into_body();
                while let Some(chunk) = body.data().await {
                    let chunk = chunk.expect("effect request body");
                    body.flow_control()
                        .release_capacity(chunk.len())
                        .expect("effect request flow control");
                }
                match response {
                    TestEffectResponse::NoContent => {
                        respond
                            .send_response(
                                Response::builder()
                                    .status(StatusCode::NO_CONTENT)
                                    .body(())
                                    .expect("empty effect response"),
                                true,
                            )
                            .expect("empty effect response send");
                    }
                    TestEffectResponse::Rejected(status) => {
                        let mut response = respond
                            .send_response(
                                Response::builder().status(status).body(()).unwrap(),
                                false,
                            )
                            .unwrap();
                        response
                            .send_data(
                                Bytes::from_static(
                                    b"{\"code\":\"nanohost_transport_effect_rejected\"}",
                                ),
                                true,
                            )
                            .unwrap();
                    }
                    TestEffectResponse::PhysicalClose => return,
                    TestEffectResponse::OversizedBody => {
                        let mut body = respond
                            .send_response(
                                Response::builder().status(StatusCode::OK).body(()).unwrap(),
                                false,
                            )
                            .unwrap();
                        body.send_data(
                            Bytes::from(vec![
                                b'x';
                                crate::sandbox_bridge::NANOHOST_CONTROL_IN_FLIGHT_BYTES
                                    + 1
                            ]),
                            true,
                        )
                        .unwrap();
                    }
                }
            }
            assert!(
                connection
                    .accept()
                    .await
                    .transpose()
                    .expect("post-script connection")
                    .is_none()
            );
        });
        (client_io, server)
    }

    #[tokio::test(start_paused = true)]
    async fn effect_poll_retry_survives_transient_503_on_json_and_raw_routes() {
        let (context, presentation) = test_outer_credentials();
        for kind in [
            RuntimeEffectKind::InspectStorage,
            RuntimeEffectKind::ImportReference,
        ] {
            let cursor = EFFECT_PATHS
                .iter()
                .position(|(_, _, item)| *item == kind)
                .unwrap();
            let path = EFFECT_PATHS[cursor].0;
            let next_path = EFFECT_PATHS[(cursor + 1) % EFFECT_PATHS.len()].0;
            let (io, server) = scripted_outer_server(
                8,
                TestReadinessResponse::Status(StatusCode::NO_CONTENT),
                None,
                vec![
                    (
                        path,
                        TestEffectResponse::Rejected(StatusCode::SERVICE_UNAVAILABLE),
                    ),
                    (path, TestEffectResponse::NoContent),
                    (next_path, TestEffectResponse::NoContent),
                ],
            );
            let generation = run_outer_session(
                io,
                "http://nanocore.test",
                &context,
                &presentation,
                Some(7),
                (
                    TEST_PHYSICAL_EPOCH,
                    TEST_RECEIPT_STORE_ID,
                    test_startup_deadline(),
                    None,
                    || Ok(None),
                ),
                |_, mut sender| async move {
                    let mut cursor = cursor;
                    for _ in 0..2 {
                        assert!(
                            poll_effect_command(
                                "http://nanocore.test",
                                &mut sender,
                                &mut cursor,
                                false,
                                std::env::temp_dir().as_path(),
                            )
                            .await?
                            .is_none()
                        );
                    }
                    Ok(())
                },
            )
            .await
            .expect("503 must leave the same authoritative session able to poll");
            assert_eq!(generation, 8);
            server
                .await
                .expect("the same HTTP/2 session served both poll paths");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn effect_poll_retry_ends_session_on_exhaustion_or_terminal_refusal() {
        let (context, presentation) = test_outer_credentials();
        let cursor = EFFECT_PATHS
            .iter()
            .position(|(_, _, item)| *item == RuntimeEffectKind::InspectStorage)
            .unwrap();
        let path = EFFECT_PATHS[cursor].0;
        for (status, responses) in [
            (StatusCode::SERVICE_UNAVAILABLE, 3),
            (StatusCode::CONFLICT, 1),
        ] {
            let (io, server) = scripted_outer_server(
                8,
                TestReadinessResponse::Status(StatusCode::NO_CONTENT),
                None,
                vec![(path, TestEffectResponse::Rejected(status)); responses],
            );
            let failure = run_outer_session(
                io,
                "http://nanocore.test",
                &context,
                &presentation,
                Some(7),
                (
                    TEST_PHYSICAL_EPOCH,
                    TEST_RECEIPT_STORE_ID,
                    test_startup_deadline(),
                    None,
                    || Ok(None),
                ),
                |_, mut sender| async move {
                    let mut cursor = cursor;
                    poll_effect_command(
                        "http://nanocore.test",
                        &mut sender,
                        &mut cursor,
                        false,
                        std::env::temp_dir().as_path(),
                    )
                    .await
                    .map(|_| ())
                },
            )
            .await
            .expect_err("the outer session must stop");
            assert_eq!(failure.disposition(), OuterSessionDisposition::Terminal);
            assert_eq!(failure.stage, OuterSessionStage::Poll);
            assert_eq!(failure.operation, OuterSessionOperation::InspectStorage);
            assert_eq!(failure.status(), Some(status.as_u16()));
            assert_eq!(failure.reconnect_after(), Some(8));
            server.await.expect("only the allowed number of polls");
        }
    }

    #[tokio::test]
    async fn terminal_poll_body_failure_preserves_received_http_status() {
        let (io, server) = scripted_outer_server(
            1,
            TestReadinessResponse::Status(StatusCode::NO_CONTENT),
            None,
            vec![(
                "/api/nanohost/transport/effects/sandbox.create",
                TestEffectResponse::OversizedBody,
            )],
        );
        let (context, presentation) = test_outer_credentials();
        let failure = run_outer_session(
            io,
            "http://nanocore:80",
            &context,
            &presentation,
            None,
            (
                TEST_PHYSICAL_EPOCH,
                TEST_RECEIPT_STORE_ID,
                test_startup_deadline(),
                None,
                || Ok(None),
            ),
            |_, mut sender| async move {
                let mut cursor = 0;
                poll_effect_command(
                    "http://nanocore:80",
                    &mut sender,
                    &mut cursor,
                    false,
                    std::env::temp_dir().as_path(),
                )
                .await
                .map(|_| ())
            },
        )
        .await
        .expect_err("response over the control bound must remain terminal");
        assert_eq!(failure.disposition(), OuterSessionDisposition::Terminal);
        assert_eq!(failure.reason(), "effect response exceeded bound");
        assert_eq!(
            failure.to_string(),
            "nanohost outer session failure: disposition=terminal stage=poll operation=sandbox.create status=200"
        );
        server.await.expect("scripted server");
    }

    /// Returns the accepted startup budget for tests that start their own connection.
    pub(super) fn test_startup_deadline() -> tokio::time::Instant {
        tokio::time::Instant::now() + std::time::Duration::from_secs(120)
    }

    /// Supplies inert credentials or a replaceable secret for the real admission fixture.
    pub(super) fn test_outer_credentials()
    -> (CredentialSelectionContext, CredentialPresentationOutcome) {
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

    /// Admission revision refusal must end before readiness or an effect callback.
    #[tokio::test]
    async fn transport_revision_mismatch_is_typed_before_readiness_or_effects() {
        let revision = NANOHOST_TRANSPORT_REVISION.trim();
        for case in [
            "typed-conflict",
            "old-core",
            "wrong-echo",
            "ordinary-conflict",
            "match",
        ] {
            let (client_io, server_io) = tokio::io::duplex(4096);
            let server = tokio::spawn(async move {
                let mut connection = h2::server::handshake(server_io).await.unwrap();
                let (request, mut respond) = connection.accept().await.unwrap().unwrap();
                assert_eq!(
                    request.uri().path(),
                    "/api/nanohost/transport/session/admit"
                );
                if case == "match" {
                    assert_eq!(
                        request
                            .headers()
                            .get("x-openkit-nanohost-transport-revision")
                            .and_then(|value| value.to_str().ok()),
                        Some(revision)
                    );
                }
                let mut body = request.into_body();
                let mut bytes = Vec::new();
                while let Some(chunk) = body.data().await {
                    let chunk = chunk.unwrap();
                    body.flow_control().release_capacity(chunk.len()).unwrap();
                    bytes.extend_from_slice(&chunk);
                }
                assert_eq!(bytes, b"{}");
                let conflict = matches!(case, "typed-conflict" | "ordinary-conflict");
                let mut response = Response::builder().status(if conflict { 409 } else { 200 });
                if case == "match" || case == "wrong-echo" {
                    response = response.header(
                        "x-openkit-nanohost-transport-revision",
                        if case == "match" {
                            revision
                        } else {
                            "unsupported"
                        },
                    );
                }
                let mut response_body = respond
                    .send_response(response.body(()).unwrap(), false)
                    .unwrap();
                let payload = if conflict {
                    serde_json::json!({"code": if case == "typed-conflict" {"nanohost_protocol_mismatch"} else {"nanohost_transport_admission_rejected"}})
                } else {
                    serde_json::json!({"connectionGeneration":1,"deploymentId":"deployment-a","identityId":"nanohost-a","mayCarryWork":true,"role":"authoritative"})
                };
                response_body
                    .send_data(Bytes::from(payload.to_string()), true)
                    .unwrap();
                if case == "match" {
                    let (request, mut respond) = connection.accept().await.unwrap().unwrap();
                    assert_eq!(
                        request.uri().path(),
                        "/api/nanohost/transport/session/readiness"
                    );
                    let mut body = request.into_body();
                    while let Some(chunk) = body.data().await {
                        let chunk = chunk.unwrap();
                        body.flow_control().release_capacity(chunk.len()).unwrap();
                    }
                    respond
                        .send_response(Response::builder().status(204).body(()).unwrap(), true)
                        .unwrap();
                }
                // A rejected admission cannot send readiness or any effect request.
                assert!(connection.accept().await.is_none());
            });
            let (context, presentation) = test_outer_credentials();
            let gate_ran = std::cell::Cell::new(false);
            let dispatch_ran = std::cell::Cell::new(false);
            let result = run_outer_session(
                client_io,
                "http://core:80",
                &context,
                &presentation,
                None,
                (
                    TEST_PHYSICAL_EPOCH,
                    TEST_RECEIPT_STORE_ID,
                    test_startup_deadline(),
                    None,
                    || {
                        gate_ran.set(true);
                        Ok(None)
                    },
                ),
                |_, _| async {
                    dispatch_ran.set(true);
                    Ok(())
                },
            )
            .await;
            if case == "match" {
                assert_eq!(result.unwrap(), 1);
                assert!(gate_ran.get());
                assert!(dispatch_ran.get());
            } else {
                let failure = result.expect_err("incompatible admission must fail closed");
                // The accepted one-shot admission amendment requires a fresh connection for a rejected physical admission.
                assert_eq!(
                    failure.disposition(),
                    if case == "ordinary-conflict" {
                        OuterSessionDisposition::Reconnect
                    } else {
                        OuterSessionDisposition::Terminal
                    }
                );
                assert_eq!(
                    failure.reason(),
                    if case == "ordinary-conflict" {
                        "outer-session admission rejected"
                    } else {
                        "nanohost_protocol_mismatch"
                    },
                    "{case}"
                );
                assert!(!gate_ran.get());
                assert!(!dispatch_ran.get());
            }
            server.await.unwrap();
        }
    }

    /// A rejected or unknown one-shot admission requires a new physical connection, without stopping the Epoch.
    #[tokio::test]
    async fn one_shot_admission_failure_reconnects_on_fresh_physical_io() {
        for case in ["rejected", "unknown"] {
            let (context, presentation) = test_outer_credentials();
            for attempt in 0..2 {
                // Each iteration creates a separate physical H2 transport; no failed connection is reused.
                let (client_io, server_io) = tokio::io::duplex(4096);
                let server = tokio::spawn(async move {
                    let mut connection = h2::server::handshake(server_io).await.unwrap();
                    let (request, mut respond) = connection.accept().await.unwrap().unwrap();
                    assert_eq!(
                        request.uri().path(),
                        "/api/nanohost/transport/session/admit"
                    );
                    let mut body = request.into_body();
                    let mut bytes = Vec::new();
                    while let Some(chunk) = body.data().await {
                        let chunk = chunk.unwrap();
                        body.flow_control().release_capacity(chunk.len()).unwrap();
                        bytes.extend_from_slice(&chunk);
                    }
                    assert_eq!(bytes, b"{}");
                    if attempt == 0 && case == "unknown" {
                        // The complete request reached Core; physical response loss proves no outcome.
                        return;
                    }
                    let response = if attempt == 0 {
                        Response::builder().status(409).body(()).unwrap()
                    } else {
                        Response::builder()
                            .status(200)
                            .header(
                                "x-openkit-nanohost-transport-revision",
                                NANOHOST_TRANSPORT_REVISION.trim(),
                            )
                            .body(())
                            .unwrap()
                    };
                    let payload = if attempt == 0 {
                        serde_json::json!({"code":"nanohost_transport_admission_rejected"})
                    } else {
                        serde_json::json!({"connectionGeneration":2,"deploymentId":"deployment-a","identityId":"nanohost-a","mayCarryWork":true,"role":"authoritative"})
                    };
                    respond
                        .send_response(response, false)
                        .unwrap()
                        .send_data(Bytes::from(payload.to_string()), true)
                        .unwrap();
                    if attempt == 1 {
                        let (request, mut respond) = connection.accept().await.unwrap().unwrap();
                        assert_eq!(
                            request.uri().path(),
                            "/api/nanohost/transport/session/readiness"
                        );
                        let mut body = request.into_body();
                        while let Some(chunk) = body.data().await {
                            let chunk = chunk.unwrap();
                            body.flow_control().release_capacity(chunk.len()).unwrap();
                        }
                        respond
                            .send_response(Response::builder().status(204).body(()).unwrap(), true)
                            .unwrap();
                    }
                    assert!(connection.accept().await.is_none());
                });
                let gate_ran = std::cell::Cell::new(false);
                let dispatch_ran = std::cell::Cell::new(false);
                let result = run_outer_session(
                    client_io,
                    "http://core:80",
                    &context,
                    &presentation,
                    None,
                    (
                        TEST_PHYSICAL_EPOCH,
                        TEST_RECEIPT_STORE_ID,
                        test_startup_deadline(),
                        None,
                        || {
                            gate_ran.set(true);
                            Ok(None)
                        },
                    ),
                    |_, _| async {
                        dispatch_ran.set(true);
                        Ok(())
                    },
                )
                .await;
                if attempt == 0 {
                    let failure = result.expect_err("one-shot failure must not admit work");
                    assert_eq!(
                        failure.disposition(),
                        OuterSessionDisposition::Reconnect,
                        "{case}"
                    );
                    assert_eq!(
                        failure.status(),
                        if case == "rejected" { Some(409) } else { None }
                    );
                    assert!(!gate_ran.get());
                    assert!(!dispatch_ran.get());
                } else {
                    assert_eq!(result.unwrap(), 2);
                    assert!(gate_ran.get());
                    assert!(dispatch_ran.get());
                }
                server.await.unwrap();
            }
        }
    }

    #[tokio::test]
    async fn malformed_physical_epoch_is_refused_before_admission_or_effects() {
        for physical_epoch in [
            "",
            "1",
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        ] {
            let (client_io, _server_io) = tokio::io::duplex(4096);
            let (context, presentation) = test_outer_credentials();
            let readiness_gate_called = Arc::new(AtomicBool::new(false));
            let readiness_gate_observation = Arc::clone(&readiness_gate_called);
            let dispatch_called = Arc::new(AtomicBool::new(false));
            let dispatch_observation = Arc::clone(&dispatch_called);

            let failure = run_outer_session(
                client_io,
                "http://nanocore.test",
                &context,
                &presentation,
                None,
                (
                    physical_epoch,
                    TEST_RECEIPT_STORE_ID,
                    test_startup_deadline(),
                    None,
                    move || {
                        readiness_gate_observation.store(true, Ordering::Relaxed);
                        Ok(None)
                    },
                ),
                move |_, _| async move {
                    dispatch_observation.store(true, Ordering::Relaxed);
                    Ok(())
                },
            )
            .await
            .expect_err("malformed physical Epoch witness must fail closed");

            assert_eq!(failure.stage, OuterSessionStage::Readiness);
            assert_eq!(failure.reason(), "physical epoch witness invalid");
            assert!(!readiness_gate_called.load(Ordering::Relaxed));
            assert!(!dispatch_called.load(Ordering::Relaxed));
        }
    }

    #[tokio::test]
    async fn lost_readiness_ack_reasserts_the_same_physical_epoch_before_dispatch() {
        let (context, presentation) = test_outer_credentials();
        let dispatch_called = Arc::new(AtomicBool::new(false));
        let first_dispatch = Arc::clone(&dispatch_called);
        let (client_io, server) =
            scripted_outer_server(1, TestReadinessResponse::PhysicalClose, None, vec![]);
        let failure = run_outer_session(
            client_io,
            "http://nanocore.test",
            &context,
            &presentation,
            None,
            (
                TEST_PHYSICAL_EPOCH,
                TEST_RECEIPT_STORE_ID,
                test_startup_deadline(),
                None,
                || Ok(None),
            ),
            move |_, _| async move {
                first_dispatch.store(true, Ordering::Relaxed);
                Ok(())
            },
        )
        .await
        .expect_err("lost readiness acknowledgement must reconnect");
        server.await.expect("first readiness server");
        assert_eq!(failure.disposition(), OuterSessionDisposition::Reconnect);
        assert_eq!(failure.stage, OuterSessionStage::Readiness);
        assert!(!dispatch_called.load(Ordering::Relaxed));

        let successor_dispatch = Arc::clone(&dispatch_called);
        let (client_io, server) = scripted_outer_server(
            2,
            TestReadinessResponse::Status(StatusCode::NO_CONTENT),
            None,
            vec![],
        );
        let failure = run_outer_session(
            client_io,
            "http://nanocore.test",
            &context,
            &presentation,
            Some(1),
            (
                TEST_PHYSICAL_EPOCH,
                TEST_RECEIPT_STORE_ID,
                test_startup_deadline(),
                None,
                || Ok(None),
            ),
            move |_, _| async move {
                successor_dispatch.store(true, Ordering::Relaxed);
                Err(OuterSessionFailure::terminal(
                    OuterSessionStage::Poll,
                    OuterSessionOperation::None,
                    None,
                    "test session complete",
                ))
            },
        )
        .await
        .expect_err("test dispatch ends the successor session");
        server.await.expect("successor readiness server");
        assert_eq!(failure.reason(), "test session complete");
        assert!(dispatch_called.load(Ordering::Relaxed));
    }

    #[derive(Clone, Copy)]
    enum MarkerDeadline {
        /// Gate returns `now + budget` after admission.
        Within(std::time::Duration),
        /// Gate returns an instant that paused time has already passed.
        AlreadyElapsed(tokio::time::Instant),
    }

    /// Drives one readiness acknowledgement and checks whether dispatch consumed the marker.
    ///
    /// Paused-time cases call this only after `tokio::time::pause`. Real elapsed time must not
    /// decide the hard bound: the client compares `tokio::time::Instant`.
    async fn exercise_rebuild_marker(
        readiness: TestReadinessResponse,
        readiness_delay: Option<std::time::Duration>,
        deadline: MarkerDeadline,
        consumed: bool,
    ) {
        static NEXT_MARKER: AtomicU64 = AtomicU64::new(0);
        let root = std::env::temp_dir().join(format!(
            "openkit-readiness-marker-{}-{}",
            std::process::id(),
            NEXT_MARKER.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir(&root).expect("readiness marker root");
        let marker = root.join("fence-started");
        std::fs::write(&marker, b"first").expect("first-fence marker");
        let dispatch_marker = marker.clone();
        let gate_called = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let gate_observation = Arc::clone(&gate_called);
        let (client_io, server) = scripted_outer_server(1, readiness, readiness_delay, vec![]);
        let (context, presentation) = test_outer_credentials();

        let failure = run_outer_session(
            client_io,
            "http://nanocore.test",
            &context,
            &presentation,
            None,
            (
                TEST_PHYSICAL_EPOCH,
                TEST_RECEIPT_STORE_ID,
                test_startup_deadline(),
                None,
                move || {
                    gate_observation.store(true, Ordering::Relaxed);
                    let deadline = match deadline {
                        MarkerDeadline::Within(budget) => tokio::time::Instant::now() + budget,
                        MarkerDeadline::AlreadyElapsed(expired) => expired,
                    };
                    Ok(Some(deadline))
                },
            ),
            move |_, _| async move {
                std::fs::remove_file(dispatch_marker).expect("consume first-fence marker");
                Err(OuterSessionFailure::terminal(
                    OuterSessionStage::Readiness,
                    OuterSessionOperation::None,
                    None,
                    "test readiness settled",
                ))
            },
        )
        .await
        .expect_err("scripted readiness boundary must terminate");
        server.await.expect("readiness server task");

        assert!(gate_called.load(Ordering::Relaxed));
        assert_eq!(marker.exists(), !consumed);
        if !consumed {
            assert_eq!(failure.stage, OuterSessionStage::Readiness);
            if readiness_delay.is_some() || matches!(deadline, MarkerDeadline::AlreadyElapsed(_)) {
                assert_eq!(failure.reason(), "epoch rebuild hard bound exceeded");
            } else {
                assert_eq!(
                    failure.status,
                    Some(StatusCode::SERVICE_UNAVAILABLE.as_u16())
                );
            }
        }
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn consumes_rebuild_marker_only_after_exact_readiness_acknowledgement() {
        for (readiness_status, readiness_timeout, consumed) in [
            (
                StatusCode::SERVICE_UNAVAILABLE,
                std::time::Duration::from_secs(1),
                false,
            ),
            (
                StatusCode::NO_CONTENT,
                std::time::Duration::from_secs(1),
                true,
            ),
        ] {
            exercise_rebuild_marker(
                TestReadinessResponse::Status(readiness_status),
                None,
                MarkerDeadline::Within(readiness_timeout),
                consumed,
            )
            .await;
        }

        // Freeze Tokio time so a loaded runner cannot spend the hard bound between the gate and
        // the pre-send check, and so the two orders below do not depend on which side is scheduled.
        tokio::time::pause();
        let expired = tokio::time::Instant::now();
        tokio::time::advance(std::time::Duration::from_millis(1)).await;
        exercise_rebuild_marker(
            TestReadinessResponse::NotRequested,
            None,
            MarkerDeadline::AlreadyElapsed(expired),
            false,
        )
        .await;
        exercise_rebuild_marker(
            TestReadinessResponse::Status(StatusCode::NO_CONTENT),
            Some(std::time::Duration::from_millis(20)),
            MarkerDeadline::Within(std::time::Duration::from_millis(1)),
            false,
        )
        .await;
        tokio::time::resume();
    }

    async fn first_poll_physical_close_after_readiness(
        reconnect_after: Option<u64>,
    ) -> OuterSessionFailure {
        let generation = reconnect_after.map_or(1, |predecessor| predecessor + 1);
        let (client_io, server) = scripted_outer_server(
            generation,
            TestReadinessResponse::Status(StatusCode::NO_CONTENT),
            None,
            vec![(
                "/api/nanohost/transport/effects/sandbox.create",
                TestEffectResponse::PhysicalClose,
            )],
        );
        let (context, presentation) = test_outer_credentials();
        let failure = run_outer_session(
            client_io,
            "http://nanocore.test",
            &context,
            &presentation,
            reconnect_after,
            (
                TEST_PHYSICAL_EPOCH,
                TEST_RECEIPT_STORE_ID,
                test_startup_deadline(),
                None,
                || Ok(None),
            ),
            |_, mut sender| async move {
                let mut cursor = effect_cursor_start(false);
                poll_effect_command(
                    "http://nanocore.test",
                    &mut sender,
                    &mut cursor,
                    false,
                    std::env::temp_dir().as_path(),
                )
                .await
                .map(|_| ())
            },
        )
        .await
        .expect_err("physical close during first poll response must fail the outer session");
        server.await.expect("server task");
        failure
    }

    #[tokio::test]
    async fn create_first_poll_physical_close_reconnects_on_initial_and_successor_sessions() {
        let initial = first_poll_physical_close_after_readiness(None).await;
        assert_eq!(
            initial.disposition(),
            OuterSessionDisposition::Reconnect,
            "an initial-session first-poll physical close remains eligible for ordinary reconnect"
        );

        for predecessor in 7..15 {
            let successor = first_poll_physical_close_after_readiness(Some(predecessor)).await;
            assert_eq!(
                successor.disposition(),
                OuterSessionDisposition::Reconnect,
                "the successor can inspect the original Create receipt after a lost poll"
            );
        }
    }

    #[tokio::test]
    async fn nhc_imp_5c_retained_result_and_post_first_poll_close_remain_reconnectable() {
        let (context, presentation) = test_outer_credentials();
        let command = PolledEffectCommand {
            kind: RuntimeEffectKind::CreateSandbox,
            request_id: "a".repeat(64),
            origin_physical_epoch: None,
            input: serde_json::json!({}),
            trace_context: opentelemetry::Context::new(),
            file_data: None,
            admission_failure: None,
        };
        let (client_io, server) = scripted_outer_server(
            8,
            TestReadinessResponse::Status(StatusCode::NO_CONTENT),
            None,
            vec![
                (
                    "/api/nanohost/transport/effects/sandbox.create/result",
                    TestEffectResponse::NoContent,
                ),
                (
                    "/api/nanohost/transport/effects/sandbox.create",
                    TestEffectResponse::PhysicalClose,
                ),
            ],
        );
        let post_retained_result_poll_loss = run_outer_session(
            client_io,
            "http://nanocore.test",
            &context,
            &presentation,
            Some(7),
            (
                TEST_PHYSICAL_EPOCH,
                TEST_RECEIPT_STORE_ID,
                test_startup_deadline(),
                None,
                || Ok(None),
            ),
            |_, mut sender| async move {
                let mut cursor = effect_cursor_start(true);
                submit_effect_result(
                    "http://nanocore.test",
                    &mut sender,
                    &command,
                    serde_json::json!({ "sandboxId": "sandbox-a" }),
                )
                .await?;
                poll_effect_command(
                    "http://nanocore.test",
                    &mut sender,
                    &mut cursor,
                    false,
                    std::env::temp_dir().as_path(),
                )
                .await
                .map(|_| ())
            },
        )
        .await
        .expect_err("post-retained-result poll response loss must fail the physical session");
        server.await.expect("retained-result server task");
        assert_eq!(
            post_retained_result_poll_loss.disposition(),
            OuterSessionDisposition::Reconnect,
            "a delivered eligible retained result must prevent the following poll from activating the result-absence terminal window"
        );

        let (client_io, server) = scripted_outer_server(
            8,
            TestReadinessResponse::Status(StatusCode::NO_CONTENT),
            None,
            vec![
                (
                    "/api/nanohost/transport/effects/sandbox.create",
                    TestEffectResponse::NoContent,
                ),
                (
                    "/api/nanohost/transport/effects/sandbox.delete",
                    TestEffectResponse::PhysicalClose,
                ),
            ],
        );
        let later_poll_loss = run_outer_session(
            client_io,
            "http://nanocore.test",
            &context,
            &presentation,
            Some(7),
            (
                TEST_PHYSICAL_EPOCH,
                TEST_RECEIPT_STORE_ID,
                test_startup_deadline(),
                None,
                || Ok(None),
            ),
            |_, mut sender| async move {
                let mut cursor = effect_cursor_start(false);
                assert!(
                    poll_effect_command(
                        "http://nanocore.test",
                        &mut sender,
                        &mut cursor,
                        false,
                        std::env::temp_dir().as_path()
                    )
                    .await?
                    .is_none()
                );
                poll_effect_command(
                    "http://nanocore.test",
                    &mut sender,
                    &mut cursor,
                    false,
                    std::env::temp_dir().as_path(),
                )
                .await
                .map(|_| ())
            },
        )
        .await
        .expect_err("later poll response loss must fail the physical session");
        server.await.expect("later-poll server task");
        assert_eq!(
            later_poll_loss.disposition(),
            OuterSessionDisposition::Reconnect,
            "a complete first poll closes the successor-only terminal response window"
        );
    }

    #[tokio::test]
    async fn nhc_imp_5c_successor_post_cycle_poll_close_remains_reconnectable() {
        let (context, presentation) = test_outer_credentials();
        let command = PolledEffectCommand {
            kind: RuntimeEffectKind::CreateSandbox,
            request_id: "a".repeat(64),
            origin_physical_epoch: None,
            input: serde_json::json!({}),
            trace_context: opentelemetry::Context::new(),
            file_data: None,
            admission_failure: None,
        };
        let mut dispositions = Vec::new();
        for has_retained_result in [false, true] {
            let mut effects = Vec::new();
            if has_retained_result {
                effects.push((
                    "/api/nanohost/transport/effects/sandbox.create/result",
                    TestEffectResponse::NoContent,
                ));
            }
            effects.extend(
                EFFECT_PATHS
                    .iter()
                    .map(|(path, _, _)| (*path, TestEffectResponse::NoContent)),
            );
            effects.push((
                "/api/nanohost/transport/effects/sandbox.create",
                TestEffectResponse::PhysicalClose,
            ));
            let (client_io, server) = scripted_outer_server(
                8,
                TestReadinessResponse::Status(StatusCode::NO_CONTENT),
                None,
                effects,
            );
            let command = &command;
            let failure = run_outer_session(
                client_io,
                "http://nanocore.test",
                &context,
                &presentation,
                Some(7),
                (
                    TEST_PHYSICAL_EPOCH,
                    TEST_RECEIPT_STORE_ID,
                    test_startup_deadline(),
                    None,
                    || Ok(None),
                ),
                |_, mut sender| async move {
                    let mut cursor = effect_cursor_start(has_retained_result);
                    if has_retained_result {
                        submit_effect_result(
                            "http://nanocore.test",
                            &mut sender,
                            command,
                            serde_json::json!({ "sandboxId": "sandbox-a" }),
                        )
                        .await?;
                    }
                    for _ in 0..EFFECT_PATHS.len() {
                        assert!(
                            poll_effect_command(
                                "http://nanocore.test",
                                &mut sender,
                                &mut cursor,
                                false,
                                std::env::temp_dir().as_path()
                            )
                            .await?
                            .is_none()
                        );
                    }
                    poll_effect_command(
                        "http://nanocore.test",
                        &mut sender,
                        &mut cursor,
                        false,
                        std::env::temp_dir().as_path(),
                    )
                    .await
                    .map(|_| ())
                },
            )
            .await
            .expect_err("post-cycle physical close must fail the physical session");
            server.await.expect("post-cycle server task");
            assert_eq!(failure.stage, OuterSessionStage::Poll);
            assert_eq!(failure.operation, OuterSessionOperation::CreateSandbox);
            assert_eq!(failure.status, None);
            dispositions.push((has_retained_result, failure.disposition()));
        }
        assert_eq!(
            dispositions,
            vec![
                (false, OuterSessionDisposition::Reconnect),
                (true, OuterSessionDisposition::Reconnect),
            ],
            "a completed polling cycle must not reopen the successor first-poll terminal window, with or without a delivered retained result"
        );
    }

    #[tokio::test]
    async fn nhc_fnd_059_live_bridge_poll_close_remains_reconnectable() {
        let (client_io, server) = scripted_outer_server(
            1,
            TestReadinessResponse::Status(StatusCode::NO_CONTENT),
            None,
            vec![(
                "/api/nanohost/transport/effects/bridge.open",
                TestEffectResponse::PhysicalClose,
            )],
        );
        let (context, presentation) = test_outer_credentials();
        let failure = run_outer_session(
            client_io,
            "http://nanocore.test",
            &context,
            &presentation,
            None,
            (
                TEST_PHYSICAL_EPOCH,
                TEST_RECEIPT_STORE_ID,
                test_startup_deadline(),
                None,
                || Ok(None),
            ),
            |_, mut sender| async move {
                let mut cursor = 2;
                poll_effect_command(
                    "http://nanocore.test",
                    &mut sender,
                    &mut cursor,
                    true,
                    std::env::temp_dir().as_path(),
                )
                .await
                .map(|_| ())
            },
        )
        .await
        .expect_err("live bridge poll response loss must fail only the physical session");
        server.await.expect("live bridge server task");
        assert_eq!(failure.disposition(), OuterSessionDisposition::Reconnect);
        assert_ne!(failure.reason(), "bridge.open command delivery unknown");
    }

    #[test]
    fn nhc_imp_5c_cursor_start_has_exact_retained_result_polarity() {
        assert_eq!(effect_cursor_start(false), 0);
        assert_eq!(effect_cursor_start(true), EFFECT_OPERATION_COUNT);
        assert!(
            include_str!("main.rs").contains("effect_cursor_start(pending_result.is_some())"),
            "the outer loop must derive the effect cursor start directly from retained-result presence"
        );
    }

    #[tokio::test]
    async fn nhc_imp_5c_effect_poll_cursor_completes_and_wraps_one_fair_cycle() {
        let (client_io, server_io) = tokio::io::duplex(4096);
        let (mut sender, connection) = h2::client::handshake(client_io)
            .await
            .expect("client handshake");
        let client_driver = tokio::spawn(connection);
        let (release_server, mut hold_server) = tokio::sync::oneshot::channel::<()>();
        let server = tokio::spawn(async move {
            let mut connection = h2::server::handshake(server_io)
                .await
                .expect("server handshake");
            let mut observed = Vec::new();
            for _ in 0..EFFECT_PATHS.len() {
                let (request, mut respond) = connection
                    .accept()
                    .await
                    .expect("poll request stream")
                    .expect("accepted poll request");
                observed.push(request.uri().path().to_string());
                let mut body = request.into_body();
                while let Some(chunk) = body.data().await {
                    let chunk = chunk.expect("poll request body");
                    body.flow_control()
                        .release_capacity(chunk.len())
                        .expect("poll request flow control");
                }
                respond
                    .send_response(
                        Response::builder()
                            .status(StatusCode::NO_CONTENT)
                            .body(())
                            .expect("empty poll response"),
                        true,
                    )
                    .expect("empty poll response send");
            }
            tokio::select! {
                _ = &mut hold_server => {}
                request = connection.accept() => {
                    assert!(request.transpose().expect("post-cycle connection").is_none());
                }
            }
            observed
        });
        let mut cursor = usize::MAX - 3;
        for _ in 0..EFFECT_PATHS.len() {
            assert!(
                poll_effect_command(
                    "http://nanocore.test",
                    &mut sender,
                    &mut cursor,
                    false,
                    std::env::temp_dir().as_path()
                )
                .await
                .expect("bounded fair poll")
                .is_none()
            );
        }
        let _ = release_server.send(());
        let observed = server.await.expect("fair-cycle server task");
        assert_eq!(
            observed,
            vec![
                "/api/nanohost/transport/effects/sandbox.create",
                "/api/nanohost/transport/effects/sandbox.delete",
                "/api/nanohost/transport/effects/bridge.open",
                "/api/nanohost/transport/effects/bridge.close",
                "/api/nanohost/transport/effects/image.acquire",
                "/api/nanohost/transport/effects/image.build",
                "/api/nanohost/transport/effects/file.export",
                "/api/nanohost/transport/effects/reference.import",
                "/api/nanohost/transport/effects/image.inspect",
                "/api/nanohost/transport/effects/storage.inspect",
                "/api/nanohost/transport/effects/storage.purge",
                "/api/nanohost/transport/effects/workspace.collect",
            ],
            "the cursor boundary must wrap through one complete fair operation cycle instead of saturating on reference.import"
        );
        drop(sender);
        client_driver.abort();
    }

    fn collect_request_id() -> String {
        "ab".repeat(32)
    }

    fn collect_command_body(extra: bool) -> Vec<u8> {
        let mut value = serde_json::json!({
            "requestId": collect_request_id(),
            "storageRef": "storage-one",
            "scopeDigest": format!("sha256:{}", "b".repeat(64)),
            "attachmentGeneration": 1,
            "sandboxId": "sandbox-one",
            "mode": "capture",
            "workSlot": "slotA",
            "collectionId": "collect.1",
            "acceptedBase": {
                "tree": "0123456789abcdef0123456789abcdef01234567",
                "manifest": "89abcdef0123456789abcdef0123456789abcdef"
            },
            "previousHead": {
                "tree": "0123456789abcdef0123456789abcdef01234567",
                "manifest": "89abcdef0123456789abcdef0123456789abcdef"
            },
            "checkValues": {
                "runtimeEnv": ["VALUE"],
                "loopbackDigests": ["0123456789abcdef".repeat(4), "fedcba9876543210".repeat(4)]
            }
        });
        if extra {
            value["note"] = serde_json::json!("ignored");
        }
        serde_json::to_vec(&value).unwrap()
    }

    fn json_delivery(body: &str) -> crate::workspace_collect::WorkspaceCollectDelivery {
        crate::workspace_collect::WorkspaceCollectDelivery::Json {
            request_id: collect_request_id(),
            body: body.as_bytes().to_vec(),
        }
    }

    fn candidate_delivery(body: Vec<u8>) -> crate::workspace_collect::WorkspaceCollectDelivery {
        let pair = |tree: &str, manifest: &str| crate::workspace_collect::SnapshotPair {
            tree: tree.to_string(),
            manifest: manifest.to_string(),
        };
        crate::workspace_collect::WorkspaceCollectDelivery::Candidate(
            crate::workspace_collect::WorkspaceCandidate {
                request_id: collect_request_id(),
                head: pair(
                    "0123456789abcdef0123456789abcdef01234567",
                    "89abcdef0123456789abcdef0123456789abcdef",
                ),
                previous_head: pair(
                    "1111111111111111111111111111111111111111",
                    "2222222222222222222222222222222222222222",
                ),
                accepted_base: pair(
                    "3333333333333333333333333333333333333333",
                    "4444444444444444444444444444444444444444",
                ),
                unstable: false,
                body: crate::workspace_collect::CandidateBody::fixture(body),
            },
        )
    }

    struct CollectExchange {
        poll_body: Vec<u8>,
        poll_status: StatusCode,
        result: CollectResultScript,
        stream_window: u32,
        frame: u32,
    }

    #[derive(Clone, Copy)]
    enum CollectResultScript {
        None,
        NoContent,
        NonemptyNoContent,
        EarlyReject,
        Status(StatusCode),
        CloseBeforeBody,
        CloseAfterOneChunk,
        CloseAfterBody,
        Reset,
    }

    struct CollectObserved {
        paths: Vec<String>,
        chunks: Vec<usize>,
        result_body: Vec<u8>,
        result_headers: Vec<(String, String)>,
    }

    async fn drive_collect(
        exchange: CollectExchange,
        submit: Option<crate::workspace_collect::WorkspaceCollectDelivery>,
    ) -> (
        Result<Option<PolledEffectCommand>, OuterSessionFailure>,
        Option<Result<(), OuterSessionFailure>>,
        CollectObserved,
    ) {
        drive_collect_dispatch(exchange, submit, None).await
    }

    async fn drive_collect_dispatch(
        exchange: CollectExchange,
        mut submit: Option<crate::workspace_collect::WorkspaceCollectDelivery>,
        coordinator: Option<&mut crate::epoch_coordinator::EpochCoordinator>,
    ) -> (
        Result<Option<PolledEffectCommand>, OuterSessionFailure>,
        Option<Result<(), OuterSessionFailure>>,
        CollectObserved,
    ) {
        let (client_io, server_io) = tokio::io::duplex(1024 * 1024);
        let poll_body = exchange.poll_body.clone();
        let poll_status = exchange.poll_status;
        let result_script = exchange.result;
        let server = tokio::spawn(async move {
            let mut connection = h2::server::Builder::new()
                .initial_window_size(exchange.stream_window)
                .initial_connection_window_size(2 * 1024 * 1024)
                .max_frame_size(exchange.frame)
                .handshake(server_io)
                .await
                .expect("collect server handshake");
            let mut observed = CollectObserved {
                paths: Vec::new(),
                chunks: Vec::new(),
                result_body: Vec::new(),
                result_headers: Vec::new(),
            };
            let (request, mut respond) = connection
                .accept()
                .await
                .expect("poll stream")
                .expect("poll");
            observed.paths.push(request.uri().path().to_string());
            let mut body = request.into_body();
            while let Some(chunk) = body.data().await {
                let chunk = chunk.expect("poll body");
                body.flow_control()
                    .release_capacity(chunk.len())
                    .expect("poll window");
            }
            let response = Response::builder()
                .status(poll_status)
                .body(())
                .expect("poll response");
            {
                let mut response_body = respond.send_response(response, false).expect("poll send");
                response_body
                    .send_data(Bytes::from(poll_body), true)
                    .expect("poll bytes");
            }
            if matches!(result_script, CollectResultScript::None) {
                while connection
                    .accept()
                    .await
                    .transpose()
                    .expect("idle connection")
                    .is_some()
                {}
                return observed;
            }
            let Some(accepted) = connection.accept().await else {
                return observed;
            };
            let (request, mut respond) = accepted.expect("result stream");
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
                    while connection.accept().await.is_some() {}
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
            while connection
                .accept()
                .await
                .transpose()
                .expect("result connection")
                .is_some()
            {}
            observed
        });
        let (mut sender, connection) = h2::client::Builder::new()
            .max_frame_size(exchange.frame)
            .initial_window_size(1024 * 1024)
            .handshake(client_io)
            .await
            .expect("collect client handshake");
        let mut connection = std::pin::pin!(connection);
        let mut connection_open = true;
        let mut drive = |context: &mut std::task::Context<'_>| {
            if connection_open && std::future::Future::poll(connection.as_mut(), context).is_ready()
            {
                connection_open = false;
            }
        };
        let mut cursor = 11usize;
        let staging_root = std::env::temp_dir();
        let polled = {
            let poll_future = poll_effect_command(
                "http://nanocore.test",
                &mut sender,
                &mut cursor,
                false,
                &staging_root,
            );
            tokio::pin!(poll_future);
            tokio::time::timeout(
                std::time::Duration::from_secs(8),
                std::future::poll_fn(|context| {
                    let started = poll_future.as_mut().poll(context);
                    drive(context);
                    if started.is_ready() {
                        started
                    } else {
                        poll_future.as_mut().poll(context)
                    }
                }),
            )
            .await
            .expect("collect poll stalled")
        };
        let mut dispatched_command = None;
        if let Some(coordinator) = coordinator {
            let received = polled.as_ref().unwrap().as_ref().unwrap();
            assert!(received.file_data.is_none());
            let mut command = PolledEffectCommand {
                kind: received.kind,
                request_id: received.request_id.clone(),
                origin_physical_epoch: None,
                input: received.input.clone(),
                trace_context: opentelemetry::Context::new(),
                file_data: None,
                admission_failure: None,
            };
            submit = match crate::execute_effect_command(coordinator, &mut command).unwrap() {
                crate::ExecutedEffectResult::WorkspaceCollect(delivery) => Some(delivery),
                _ => panic!("wrong dispatcher result"),
            };
            assert_eq!(command.input, serde_json::json!({}));
            dispatched_command = Some(command);
        }
        let submitted = if let Some(delivery) = submit {
            let command = dispatched_command.unwrap_or(PolledEffectCommand {
                kind: RuntimeEffectKind::CollectWorkspace,
                request_id: collect_request_id(),
                origin_physical_epoch: None,
                input: serde_json::json!({}),
                trace_context: opentelemetry::Context::new(),
                file_data: None,
                admission_failure: None,
            });
            let outcome = {
                let submit_future = submit_workspace_collect_result(
                    "http://nanocore.test",
                    &mut sender,
                    &command,
                    &delivery,
                );
                tokio::pin!(submit_future);
                tokio::time::timeout(
                    std::time::Duration::from_secs(8),
                    std::future::poll_fn(|context| {
                        let started = submit_future.as_mut().poll(context);
                        drive(context);
                        if started.is_ready() {
                            started
                        } else {
                            submit_future.as_mut().poll(context)
                        }
                    }),
                )
                .await
                .expect("collect result stalled")
            };
            let mut pending = Some((
                command,
                crate::ExecutedEffectResult::WorkspaceCollect(delivery),
            ));
            if let Err(failure) = &outcome {
                crate::clear_pending_after_failure(&mut pending, failure);
                assert!(
                    pending.is_none(),
                    "collection result survived its failed physical attempt"
                );
            }
            Some(outcome)
        } else {
            None
        };
        drop(sender);
        let _ = std::future::poll_fn(|context| {
            drive(context);
            std::task::Poll::Ready(())
        })
        .await;
        let mut server = server;
        let observed = tokio::time::timeout(
            std::time::Duration::from_secs(4),
            std::future::poll_fn(|context| {
                drive(context);
                std::future::Future::poll(std::pin::Pin::new(&mut server), context)
            }),
        )
        .await
        .expect("collect server stalled")
        .expect("collect server");
        (polled, submitted, observed)
    }

    #[test]
    fn h1_r2_lost_collection_result_is_cleared_and_export_is_retained() {
        assert!(clear_lost_effect_result(
            RuntimeEffectKind::CollectWorkspace
        ));
        assert!(clear_lost_effect_result(RuntimeEffectKind::InspectImage));
        assert!(clear_lost_effect_result(RuntimeEffectKind::InspectStorage));
        assert!(clear_lost_effect_result(RuntimeEffectKind::PurgeStorage));
        assert!(!clear_lost_effect_result(RuntimeEffectKind::ExportFile));
        assert!(!clear_lost_effect_result(RuntimeEffectKind::CreateSandbox));
        assert!(!clear_lost_effect_result(
            RuntimeEffectKind::ImportReference
        ));
        let main = include_str!("main.rs");
        assert!(main.contains("nanocore_session::clear_lost_effect_result(command.kind)"));
        assert!(main.contains("clear_pending_after_failure(pending_result, &failure)"));
        assert!(main.contains("workspace_collect::execute_collect"));
        assert_eq!(effect_cursor_start(false), 0);
    }

    #[tokio::test]
    async fn h1_r12_poll_accepts_an_additive_command_and_rejects_bad_core() {
        let (polled, _, observed) = drive_collect(
            CollectExchange {
                poll_body: collect_command_body(true),
                poll_status: StatusCode::OK,
                result: CollectResultScript::None,
                stream_window: 1024 * 1024,
                frame: 256 * 1024,
            },
            None,
        )
        .await;
        let command = polled.expect("additive command").expect("command present");
        assert_eq!(command.kind, RuntimeEffectKind::CollectWorkspace);
        assert_eq!(command.request_id, collect_request_id());
        assert_eq!(
            observed.paths,
            vec!["/api/nanohost/transport/effects/workspace.collect"]
        );
        let typed = crate::workspace_collect::validate_collect_command(&collect_command_body(true))
            .unwrap();
        let plain =
            crate::workspace_collect::validate_collect_command(&collect_command_body(false))
                .unwrap();
        assert!(typed == plain);

        let (missing, _, _) = drive_collect(
            CollectExchange {
                poll_body: br#"{"workSlot":"slotA"}"#.to_vec(),
                poll_status: StatusCode::OK,
                result: CollectResultScript::None,
                stream_window: 64 * 1024,
                frame: 16 * 1024,
            },
            None,
        )
        .await;
        match missing {
            Err(error) => assert_eq!(error.reason(), "workspace.collect command invalid"),
            Ok(_) => panic!("missing core was accepted"),
        }

        let mut duplicate = collect_command_body(false);
        let text = String::from_utf8(duplicate.split_off(0)).unwrap();
        let text = text.replacen(
            "\"workSlot\"",
            "\"workSlot\":\"slotA\",\"work\\u0053lot\"",
            1,
        );
        duplicate = text.into_bytes();
        let (duplicated, _, _) = drive_collect(
            CollectExchange {
                poll_body: duplicate,
                poll_status: StatusCode::OK,
                result: CollectResultScript::None,
                stream_window: 64 * 1024,
                frame: 16 * 1024,
            },
            None,
        )
        .await;
        match duplicated {
            Err(error) => assert_eq!(error.reason(), "workspace.collect command invalid"),
            Ok(_) => panic!("duplicate core was accepted"),
        }
    }

    #[tokio::test]
    async fn h1_r12_result_bytes_headers_window_and_chunk_limit() {
        let json = format!(
            r#"{{"requestId":"{}","outcome":"no_new_head","unstable":false}}"#,
            collect_request_id()
        );
        let (polled, submitted, observed) = drive_collect(
            CollectExchange {
                poll_body: collect_command_body(false),
                poll_status: StatusCode::OK,
                result: CollectResultScript::NoContent,
                stream_window: 65_535,
                frame: 16 * 1024,
            },
            Some(json_delivery(&json)),
        )
        .await;
        assert!(polled.expect("poll").is_some());
        submitted.unwrap().expect("json result");
        assert_eq!(
            observed.paths,
            vec![
                "/api/nanohost/transport/effects/workspace.collect",
                "/api/nanohost/transport/effects/workspace.collect/result",
            ]
        );
        assert_eq!(observed.result_body, json.as_bytes());
        assert!(
            observed
                .result_headers
                .iter()
                .any(|(name, value)| name == "content-type" && value == "application/json")
        );
        assert!(
            !observed
                .result_headers
                .iter()
                .any(|(name, _)| name == "x-openkit-request-id")
        );

        let body = vec![0x5au8; 200 * 1024];
        let (polled, submitted, observed) = drive_collect(
            CollectExchange {
                poll_body: collect_command_body(false),
                poll_status: StatusCode::OK,
                result: CollectResultScript::NoContent,
                stream_window: 1024 * 1024,
                frame: 256 * 1024,
            },
            Some(candidate_delivery(body.clone())),
        )
        .await;
        assert!(polled.expect("candidate poll").is_some());
        submitted.unwrap().expect("candidate result");
        assert_eq!(observed.result_body, body);
        assert!(
            observed
                .chunks
                .iter()
                .all(|len| *len <= FILE_DATA_APPLICATION_CHUNK_BYTES)
        );
        assert!(
            observed.chunks.iter().copied().max().unwrap_or(0) >= 60_000,
            "{:?}",
            observed.chunks
        );
        assert!(
            observed
                .result_headers
                .iter()
                .any(|(name, value)| name == "content-type" && value == "application/octet-stream")
        );
        assert!(
            observed
                .result_headers
                .iter()
                .any(|(name, value)| name == "x-openkit-request-id"
                    && value == &collect_request_id())
        );
        assert!(
            observed
                .result_headers
                .iter()
                .any(|(name, _)| name == "x-openkit-previous-head")
        );
        assert!(
            observed
                .result_headers
                .iter()
                .any(|(name, _)| name == "x-openkit-accepted-base")
        );
        for (name, expected) in [
            (
                "x-openkit-head",
                "0123456789abcdef0123456789abcdef01234567 89abcdef0123456789abcdef0123456789abcdef"
                    .to_string(),
            ),
            (
                "x-openkit-previous-head",
                "1111111111111111111111111111111111111111 2222222222222222222222222222222222222222"
                    .to_string(),
            ),
            (
                "x-openkit-accepted-base",
                "3333333333333333333333333333333333333333 4444444444444444444444444444444444444444"
                    .to_string(),
            ),
            (
                "x-openkit-sha256",
                format!("sha256:{:x}", sha2::Sha256::digest(&observed.result_body)),
            ),
            ("x-openkit-unstable", "false".to_string()),
            ("content-length", observed.result_body.len().to_string()),
            (
                "x-openkit-byte-length",
                observed.result_body.len().to_string(),
            ),
        ] {
            let values = observed
                .result_headers
                .iter()
                .filter(|(key, _)| key == name)
                .collect::<Vec<_>>();
            assert_eq!(values.len(), 1, "{name}");
            assert_eq!(values[0].1, expected, "{name}");
        }
        assert_eq!(observed.paths.len(), 2);

        let modest = vec![0x11u8; 200 * 1024];
        let (polled, submitted, observed) = drive_collect(
            CollectExchange {
                poll_body: collect_command_body(false),
                poll_status: StatusCode::OK,
                result: CollectResultScript::NoContent,
                stream_window: 1024,
                frame: 16 * 1024,
            },
            Some(candidate_delivery(modest.clone())),
        )
        .await;
        assert!(polled.expect("window poll").is_some());
        submitted.unwrap().expect("small window");
        assert_eq!(observed.result_body, modest);
        assert!(
            observed
                .chunks
                .iter()
                .all(|len| *len <= FILE_DATA_APPLICATION_CHUNK_BYTES)
        );
        assert!(crate::workspace_collect::collect_result_is_admissible(
            256 * 1024 * 1024
        ));
        assert!(!crate::workspace_collect::collect_result_is_admissible(
            256 * 1024 * 1024 + 1
        ));
    }

    #[tokio::test]
    async fn h1_r2_lost_result_points_are_not_resubmitted() {
        let lost = json_delivery(&format!(
            r#"{{"requestId":"{}","outcome":"credential_hit"}}"#,
            collect_request_id()
        ));
        for script in [
            CollectResultScript::CloseBeforeBody,
            CollectResultScript::CloseAfterOneChunk,
            CollectResultScript::CloseAfterBody,
        ] {
            let (_polled, submitted, _) = drive_collect(
                CollectExchange {
                    poll_body: collect_command_body(false),
                    poll_status: StatusCode::OK,
                    result: script,
                    stream_window: 1024,
                    frame: 16 * 1024,
                },
                Some(lost.clone()),
            )
            .await;
            let failure = submitted.unwrap().expect_err("lost delivery");
            assert_eq!(failure.disposition(), OuterSessionDisposition::Reconnect);
            assert_eq!(
                failure.reason(),
                "workspace collect result delivery uncertain"
            );
            assert!(clear_lost_effect_result(
                RuntimeEffectKind::CollectWorkspace
            ));
        }

        let fresh = format!(
            r#"{{"requestId":"{}","outcome":"no_new_head","unstable":false}}"#,
            collect_request_id()
        );
        let (polled, submitted, observed) = drive_collect(
            CollectExchange {
                poll_body: collect_command_body(false),
                poll_status: StatusCode::OK,
                result: CollectResultScript::NoContent,
                stream_window: 64 * 1024,
                frame: 16 * 1024,
            },
            Some(json_delivery(&fresh)),
        )
        .await;
        assert!(polled.expect("new request poll").is_some());
        submitted.unwrap().expect("new request");
        assert_eq!(
            observed.paths[0],
            "/api/nanohost/transport/effects/workspace.collect"
        );
        assert_ne!(observed.result_body, lost.body());
        assert_eq!(observed.result_body, fresh.as_bytes());
    }

    #[tokio::test]
    async fn h1_r12_rejection_and_reset_fail_the_result() {
        let delivery = json_delivery(&format!(
            r#"{{"requestId":"{}","outcome":"effect_failed"}}"#,
            collect_request_id()
        ));
        let (_polled, submitted, _) = drive_collect(
            CollectExchange {
                poll_body: collect_command_body(false),
                poll_status: StatusCode::OK,
                result: CollectResultScript::Status(StatusCode::BAD_REQUEST),
                stream_window: 64 * 1024,
                frame: 16 * 1024,
            },
            Some(delivery.clone()),
        )
        .await;
        let rejected = submitted.unwrap().expect_err("rejected result");
        assert_eq!(rejected.disposition(), OuterSessionDisposition::Terminal);
        assert_eq!(rejected.reason(), "workspace collect result rejected");

        let (_polled, submitted, _) = drive_collect(
            CollectExchange {
                poll_body: collect_command_body(false),
                poll_status: StatusCode::OK,
                result: CollectResultScript::Reset,
                stream_window: 64 * 1024,
                frame: 16 * 1024,
            },
            Some(delivery),
        )
        .await;
        let reset = submitted.unwrap().expect_err("reset result");
        assert_eq!(reset.disposition(), OuterSessionDisposition::Reconnect);
        assert_eq!(
            reset.reason(),
            "workspace collect result delivery uncertain"
        );
    }

    #[tokio::test]
    async fn h1_r3_nonempty_ack_and_early_rejection_with_blocked_capacity() {
        for (script, window) in [
            (CollectResultScript::NonemptyNoContent, 65536),
            (CollectResultScript::EarlyReject, 0),
        ] {
            let (_, submitted, observed) = drive_collect(
                CollectExchange {
                    poll_body: collect_command_body(false),
                    poll_status: StatusCode::OK,
                    result: script,
                    stream_window: window,
                    frame: 16384,
                },
                Some(candidate_delivery(vec![0x12; 200000])),
            )
            .await;
            let failure = submitted
                .unwrap()
                .expect_err("invalid acknowledgement cannot accept candidate");
            assert_eq!(
                failure.disposition(),
                OuterSessionDisposition::Terminal,
                "window {window}: {}",
                failure.reason()
            );
            if window == 0 {
                assert!(observed.result_body.is_empty());
            }
        }
    }

    #[test]
    fn requires_server_authenticated_tls_for_non_loopback_rendezvous() {
        assert_eq!(
            classify_rendezvous_transport("https://nanocore.example:8443"),
            TransportSecurityDecision::RequireServerAuthenticatedTls,
            "non-loopback rendezvous must require server-authenticated TLS"
        );
        assert_eq!(
            classify_rendezvous_transport("http://192.168.10.2:3000"),
            TransportSecurityDecision::RequireServerAuthenticatedTls,
            "private non-loopback addresses still require TLS"
        );
        assert_eq!(
            classify_rendezvous_transport("http://127.0.0.1:3000"),
            TransportSecurityDecision::AllowPlaintextLoopback,
            "exact same-host loopback may use plaintext"
        );
        assert_eq!(
            classify_rendezvous_transport("http://localhost:3000"),
            TransportSecurityDecision::AllowPlaintextLoopback,
            "localhost loopback may use plaintext"
        );
    }

    #[test]
    fn missing_or_untrusted_tls_material_prevents_authoritative_session() {
        assert!(
            !tls_trust_permits_authoritative_session(&TlsTrustMaterial::Missing),
            "missing TLS trust material must prevent an authoritative session"
        );
        assert!(
            !tls_trust_permits_authoritative_session(&TlsTrustMaterial::Untrusted),
            "untrusted TLS material must prevent an authoritative session"
        );
        assert!(
            tls_trust_permits_authoritative_session(&TlsTrustMaterial::Platform),
            "platform trust remains admissible when rendezvous requires TLS"
        );
    }

    #[test]
    fn presents_only_selected_credential_slot_material() {
        let selected = SelectedCredential::Usable {
            slot: CredentialSlot::B,
            token_id: "tok_b".to_string(),
            issuance_generation: 2,
            secret: "okt_FAKE_314a".to_string(),
        };
        let presented = present_selected_credential(&selected);
        assert_eq!(
            presented,
            CredentialPresentationOutcome::Presented {
                slot: CredentialSlot::B,
                token_id: "tok_b".to_string(),
                secret: "okt_FAKE_314a".to_string(),
            },
            "presentation must consume only the S-2b-2 selected usable slot"
        );
        assert_eq!(
            present_selected_credential(&SelectedCredential::Empty),
            CredentialPresentationOutcome::NonReady,
            "empty selection keeps the NanoHost non-ready"
        );
    }

    #[test]
    fn does_not_fall_back_to_second_slot_after_authentication_rejection() {
        let presented = CredentialPresentationOutcome::Presented {
            slot: CredentialSlot::A,
            token_id: "tok_a".to_string(),
            secret: "okt_FAKE_bca1".to_string(),
        };
        let other = SelectedCredential::Usable {
            slot: CredentialSlot::B,
            token_id: "tok_b".to_string(),
            issuance_generation: 1,
            secret: "okt_FAKE_666a".to_string(),
        };

        let outcome = after_authentication_rejection(&presented, Some(&other));
        assert_eq!(
            outcome,
            CredentialPresentationOutcome::AuthRejected,
            "authentication rejection must not present the other slot"
        );
        match outcome {
            CredentialPresentationOutcome::Presented { slot, .. } => {
                panic!("must not present fallback slot {slot:?}");
            }
            CredentialPresentationOutcome::AuthRejected
            | CredentialPresentationOutcome::NonReady => {}
        }
    }

    #[test]
    fn rejects_non_tls_non_loopback_before_credential_presentation() {
        let rejected = prepare_verified_session_transport(
            "http://nanocore.example:8443",
            &TlsTrustMaterial::Platform,
        );
        assert!(
            matches!(
                rejected,
                Err(VerifiedTransportReject::PlaintextNonLoopbackForbidden)
            ),
            "non-loopback plaintext must fail closed before presentation"
        );
    }

    #[test]
    fn rejects_untrusted_tls_material_before_credential_presentation() {
        let rejected = prepare_verified_session_transport(
            "https://nanocore.example:8443",
            &TlsTrustMaterial::Untrusted,
        );
        assert!(
            matches!(rejected, Err(VerifiedTransportReject::UntrustedTlsMaterial)),
            "untrusted TLS material must fail closed before presentation"
        );
        let missing = prepare_verified_session_transport(
            "https://nanocore.example:8443",
            &TlsTrustMaterial::Missing,
        );
        assert!(
            matches!(missing, Err(VerifiedTransportReject::UntrustedTlsMaterial)),
            "missing TLS material must fail closed before presentation"
        );
    }

    #[test]
    fn builds_minimum_verified_tls_client_for_non_loopback_https() {
        let transport = prepare_verified_session_transport(
            "https://nanocore.example:8443",
            &TlsTrustMaterial::Platform,
        )
        .expect("platform trust over non-loopback HTTPS must build a verified TLS client");
        assert!(
            transport.requires_server_authenticated_tls(),
            "non-loopback HTTPS must present credentials only over verified TLS"
        );
        assert!(
            transport.tls_client_config().is_some(),
            "minimum verified TLS client surface must expose a rustls ClientConfig"
        );
    }

    #[tokio::test]
    async fn pending_tls_handshake_does_not_report_eof() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("test listener");
        let socket = TcpStream::connect(listener.local_addr().expect("test listener address"))
            .await
            .expect("test client socket");
        let (_server_socket, _) = listener.accept().await.expect("test server socket");
        let config = build_verified_tls_client_config(&TlsTrustMaterial::Platform)
            .expect("test TLS client config");
        let connection = ClientConnection::new(
            config,
            ServerName::try_from("nanocore.example").expect("test server name"),
        )
        .expect("test TLS client connection");
        let mut stream = AsyncRustlsClientStream {
            socket,
            connection,
            pending_tls: Vec::new(),
            pending_tls_offset: 0,
        };
        let mut byte = [0_u8; 1];

        assert!(
            tokio::time::timeout(
                std::time::Duration::from_millis(50),
                tokio::io::AsyncReadExt::read(&mut stream, &mut byte),
            )
            .await
            .is_err(),
            "an open TLS socket without plaintext must remain pending instead of reporting an error or EOF"
        );
    }

    struct BackpressuredReadableIo {
        read_polled: bool,
        write_polled: bool,
        readable: Option<[u8; 5]>,
    }

    impl AsyncRead for BackpressuredReadableIo {
        fn poll_read(
            mut self: Pin<&mut Self>,
            _cx: &mut Context<'_>,
            buffer: &mut ReadBuf<'_>,
        ) -> Poll<std::io::Result<()>> {
            self.read_polled = true;
            if let Some(bytes) = self.readable.take() {
                buffer.put_slice(&bytes);
                Poll::Ready(Ok(()))
            } else {
                Poll::Pending
            }
        }
    }

    impl AsyncWrite for BackpressuredReadableIo {
        fn poll_write(
            mut self: Pin<&mut Self>,
            _cx: &mut Context<'_>,
            _buffer: &[u8],
        ) -> Poll<std::io::Result<usize>> {
            self.write_polled = true;
            Poll::Pending
        }

        fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Poll::Pending
        }

        fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Poll::Ready(Ok(()))
        }
    }

    #[test]
    fn readable_tls_socket_is_polled_while_write_is_pending() {
        let config = build_verified_tls_client_config(&TlsTrustMaterial::Platform)
            .expect("test TLS client config");
        let connection = ClientConnection::new(
            config,
            ServerName::try_from("nanocore.example").expect("test server name"),
        )
        .expect("test TLS client connection");
        assert!(
            connection.wants_write(),
            "test TLS client must queue its ClientHello"
        );
        let mut stream = AsyncRustlsClientStream {
            socket: BackpressuredReadableIo {
                read_polled: false,
                write_polled: false,
                readable: Some([0xff, 0x03, 0x03, 0x00, 0x00]),
            },
            connection,
            pending_tls: Vec::new(),
            pending_tls_offset: 0,
        };
        let mut context = Context::from_waker(std::task::Waker::noop());
        let mut byte = [0_u8; 1];
        let mut buffer = ReadBuf::new(&mut byte);
        let read = Pin::new(&mut stream).poll_read(&mut context, &mut buffer);

        assert!(
            stream.socket.write_polled,
            "TLS write backpressure was not exercised"
        );
        assert!(
            stream.socket.read_polled,
            "readable peer was not polled after write backpressure"
        );
        assert!(
            matches!(read, Poll::Ready(Err(_))),
            "the invalid readable TLS record must fail closed"
        );
    }

    #[test]
    fn configured_trust_reference_is_consumed_and_fails_closed_when_unusable() {
        let missing = std::env::temp_dir().join(format!(
            "openkit-missing-nanocore-ca-{}",
            std::process::id()
        ));
        let invalid = std::env::temp_dir().join(format!(
            "openkit-invalid-nanocore-ca-{}",
            std::process::id()
        ));
        std::fs::write(&invalid, b"not a CA certificate or certificate pin")
            .expect("invalid trust fixture must be writable");

        let missing_result = prepare_verified_session_transport(
            "https://nanocore.example:8443",
            &TlsTrustMaterial::ConfiguredRef {
                reference: missing.display().to_string(),
            },
        );
        let invalid_result = prepare_verified_session_transport(
            "https://nanocore.example:8443",
            &TlsTrustMaterial::ConfiguredRef {
                reference: invalid.display().to_string(),
            },
        );
        std::fs::remove_file(&invalid).expect("invalid trust fixture must be removable");

        assert!(
            missing_result.is_err(),
            "a missing configured trust reference must not substitute platform roots"
        );
        assert!(
            invalid_result.is_err(),
            "invalid configured trust must fail closed instead of substituting platform roots"
        );
    }

    #[test]
    fn wp5_outer_session_fences_predecessor_generation_replay_bounds_and_cancellation() {
        let mut predecessor = OuterSessionState::new("nanohost-a", 7, None);
        let first = OuterSessionEnvelope::new("nanohost-a", 7, "request-1", "readiness.report", 64);
        assert_eq!(predecessor.accept(&first), Ok(()));
        assert!(
            predecessor.accept(&first).is_err(),
            "request replay must fail closed"
        );
        assert!(
            predecessor
                .accept(&OuterSessionEnvelope::new(
                    "nanohost-other",
                    7,
                    "request-2",
                    "readiness.report",
                    64,
                ))
                .is_err()
        );
        assert!(
            predecessor
                .accept(&OuterSessionEnvelope::new(
                    "nanohost-a",
                    8,
                    "request-3",
                    "readiness.report",
                    64,
                ))
                .is_err()
        );
        assert!(
            predecessor
                .accept(&OuterSessionEnvelope::new(
                    "nanohost-a",
                    7,
                    "request-4",
                    "readiness.report",
                    NANOHOST_CONTROL_IN_FLIGHT_BYTES + 1,
                ))
                .is_err()
        );

        let mut successor = OuterSessionState::new("nanohost-a", 8, Some(7));
        let successor_request =
            OuterSessionEnvelope::new("nanohost-a", 8, "request-5", "effect.execute", 64);
        assert!(successor.accept(&successor_request).is_err());
        assert!(successor.close_predecessor(6).is_err());
        assert_eq!(successor.close_predecessor(7), Ok(()));
        assert_eq!(successor.accept(&successor_request), Ok(()));
        successor.cancel();
        assert!(
            successor
                .accept(&OuterSessionEnvelope::new(
                    "nanohost-a",
                    8,
                    "request-6",
                    "effect.execute",
                    64,
                ))
                .is_err()
        );
    }
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn h1_r3_real_poll_dispatch_collector_and_sender() {
        use crate::epoch_coordinator::EpochCoordinator;

        let root = std::env::temp_dir().join(format!("openkit-h1-dispatch-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let (mut coordinator, worktree) =
            EpochCoordinator::admitted_collection_fixture(&root).await;
        std::fs::write(worktree.join("a"), b"base").unwrap();
        let mut input: serde_json::Value =
            serde_json::from_slice(&collect_command_body(false)).unwrap();
        input["sandboxId"] = serde_json::json!(EpochCoordinator::COLLECTION_FIXTURE_ID);
        input["mode"] = serde_json::json!("baseline");
        input["acceptedBase"] = serde_json::Value::Null;
        input["previousHead"] = serde_json::Value::Null;
        input["checkValues"]["runtimeEnv"] = serde_json::json!([]);
        let exchange = |input: &serde_json::Value, result| CollectExchange {
            poll_body: serde_json::to_vec(input).unwrap(),
            poll_status: StatusCode::OK,
            result,
            stream_window: 1024,
            frame: 256 * 1024,
        };
        let (_, submitted, observed) = drive_collect_dispatch(
            exchange(&input, CollectResultScript::NoContent),
            None,
            Some(&mut coordinator),
        )
        .await;
        submitted.unwrap().unwrap();
        let baseline: serde_json::Value = serde_json::from_slice(&observed.result_body).unwrap();
        assert_eq!(baseline["outcome"], "baseline");
        assert_eq!(baseline.as_object().unwrap().len(), 3);
        let base = baseline["head"].clone();
        input["mode"] = serde_json::json!("capture");
        input["acceptedBase"] = base.clone();
        input["previousHead"] = base.clone();
        input["requestId"] = serde_json::json!("cd".repeat(32));
        input["collectionId"] = serde_json::json!("capture-1");
        std::fs::write(worktree.join("a"), vec![0x41; 200 * 1024]).unwrap();
        let (_, submitted, lost) = drive_collect_dispatch(
            exchange(&input, CollectResultScript::CloseAfterOneChunk),
            None,
            Some(&mut coordinator),
        )
        .await;
        assert_eq!(
            submitted.unwrap().unwrap_err().disposition(),
            OuterSessionDisposition::Reconnect
        );
        assert!(!lost.result_body.is_empty());
        input["requestId"] = serde_json::json!("ef".repeat(32));
        input["collectionId"] = serde_json::json!("capture-2");
        let (_, submitted, observed) = drive_collect_dispatch(
            exchange(&input, CollectResultScript::NoContent),
            None,
            Some(&mut coordinator),
        )
        .await;
        submitted.unwrap().unwrap();
        let header = |name| {
            let values = observed
                .result_headers
                .iter()
                .filter(|(key, _)| key == name)
                .collect::<Vec<_>>();
            assert_eq!(values.len(), 1, "{name}");
            values[0].1.clone()
        };
        let pair = format!(
            "{} {}",
            base["tree"].as_str().unwrap(),
            base["manifest"].as_str().unwrap()
        );
        assert_eq!(header("x-openkit-accepted-base"), pair);
        assert_eq!(header("x-openkit-previous-head"), pair);
        assert_eq!(header("x-openkit-request-id"), "ef".repeat(32));
        assert_eq!(
            header("x-openkit-sha256"),
            format!("sha256:{:x}", sha2::Sha256::digest(&observed.result_body))
        );
        assert_eq!(
            header("content-length"),
            observed.result_body.len().to_string()
        );
        assert_eq!(
            header("x-openkit-byte-length"),
            observed.result_body.len().to_string()
        );
        assert_eq!(header("x-openkit-unstable"), "false");
        assert!(observed.chunks.iter().all(|length| *length <= 65536));
        assert!(
            observed
                .result_body
                .windows(b"diff --git".len())
                .any(|window| window == b"diff --git")
        );
        drop(coordinator);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[tokio::test(start_paused = true)]
    async fn h1_r3_withheld_capacity_expires_at_absolute_delivery_deadline() {
        let (client_io, server_io) = tokio::io::duplex(1024 * 1024);
        let server = tokio::spawn(async move {
            let mut connection = h2::server::Builder::new()
                .initial_window_size(0)
                .handshake::<_, Bytes>(server_io)
                .await
                .unwrap();
            let (request, response) = connection.accept().await.unwrap().unwrap();
            // Keep both handles alive while intentionally granting no DATA capacity or acknowledgement.
            let _held = (request, response);
            while connection.accept().await.is_some() {}
        });
        let (mut sender, connection) = h2::client::handshake(client_io).await.unwrap();
        let driver = tokio::spawn(async move {
            let _ = connection.await;
        });
        let command = PolledEffectCommand {
            kind: RuntimeEffectKind::CollectWorkspace,
            request_id: collect_request_id(),
            origin_physical_epoch: None,
            input: serde_json::json!({}),
            trace_context: opentelemetry::Context::new(),
            file_data: None,
            admission_failure: None,
        };
        let delivery = candidate_delivery(vec![0x41; 200 * 1024]);
        let start = tokio::time::Instant::now();
        let result = submit_workspace_collect_result(
            "http://nanocore.test",
            &mut sender,
            &command,
            &delivery,
        )
        .await;
        assert_eq!(
            tokio::time::Instant::now().duration_since(start),
            std::time::Duration::from_secs(120)
        );
        let failure = result.unwrap_err();
        assert_eq!(failure.disposition(), OuterSessionDisposition::Reconnect);
        let mut pending = Some((
            command,
            crate::ExecutedEffectResult::WorkspaceCollect(delivery),
        ));
        crate::clear_pending_after_failure(&mut pending, &failure);
        assert!(pending.is_none());
        driver.abort();
        server.abort();
    }

    #[tokio::test]
    async fn h1_r3_control_size_boundary_runs_through_polling() {
        let mut body = collect_command_body(false);
        body.resize(
            crate::sandbox_bridge::NANOHOST_CONTROL_IN_FLIGHT_BYTES,
            b' ',
        );
        let exchange = |body| CollectExchange {
            poll_body: body,
            poll_status: StatusCode::OK,
            result: CollectResultScript::None,
            stream_window: 1024 * 1024,
            frame: 256 * 1024,
        };
        let (at, _, _) = drive_collect(exchange(body.clone()), None).await;
        assert!(at.unwrap().is_some());
        body.push(b' ');
        let (over, _, _) = drive_collect(exchange(body), None).await;
        assert!(over.is_err());
    }
}
