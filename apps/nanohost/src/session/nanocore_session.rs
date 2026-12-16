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

// Owner of NanoCore outer-session network transport, state locks, and clocks.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

#![allow(dead_code, clippy::assertions_on_constants)]

use std::future::Future;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};

#[cfg(test)]
use crate::exec_core::test_points as cr2;
use crate::epoch_runtime::MemberFailureSignal;
use crate::exec_core::{EpochCancelToken, ExecCtx, ExecDeadline};
#[cfg(test)]
use crate::exec_core::{OwnerBudget, SystemClock};

tokio::task_local! {
    static MEMBER_FAILURE_WATCH: MemberFailureSignal;
}

/// Runs `future` where outer-session admission can observe member fencing.
pub async fn scope_member_failure<F: Future>(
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
use http::{HeaderMap, Method, Request, StatusCode};
#[cfg(test)]
use http::Response;
use rustls::pki_types::{CertificateDer, ServerName, pem::PemObject};
use rustls::{ClientConfig, ClientConnection, RootCertStore};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;

use crate::exec_core::{CredentialSelectionContext, CredentialSlot, SlotPairPaths};
#[cfg(test)]
use crate::exec_core::SelectedCredential;
use crate::contract::{MemberFailure, RuntimeEffectKind};
#[cfg(test)]
use crate::contract::RouteFamily;
use crate::epoch_runtime::{OuterRouteProjection, RetainedExportResult};
#[cfg(test)]
use crate::epoch_runtime::send_h2_bytes;

/// Per-request capability collection bound, independent of the aggregate DATA reservation.
const CAPABILITY_BODY_MAX_BYTES: usize = 512 * 1024;

const FILE_DATA_BODY_MAX_BYTES: u64 = 256 * 1024 * 1024;
const FILE_DATA_APPLICATION_CHUNK_BYTES: usize = 64 * 1024;
const FILE_CONTENT_TYPE: &str = "application/octet-stream";
/// One source for the first-party native admission framing contract.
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
    pub entry: crate::exec_core::ImportEntry,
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
const EFFECT_OPERATION_COUNT: usize = EFFECT_PATHS.len();
const FIRST_EFFECT_POLL_RESPONSE_LOST: &str = "first effect poll response lost";

/// Returns the effect polling cursor start for one physical outer session.
#[cfg(test)]
fn effect_cursor_start(has_retained_result: bool) -> usize {
    if has_retained_result {
        EFFECT_OPERATION_COUNT
    } else {
        0
    }
}

/// Returns the fixed effect owner selected by one fair polling cursor.
#[cfg(test)]
fn effect_kind_for_cursor(cursor: usize) -> RuntimeEffectKind {
    EFFECT_PATHS[cursor % EFFECT_PATHS.len()].2
}

/// Returns whether a lost result is dropped instead of replayed on the successor.
#[cfg(test)]
fn clear_lost_effect_result(kind: RuntimeEffectKind) -> bool {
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
    pub socket: S,
    pub connection: ClientConnection,
    pub pending_tls: Vec<u8>,
    pub pending_tls_offset: usize,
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
    pub fn poll_handshake(&mut self, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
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

/// Opens the exact configured TCP/TLS stream prepared for the outer session under `ExecCtx` (D5).
pub async fn connect_verified_session_transport_with_ctx(
    rendezvous_url: &str,
    transport: &VerifiedSessionTransport,
    ctx: &ExecCtx,
) -> Result<VerifiedSessionIo, &'static str> {
    connect_verified_session_transport_inner(rendezvous_url, transport, ctx.as_deadline()).await
}

/// Opens the exact configured TCP/TLS stream prepared for the outer session.
///
/// # Errors
///
/// Returns a bounded error when the exact origin, TCP rendezvous, server name,
/// or configured trust posture cannot produce a verified stream.
impl VerifiedSessionTransport {
    pub fn prepare(
        rendezvous_url: &str,
        trust: &TlsTrustMaterial,
    ) -> Result<Self, VerifiedTransportReject> {
        prepare_verified_session_transport(rendezvous_url, trust)
    }

    pub async fn connect(
        &self,
        rendezvous_url: &str,
        startup_deadline: tokio::time::Instant,
    ) -> Result<VerifiedSessionIo, &'static str> {
        connect_verified_session_transport(rendezvous_url, self, startup_deadline).await
    }

    pub fn select_and_present_credential(
        paths: &SlotPairPaths,
        context: &CredentialSelectionContext,
    ) -> CredentialPresentationOutcome {
        select_and_present_credential(paths, context)
    }

    /// Runs read-only credential selection off the session control loop (R2-4 C4).
    pub fn spawn_select_and_present_credential(
        paths: SlotPairPaths,
        context: CredentialSelectionContext,
    ) -> tokio::sync::oneshot::Receiver<CredentialPresentationOutcome> {
        crate::exec_core::AttemptRuntime::spawn_epoch_blocking("select-credential", move || {
            select_and_present_credential(&paths, &context)
        })
    }
}

impl EstablishedOuterSession {
    /// Creates one stack-scoped `SessionAttempt` BEFORE handshake or H2 driver spawn (R2-4 CR2
    /// Rule 1): registers the Epoch end hook then checks Epoch state, wires `ConnectionObservation`,
    /// and prepares the move-only `ReadinessAckRecorder` for the 204 ACK path.
    pub fn begin_attempt(
        member_failure: &MemberFailureSignal,
        shared_receipts: &crate::exec_core::SharedReceiptStore,
        reconnect_after: Option<u64>,
        register_readiness_write: impl FnOnce(
            (
                tokio::sync::oneshot::Receiver<std::io::Result<()>>,
                tokio::task::JoinHandle<()>,
            ),
        ) + Send
        + 'static,
    ) -> SessionAttempt {
        SessionAttempt::new(
            member_failure,
            shared_receipts,
            reconnect_after,
            register_readiness_write,
        )
    }

    pub async fn establish<IO, R>(
        io: IO,
        authority: &str,
        context: &CredentialSelectionContext,
        presentation: &CredentialPresentationOutcome,
        reconnect_after: Option<u64>,
        readiness: R,
    ) -> Result<Self, OuterSessionFailure>
    where
        IO: AsyncRead + AsyncWrite + Unpin + Send + 'static,
        R: IntoEstablishReadiness,
    {
        establish_outer_session_with_parts(
            io,
            authority,
            context,
            presentation,
            reconnect_after,
            readiness.into_parts(),
        )
        .await
    }

    pub async fn exchange_objects(
        authority: &str,
        sender: &SessionSender,
        inventory: &crate::contract::HostObjectInventory,
    ) -> Result<(crate::contract::HostDesiredSet, String), OuterSessionFailure> {
        exchange_objects_inner(authority, sender, inventory).await
    }

    pub async fn fetch_object_build_input(
        ctx: &ExecCtx,
        authority: &str,
        sender: &SessionSender,
        object_id: &str,
        expected_digest: &str,
        expected_byte_length: u64,
    ) -> Result<String, &'static str> {
        fetch_object_build_input_with_ctx(
            ctx,
            authority,
            sender,
            object_id,
            expected_digest,
            expected_byte_length,
        )
        .await
    }

    pub async fn fetch_transfer_import_bytes(
        ctx: &ExecCtx,
        authority: &str,
        sender: &SessionSender,
        object_id: &str,
        staging_root: &std::path::Path,
        seal_on_complete: bool,
    ) -> Result<(RawImportEntry, Option<serde_json::Value>), &'static str> {
        fetch_transfer_import_bytes_with_ctx(
            ctx,
            authority,
            sender,
            object_id,
            staging_root,
            seal_on_complete,
        )
        .await
    }

    pub async fn upload_transfer_export_bytes(
        ctx: &ExecCtx,
        authority: &str,
        sender: &SessionSender,
        object_id: &str,
        max_byte_length: u64,
        result: &RetainedExportResult,
    ) -> Result<(), &'static str> {
        upload_transfer_export_bytes_with_ctx(
            ctx,
            authority,
            sender,
            object_id,
            max_byte_length,
            result,
        )
        .await
    }

    pub async fn fetch_transfer_collect_checks(
        ctx: &ExecCtx,
        authority: &str,
        sender: &SessionSender,
        object_id: &str,
    ) -> Result<serde_json::Value, &'static str> {
        fetch_transfer_collect_checks_with_ctx(ctx, authority, sender, object_id).await
    }

    pub async fn upload_transfer_collect_candidate(
        ctx: &ExecCtx,
        authority: &str,
        sender: &SessionSender,
        object_id: &str,
        result: &crate::durable_store::WorkspaceCollectDelivery,
    ) -> Result<(), &'static str> {
        upload_transfer_collect_candidate_with_ctx(ctx, authority, sender, object_id, result).await
    }
}

pub async fn connect_verified_session_transport(
    rendezvous_url: &str,
    transport: &VerifiedSessionTransport,
    startup_deadline: tokio::time::Instant,
) -> Result<VerifiedSessionIo, &'static str> {
    let deadline = ExecDeadline::from_std_deadline(startup_deadline.into_std());
    connect_verified_session_transport_inner(rendezvous_url, transport, &deadline).await
}

async fn connect_verified_session_transport_inner(
    rendezvous_url: &str,
    transport: &VerifiedSessionTransport,
    deadline: &ExecDeadline,
) -> Result<VerifiedSessionIo, &'static str> {
    deadline
        .check()
        .map_err(|_| "nanohost NanoCore rendezvous timed out")?;
    let (host, port) = parse_rendezvous_origin(rendezvous_url)
        .map(|(_, host, port)| (host, port))
        .ok_or("nanohost rendezvous origin invalid")?;
    let socket = deadline
        .run_cancellable(TcpStream::connect((host.as_str(), port)))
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
    deadline
        .run_cancellable(std::future::poll_fn(|cx| stream.poll_handshake(cx)))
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
pub fn build_verified_tls_client_config(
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

/// Selects usable S-2b-2 slot material via `SecretBuf` and presents at most that one slot.
pub fn select_and_present_credential(
    paths: &SlotPairPaths,
    context: &CredentialSelectionContext,
) -> CredentialPresentationOutcome {
    match paths.select_usable_secret(context) {
        None => CredentialPresentationOutcome::NonReady,
        Some((slot, token_id, secret)) => {
            let Ok(sealed) = secret.seal_for_delivery() else {
                return CredentialPresentationOutcome::NonReady;
            };
            let Ok(text) = sealed.as_str() else {
                return CredentialPresentationOutcome::NonReady;
            };
            CredentialPresentationOutcome::Presented {
                slot,
                token_id,
                secret: text.to_owned(),
            }
        }
    }
}

/// Presents at most the S-2b-2 selected credential for one authentication attempt.
///
/// Does not search outside the selected material. Empty selection yields
/// `NonReady`.
#[cfg(test)]
fn present_selected_credential(selected: &SelectedCredential) -> CredentialPresentationOutcome {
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
#[cfg(test)]
fn after_authentication_rejection(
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
    pub fn as_str(self) -> &'static str {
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
    pub stage: OuterSessionStage,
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

    /// Emits one reconnect diagnostic line onto the process-owned bounded diagnostic queue without
    /// blocking or touching `EPOCH_BLOCKING_TX` (R2-4 C3).
    pub fn emit_reconnect_diagnostic_off_loop(&self) {
        enqueue_diagnostic_line(self.to_string());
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


/// Classifies a TLS processing failure before H2 erases its typed I/O source.
pub fn format_tls_processing_failure(error: &rustls::Error) -> String {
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
pub fn format_h2_driver_close(result: &Result<(), h2::Error>) -> String {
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

/// Active authenticated HTTP/2 outer session returned after handshake, admission, and readiness
/// acknowledgement so the resident control driver can remain independent of I/O waits (U8 / R2-4).
pub struct EstablishedOuterSession {
    pub generation: u64,
    sender: h2::client::SendRequest<Bytes>,
    _admission_request: h2::SendStream<Bytes>,
    _admission_response: h2::RecvStream,
    _inspection_lifetime: Option<Arc<crate::observe::ConnectionObservation>>,
    connection_abort: tokio::task::AbortHandle,
    liveness: SessionLiveness,
    admitted: Arc<AtomicBool>,
}

/// Process-owned bounded stderr diagnostic queue with one dedicated writer thread (R2-4 C3).
/// Full-queue writes drop non-blockingly and increment the dropped counter; never uses
/// `EPOCH_BLOCKING_TX` and never blocks session control or H2 driver teardown.
struct DiagnosticQueue {
    tx: std::sync::mpsc::SyncSender<String>,
    dropped: AtomicUsize,
    _writer: Option<std::thread::JoinHandle<()>>,
}

static DIAGNOSTIC_QUEUE: OnceLock<DiagnosticQueue> = OnceLock::new();

fn diagnostic_queue() -> &'static DiagnosticQueue {
    DIAGNOSTIC_QUEUE.get_or_init(|| {
        #[cfg(test)]
        let capacity = crate::exec_core::test_points::diagnostic_queue_capacity();
        #[cfg(not(test))]
        let capacity = 64_usize;
        let (tx, rx) = std::sync::mpsc::sync_channel::<String>(capacity);
        let writer = crate::exec_core::ExecCtx::spawn_epoch_thread("nanohost-diag-writer", move || {
            for line in rx {
                #[cfg(test)]
                crate::exec_core::test_points::record_diagnostic_writer_entry();
                let _ = writeln!(std::io::stderr().lock(), "{line}");
            }
        })
        .ok();
        DiagnosticQueue {
            tx,
            dropped: AtomicUsize::new(0),
            _writer: writer,
        }
    })
}

fn enqueue_diagnostic_line(line: String) {
    let queue = diagnostic_queue();
    if queue.tx.try_send(line).is_err() {
        queue.dropped.fetch_add(1, Ordering::Relaxed);
        #[cfg(test)]
        crate::exec_core::test_points::record_diagnostic_dropped();
    }
}

/// Single monotonic atomic state for one session attempt (R2-4 CR2 Rules 1, 4, 7):
/// - `0`: `Open` (not yet published, not yet ended)
/// - `1..=u64::MAX - 1`: `Published(generation)` (CAS from `Open` solely inside `try_publish`)
/// - `u64::MAX`: `Ended` (terminal for this attempt; first trip writes failure class)
const LIVENESS_OPEN: u64 = 0;
const LIVENESS_ENDED: u64 = u64::MAX;

static NEXT_SESSION_ATTEMPT_ID: AtomicU64 = AtomicU64::new(1);

/// Lock-free monotonic liveness latch shared between one `SessionAttempt`, its H2 driver,
/// its `EstablishedOuterSession`, and every `SessionSender` minted for that generation
/// (R2-4 P1 / C1 / CR2 Rules 1, 4, 7).
#[derive(Clone)]
pub struct SessionLiveness {
    inner: Arc<SessionLivenessInner>,
}

struct SessionLivenessInner {
    attempt_id: u64,
    /// Single monotonic state word (R2-4 CR2 Rules 1, 4, 7):
    /// `LIVENESS_OPEN = 0`, `Published(g) = g`, `LIVENESS_ENDED = u64::MAX`.
    /// Shared directly with `SessionSender`, `OuterRouteProjection`, and `ConnectionObservation`
    /// so ONE atomic store `state.store(LIVENESS_ENDED, SeqCst)` makes ended, its exact first
    /// failure class, sender/route refusal, and inspection inactivity visible together.
    state: Arc<AtomicU64>,
    epoch_cancel: EpochCancelToken,
    first_failure: OnceLock<OuterSessionFailure>,
    failure_tx: tokio::sync::watch::Sender<Option<OuterSessionFailure>>,
}

impl SessionLiveness {
    fn new_for_attempt(attempt_id: u64, epoch_cancel: EpochCancelToken) -> Self {
        let (failure_tx, _) = tokio::sync::watch::channel(None);
        let liveness = Self {
            inner: Arc::new(SessionLivenessInner {
                attempt_id,
                state: Arc::new(AtomicU64::new(LIVENESS_OPEN)),
                epoch_cancel: epoch_cancel.clone(),
                first_failure: OnceLock::new(),
                failure_tx,
            }),
        };
        #[cfg(test)]
        {
            let cr2_key = cr2::cr2_next_attempt();
            cr2::cr2_attach(cr2_key, liveness.state_word());
            crate::exec_core::test_points::record_session_liveness_closed_flag(
                liveness.state_word(),
            );
        }
        // Register-then-check at the Epoch close owner (R2-4 CR2 Rule 1): any monitored child
        // exit or Epoch invalidation synchronously trips this latch inside `EpochCancelInner::close`
        // BEFORE member cleanup, fencing, or driver `hs_rx` receive; an already-closed Epoch
        // produces an attempt that starts already ended.
        let weak = Arc::downgrade(&liveness.inner);
        epoch_cancel.set_session_end_hook(Arc::new(move || {
            if let Some(inner) = weak.upgrade() {
                SessionLiveness { inner }.trip(member_failure_terminal(None));
            }
        }));
        liveness
    }

    fn new_standalone() -> Self {
        let attempt_id = NEXT_SESSION_ATTEMPT_ID.fetch_add(1, Ordering::Relaxed);
        let epoch_cancel = MEMBER_FAILURE_WATCH
            .try_with(MemberFailureSignal::epoch_cancel_token)
            .unwrap_or_else(|_| EpochCancelToken::new());
        Self::new_for_attempt(attempt_id, epoch_cancel)
    }

    fn attempt_id(&self) -> u64 {
        self.inner.attempt_id
    }

    fn sync_epoch_cancel_if_invalidated(&self) -> bool {
        if self.inner.epoch_cancel.is_invalidated() {
            self.trip(member_failure_terminal(None));
            true
        } else {
            false
        }
    }

    pub fn is_closed(&self) -> bool {
        self.inner.state.load(Ordering::SeqCst) == LIVENESS_ENDED
            || self.sync_epoch_cancel_if_invalidated()
    }

    /// Returns the single monotonic `AtomicU64` state word (`LIVENESS_ENDED` = ended) shared
    /// with `SessionSender`, `OuterRouteProjection`, and `ConnectionObservation` (R2-4 CR2 R7).
    pub fn state_word(&self) -> Arc<AtomicU64> {
        Arc::clone(&self.inner.state)
    }

    fn epoch_cancel(&self) -> EpochCancelToken {
        self.inner.epoch_cancel.clone()
    }

    /// Monotonically trips the level-triggered latch lock-free (R2-4 CR2 Rules 1, 4, 7):
    /// publishes the FIRST end failure class into `first_failure` BEFORE `state` transitions to
    /// `LIVENESS_ENDED` in ONE atomic write, so ended, its exact first class, sender/route
    /// refusal, and inspection inactivity become visible simultaneously with zero trailing end
    /// flag stores; then wakes `failure_tx`.
    pub fn trip(&self, failure: OuterSessionFailure) {
        let is_first = self.inner.first_failure.set(failure).is_ok();
        self.inner.state.store(LIVENESS_ENDED, Ordering::SeqCst);
        if is_first {
            let winning = self
                .inner
                .first_failure
                .get()
                .expect("first_failure initialized before LIVENESS_ENDED")
                .clone();
            #[cfg(test)]
            let reason = winning.reason();
            #[cfg(test)]
            {
                cr2::record_first_session_end(
                    reason,
                    winning.disposition() == OuterSessionDisposition::Terminal,
                );
                cr2::cr2_end(cr2::cr2_id(&self.inner.state));
                for step in 0..=2u8 {
                    cr2::hit_session_end_step(step, || {
                        assert!(self.is_closed());
                        assert!(self.closed_failure(1).is_some());
                    });
                }
                cr2::hit_session_end_publish(false, reason);
            }
            self.inner.failure_tx.send_replace(Some(winning));
            #[cfg(test)]
            cr2::hit_session_end_publish(true, reason);
        }
    }

    pub fn closed_failure(&self, _generation: u64) -> Option<OuterSessionFailure> {
        if !self.is_closed() {
            return None;
        }
        Some(
            self.inner
                .first_failure
                .get()
                .expect("first_failure initialized before LIVENESS_ENDED")
                .clone(),
        )
    }

    /// Level-triggered wait: registers the watch subscriber BEFORE reading current state so an
    /// end before or concurrent with subscription is never lost (R2-4 P1).
    pub async fn wait_closed(&self, generation: u64) -> OuterSessionFailure {
        #[cfg(test)]
        let cr2_key = cr2::cr2_id(&self.inner.state);
        #[cfg(test)]
        cr2::cr2_hit(cr2_key, 1, false).await;
        let mut rx = self.inner.failure_tx.subscribe();
        #[cfg(test)]
        cr2::cr2_hit(cr2_key, 1, true).await;
        if let Some(failure) = self.closed_failure(generation) {
            return failure;
        }
        if let Some(failure) = rx.borrow_and_update().clone() {
            return failure;
        }
        tokio::select! {
            biased;
            () = self.inner.epoch_cancel.wait_invalidated() => {
                self.sync_epoch_cancel_if_invalidated();
                self.closed_failure(generation).unwrap_or_else(|| member_failure_terminal(Some(generation)))
            }
            res = rx.wait_for(|value| value.is_some()) => {
                if let Some(failure) = self.inner.first_failure.get() {
                    return failure.clone();
                }
                res.ok().and_then(|value| value.clone()).unwrap_or_else(|| {
                    OuterSessionFailure::reconnect(
                        OuterSessionStage::Connect,
                        OuterSessionOperation::None,
                        None,
                        "outer-session physical connection closed",
                        Some(generation),
                    )
                })
            }
        }
    }
}

/// Exit trip policy for the single Rule 2 guarded attempt-task spawn helper.
#[derive(Clone, Copy)]
enum AttemptTaskTripPolicy {
    /// H2 driver: trips `SessionLiveness` with Reconnect class on EVERY exit (Ok, Err, panic, drop).
    AlwaysReconnect,
    /// Attempt task (handshake, readiness write, exchange): trips `SessionLiveness` on Err, panic,
    /// or drop strictly BEFORE releasing the result; optionally invalidates the Epoch on failure.
    OnErrorOrAbort { invalidate_epoch: bool },
}

struct AttemptTaskGuard<FD, AD>
where
    FD: FnOnce() -> OuterSessionFailure,
    AD: FnOnce(),
{
    liveness: SessionLiveness,
    invalidate_epoch_on_drop: bool,
    on_drop_failure: Option<FD>,
    after_drop_trip: Option<AD>,
    armed: bool,
}

impl<FD, AD> AttemptTaskGuard<FD, AD>
where
    FD: FnOnce() -> OuterSessionFailure,
    AD: FnOnce(),
{
    fn new(
        liveness: SessionLiveness,
        invalidate_epoch_on_drop: bool,
        on_drop_failure: FD,
        after_drop_trip: AD,
    ) -> Self {
        Self {
            liveness,
            invalidate_epoch_on_drop,
            on_drop_failure: Some(on_drop_failure),
            after_drop_trip: Some(after_drop_trip),
            armed: true,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl<FD, AD> Drop for AttemptTaskGuard<FD, AD>
where
    FD: FnOnce() -> OuterSessionFailure,
    AD: FnOnce(),
{
    fn drop(&mut self) {
        if self.armed {
            self.armed = false;
            if let Some(make_failure) = self.on_drop_failure.take() {
                let failure = make_failure();
                self.liveness.trip(failure);
            }
            if self.invalidate_epoch_on_drop {
                self.liveness
                    .epoch_cancel()
                    .invalidate("session attempt local write dropped or panicked");
            }
            if let Some(after) = self.after_drop_trip.take() {
                after();
            }
        }
    }
}

/// Single spawn helper for EVERY attempt task (H2 driver, handshake, readiness write, exchange;
/// R2-4 CR2 Rule 2). Installs a `Drop`-armed guard that trips `SessionLiveness` with its class
/// on any exit of the H2 driver, and on Err, panic, or drop of all other attempt tasks, STRICTLY
/// BEFORE the result is released or diagnostics are enqueued.
#[allow(clippy::too_many_arguments)]
fn spawn_guarded_attempt_task<T, E, F, FD, FE, AD, D, A, AFut>(
    label: &'static str,
    liveness: SessionLiveness,
    policy: AttemptTaskTripPolicy,
    on_drop_failure: FD,
    on_err_failure: FE,
    after_drop_trip: AD,
    fut: F,
    deliver: D,
    after_deliver: A,
) -> tokio::task::JoinHandle<()>
where
    T: Send + 'static,
    E: Send + 'static,
    F: Future<Output = Result<T, E>> + Send + 'static,
    FD: FnOnce() -> OuterSessionFailure + Send + 'static,
    FE: FnOnce(&Result<T, E>) -> OuterSessionFailure + Send + 'static,
    AD: FnOnce() + Send + 'static,
    D: FnOnce(Result<T, E>) + Send + 'static,
    A: FnOnce() -> AFut + Send + 'static,
    AFut: Future<Output = ()> + Send + 'static,
{
    let invalidate_epoch = matches!(
        policy,
        AttemptTaskTripPolicy::OnErrorOrAbort {
            invalidate_epoch: true
        }
    );
    crate::exec_core::AttemptRuntime::spawn_epoch_standing_task(label, async move {
        let mut guard = AttemptTaskGuard::new(
            liveness.clone(),
            invalidate_epoch,
            on_drop_failure,
            after_drop_trip,
        );
        let result = fut.await;
        match policy {
            AttemptTaskTripPolicy::AlwaysReconnect => {
                guard.disarm();
                liveness.trip(on_err_failure(&result));
                deliver(result);
            }
            AttemptTaskTripPolicy::OnErrorOrAbort { invalidate_epoch } => {
                guard.disarm();
                if result.is_err() {
                    let failure = on_err_failure(&result);
                    let reason = failure.reason();
                    liveness.trip(failure);
                    if invalidate_epoch {
                        liveness.epoch_cancel().invalidate(reason);
                    }
                }
                deliver(result);
            }
        }
        after_deliver().await;
    })
}

/// Sealed readiness ACK proof and move-only recorder (R2-4 CR2 Rule 5).
///
/// `VerifiedReadinessAck` has one private constructor `from_204_eof`, reachable ONLY inside
/// `verify_empty_204_body` after `StatusCode::NO_CONTENT` and complete empty body EOF.
/// `ReadinessAckRecorder` is non-`Clone` and consumed by value by `record(self, VerifiedReadinessAck)`.
mod readiness_ack {
    use http::StatusCode;

    use super::{
        AttemptTaskTripPolicy, OuterSessionFailure, OuterSessionOperation, OuterSessionStage,
        SessionLiveness, spawn_guarded_attempt_task,
    };
    use crate::exec_core::SharedReceiptStore;

    pub(super) type ReadinessWriteSlot = (
        tokio::sync::oneshot::Receiver<std::io::Result<()>>,
        tokio::task::JoinHandle<()>,
    );

    /// Proof that Core accepted the readiness POST with `204` and empty body EOF.
    /// Private fields + private `from_204_eof` prevent construction anywhere else.
    pub(super) struct VerifiedReadinessAck {
        generation: u64,
    }

    impl VerifiedReadinessAck {
        fn from_204_eof(generation: u64) -> Self {
            Self { generation }
        }

        pub(super) fn generation(&self) -> u64 {
            self.generation
        }
    }

    /// Drains the readiness response body to empty EOF after `204 No Content` and mints the sole
    /// `VerifiedReadinessAck`. Any non-204 status, non-empty body, stream reset, or flow-control
    /// error returns `Err` and constructs nothing.
    pub(super) async fn verify_empty_204_body(
        status: StatusCode,
        response_body: &mut h2::RecvStream,
        connection_generation: u64,
    ) -> Result<VerifiedReadinessAck, OuterSessionFailure> {
        if status != StatusCode::NO_CONTENT {
            return Err(OuterSessionFailure::terminal(
                OuterSessionStage::Readiness,
                OuterSessionOperation::None,
                Some(status.as_u16()),
                "outer-session readiness rejected",
            )
            .with_reconnect_after(Some(connection_generation)));
        }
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
        Ok(VerifiedReadinessAck::from_204_eof(connection_generation))
    }

    /// Non-`Clone` linear readiness ACK recorder consumed once by `record(self, VerifiedReadinessAck)`.
    pub(super) struct ReadinessAckRecorder {
        receipts: SharedReceiptStore,
        liveness: SessionLiveness,
        register: Box<dyn FnOnce(ReadinessWriteSlot) + Send>,
    }

    impl ReadinessAckRecorder {
        pub(super) fn new(
            receipts: SharedReceiptStore,
            liveness: SessionLiveness,
            register: impl FnOnce(ReadinessWriteSlot) + Send + 'static,
        ) -> Self {
            Self {
                receipts,
                liveness,
                register: Box::new(register),
            }
        }

        /// Consumes `self` and `ack` in one synchronous step (zero `.await`s): starts the faithful
        /// `"session.readiness_write"` task through the Rule 2 guarded spawn helper and registers
        /// it in `PendingSessionLocalWork` whether or not the session has ended.
        pub(super) fn record(self, ack: VerifiedReadinessAck) {
            let generation = ack.generation();
            #[cfg(test)]
            crate::exec_core::test_points::record_ack_hook_consumed(generation);
            let receipts = self.receipts;
            let liveness = self.liveness;
            let (rw_tx, rw_rx) = tokio::sync::oneshot::channel();
            // Faithful record (C5 / CR2 Rules 2, 4, 5): task is NOT aborted on session end,
            // trips liveness + invalidates Epoch on Err/panic/drop BEFORE sending `rw_tx`,
            // and is registered in PendingSessionLocalWork to be joined before successor start.
            let handle = spawn_guarded_attempt_task(
                "session.readiness_write",
                liveness,
                AttemptTaskTripPolicy::OnErrorOrAbort {
                    invalidate_epoch: false,
                },
                move || {
                    OuterSessionFailure::terminal(
                        OuterSessionStage::Readiness,
                        OuterSessionOperation::CreateSandbox,
                        None,
                        "receipt readiness commit task dropped",
                    )
                    .with_reconnect_after(Some(generation))
                },
                move |_| {
                    OuterSessionFailure::terminal(
                        OuterSessionStage::Readiness,
                        OuterSessionOperation::CreateSandbox,
                        None,
                        "receipt readiness commit unavailable",
                    )
                    .with_reconnect_after(Some(generation))
                },
                || {},
                async move {
                    #[cfg(test)]
                    crate::exec_core::test_points::hit_readiness_write_before_record_async().await;
                    receipts.record_readiness_async(generation).await
                },
                move |res| {
                    let _ = rw_tx.send(res);
                },
                || async {
                    #[cfg(test)]
                    crate::exec_core::test_points::hit_readiness_result_sent_async().await;
                },
            );
            (self.register)((rw_rx, handle));
        }
    }
}

/// Lock-free outer handle held by `RunSessionsGuard` so dropping `run_sessions` synchronously
/// trips the active attempt's latch and aborts both handshake and H2 driver tasks (R2-4 CR2 Rule 1).
#[derive(Clone)]
pub struct SessionAttemptOuterHandle {
    liveness: SessionLiveness,
    handshake_abort: Arc<OnceLock<tokio::task::AbortHandle>>,
    h2_driver_abort: Arc<OnceLock<tokio::task::AbortHandle>>,
    reconnect_after: Option<u64>,
}

impl SessionAttemptOuterHandle {
    /// Synchronously trips the attempt latch and aborts both handshake and H2 driver tasks
    /// with zero locks and zero `.await`s.
    pub fn end_and_abort_all(&self) {
        self.liveness.trip(OuterSessionFailure::reconnect(
            OuterSessionStage::Connect,
            OuterSessionOperation::None,
            None,
            "outer-session cancelled",
            self.reconnect_after,
        ));
        if let Some(abort) = self.handshake_abort.get() {
            abort.abort();
        }
        if let Some(abort) = self.h2_driver_abort.get() {
            abort.abort();
        }
    }
}

/// Internal per-attempt context moved from `SessionAttempt::spawn_handshake` into
/// `EstablishedOuterSession::establish` (zero `task_local!` ACK hooks; R2-4 CR2 Rules 1 & 5).
pub struct EstablishAttemptContext {
    liveness: SessionLiveness,
    admitted: Arc<AtomicBool>,
    h2_driver_abort: Arc<OnceLock<tokio::task::AbortHandle>>,
    readiness_recorder: Option<readiness_ack::ReadinessAckRecorder>,
}

/// Stack-owned session attempt scope created on `run_sessions`'s stack BEFORE spawning handshake
/// or H2 driver (R2-4 CR2 Rules 1, 2, 3). `Drop` synchronously trips `SessionLiveness` lock-free
/// and, before admission, aborts handshake and H2 driver handles.
pub struct SessionAttempt {
    liveness: SessionLiveness,
    admitted: Arc<AtomicBool>,
    handshake_abort: Arc<OnceLock<tokio::task::AbortHandle>>,
    h2_driver_abort: Arc<OnceLock<tokio::task::AbortHandle>>,
    readiness_recorder: Option<readiness_ack::ReadinessAckRecorder>,
    reconnect_after: Option<u64>,
}

impl SessionAttempt {
    fn new(
        member_failure: &MemberFailureSignal,
        shared_receipts: &crate::exec_core::SharedReceiptStore,
        reconnect_after: Option<u64>,
        register_readiness_write: impl FnOnce(readiness_ack::ReadinessWriteSlot) + Send + 'static,
    ) -> Self {
        let attempt_id = NEXT_SESSION_ATTEMPT_ID.fetch_add(1, Ordering::Relaxed);
        let liveness = SessionLiveness::new_for_attempt(
            attempt_id,
            member_failure.epoch_cancel_token(),
        );
        let readiness_recorder = readiness_ack::ReadinessAckRecorder::new(
            shared_receipts.clone(),
            liveness.clone(),
            register_readiness_write,
        );
        Self {
            liveness,
            admitted: Arc::new(AtomicBool::new(false)),
            handshake_abort: Arc::new(OnceLock::new()),
            h2_driver_abort: Arc::new(OnceLock::new()),
            readiness_recorder: Some(readiness_recorder),
            reconnect_after,
        }
    }

    /// Returns a lock-free outer handle for `RunSessionsGuard`.
    pub fn outer_handle(&self) -> SessionAttemptOuterHandle {
        SessionAttemptOuterHandle {
            liveness: self.liveness.clone(),
            handshake_abort: Arc::clone(&self.handshake_abort),
            h2_driver_abort: Arc::clone(&self.h2_driver_abort),
            reconnect_after: self.reconnect_after,
        }
    }

    /// Spawns `"session.handshake"` through the ONE Rule 2 guarded helper, passing this attempt's
    /// stack-born liveness and move-only `ReadinessAckRecorder` directly into the handshake future.
    pub fn spawn_handshake<F, Fut>(
        &mut self,
        member_failure: MemberFailureSignal,
        build: F,
    ) -> tokio::sync::oneshot::Receiver<Result<EstablishedOuterSession, OuterSessionFailure>>
    where
        F: FnOnce(EstablishAttemptContext) -> Fut + Send + 'static,
        Fut: Future<Output = Result<EstablishedOuterSession, OuterSessionFailure>> + Send + 'static,
    {
        let attempt_ctx = EstablishAttemptContext {
            liveness: self.liveness.clone(),
            admitted: Arc::clone(&self.admitted),
            h2_driver_abort: Arc::clone(&self.h2_driver_abort),
            readiness_recorder: self.readiness_recorder.take(),
        };
        let reconnect_after = self.reconnect_after;
        let (hs_tx, hs_rx) = tokio::sync::oneshot::channel();
        let handle = spawn_guarded_attempt_task(
            "session.handshake",
            self.liveness.clone(),
            AttemptTaskTripPolicy::OnErrorOrAbort {
                invalidate_epoch: false,
            },
            move || {
                OuterSessionFailure::reconnect(
                    OuterSessionStage::Readiness,
                    OuterSessionOperation::None,
                    None,
                    "handshake task dropped",
                    reconnect_after,
                )
            },
            move |res| match res {
                Err(err) => err.clone(),
                Ok(_) => OuterSessionFailure::reconnect(
                    OuterSessionStage::Readiness,
                    OuterSessionOperation::None,
                    None,
                    "handshake ended",
                    reconnect_after,
                ),
            },
            || {},
            async move {
                #[cfg(test)]
                crate::exec_core::test_points::record_handshake_task_id();
                scope_member_failure(member_failure, build(attempt_ctx)).await
            },
            move |res| {
                #[cfg(test)]
                {
                    let ok = res.is_ok();
                    if hs_tx.send(res).is_ok() && ok {
                        crate::exec_core::test_points::record_handshake_result_sent_ok();
                    }
                }
                #[cfg(not(test))]
                let _ = hs_tx.send(res);
            },
            || async {},
        );
        let abort = handle.abort_handle();
        let _ = self.handshake_abort.set(abort.clone());
        if self.liveness.is_closed() && !self.admitted.load(Ordering::Acquire) {
            abort.abort();
        }
        hs_rx
    }
}

impl Drop for SessionAttempt {
    /// Synchronously trips `SessionLiveness` lock-free and, before admission, aborts handshake
    /// and H2 driver handles (R2-4 CR2 Rules 1 & 3). Post-admission H2 driver stays alive so
    /// already-admitted streams continue draining across business reconnects (`C2`).
    fn drop(&mut self) {
        self.liveness.trip(OuterSessionFailure::reconnect(
            OuterSessionStage::Connect,
            OuterSessionOperation::None,
            None,
            "outer-session attempt ended",
            self.reconnect_after,
        ));
        if !self.admitted.load(Ordering::Acquire) {
            if let Some(abort) = self.handshake_abort.get() {
                abort.abort();
            }
            if let Some(abort) = self.h2_driver_abort.get() {
                abort.abort();
            }
        }
    }
}

impl Drop for EstablishedOuterSession {
    /// Trips the session liveness latch on drop so no ended generation can admit a new request
    /// (R2-4 C1/C2), while leaving the physical H2 driver alive so already-admitted streams
    /// continue draining (`app_replacement_tests.rs`).
    fn drop(&mut self) {
        self.liveness.trip(OuterSessionFailure::reconnect(
            OuterSessionStage::Connect,
            OuterSessionOperation::None,
            None,
            "outer-session ended",
            Some(self.generation),
        ));
    }
}

/// Generation-bound outer H2 request sender gated by the session's monotonic liveness latch
/// and Epoch member-failure cancel token (R2-4 P3 / C2).
///
/// Constructible ONLY by `EstablishedOuterSession::admit_connected_session` (private constructor
/// `SessionSender::new` + private fields); raw `h2::client::SendRequest` never leaves
/// `session::nanocore_session`.
#[derive(Clone)]
pub struct SessionSender {
    sender: h2::client::SendRequest<Bytes>,
    liveness_state: Arc<AtomicU64>,
    epoch_cancel: EpochCancelToken,
}

impl SessionSender {
    /// Private constructor — callable ONLY inside `session::nanocore_session::admit_connected_session`.
    fn new(
        sender: h2::client::SendRequest<Bytes>,
        liveness_state: Arc<AtomicU64>,
        epoch_cancel: EpochCancelToken,
    ) -> Self {
        Self {
            sender,
            liveness_state,
            epoch_cancel,
        }
    }

    /// Returns `true` once the owning session generation's single atomic state word is `LIVENESS_ENDED`
    /// OR the owning Epoch's member-failure token has invalidated (R2-4 CR2 Rule 7).
    pub fn is_closed(&self) -> bool {
        self.liveness_state.load(Ordering::SeqCst) == LIVENESS_ENDED
            || self.epoch_cancel.is_invalidated()
    }

    /// Admits one outer H2 request ONLY while the owning session generation is live (R2-4 C2).
    /// Re-checks liveness after H2 stream capacity becomes ready and before headers are sent;
    /// raw `h2::client::SendRequest` never escapes `session::nanocore_session`.
    async fn send_request_if_live(
        &self,
        request: Request<()>,
        end_of_stream: bool,
    ) -> Result<(h2::client::ResponseFuture, h2::SendStream<Bytes>), &'static str> {
        if self.is_closed() {
            return Err("outer session closed");
        }
        let mut ready = self
            .sender
            .clone()
            .ready()
            .await
            .map_err(|_| "outer session connection closed")?;
        if self.is_closed() {
            return Err("outer session closed");
        }
        ready
            .send_request(request, end_of_stream)
            .map_err(|_| "outer session send failed")
    }

    /// Binds `route_projection` ONLY while this session sender's monotonic liveness latch is open
    /// (R2-4 P3 / C2 / CR2 Rule 7). Raw `h2::client::SendRequest` never leaves `session::nanocore_session`.
    pub fn bind_route(
        &self,
        generation: u64,
        authority: &str,
        route_projection: &OuterRouteProjection,
    ) -> bool {
        if self.is_closed() {
            return false;
        }
        let sender = self.clone();
        route_projection.bind_transport(
            generation,
            authority,
            Arc::clone(&self.liveness_state),
            self.epoch_cancel.clone(),
            move |request, end_of_stream| {
                let sender = sender.clone();
                async move { sender.send_request_if_live(request, end_of_stream).await }
            },
        )
    }
}

/// Sealed publish transition module (R2-4 CR2 Rule 7): `try_publish` is private to this module
/// so `EstablishedOuterSession::admit_connected_session` is its SOLE caller.
mod session_publish_gate {
    use std::sync::atomic::Ordering;

    use super::{
        EstablishedOuterSession, LIVENESS_ENDED, LIVENESS_OPEN, OuterSessionFailure,
        SessionLiveness, SessionSender, member_failure_terminal,
    };
    use crate::epoch_runtime::MemberFailureSignal;

    /// Atomic `Open -> Published(generation)` transition on the EXACT same `AtomicU64` state
    /// that end writes (`LIVENESS_ENDED`). Returns `true` ONLY if this attempt was open and
    /// un-invalidated.
    fn try_publish(liveness: &SessionLiveness, attempt_id: u64, generation: u64) -> bool {
        if attempt_id != liveness.attempt_id() || generation == 0 || generation == LIVENESS_ENDED {
            return false;
        }
        if liveness.inner.epoch_cancel.is_invalidated() {
            liveness.trip(member_failure_terminal(Some(generation)));
            return false;
        }
        liveness
            .inner
            .state
            .compare_exchange(
                LIVENESS_OPEN,
                generation,
                Ordering::SeqCst,
                Ordering::SeqCst,
            )
            .is_ok()
    }

    impl EstablishedOuterSession {
        /// Single sealed admission gate (R2-4 P3 / C1 / C2 / CR2 Rule 7): checks `member_failure`,
        /// executes atomic `try_publish(attempt_id, generation)` on the same latch state end
        /// writes, emits `ControlEvent::SessionConnected` ONLY if `try_publish` returns `true`,
        /// marks the attempt admitted, and mints `SessionSender` via its private constructor.
        pub fn admit_connected_session(
            &self,
            control: &mut crate::exec_core::HostControl,
            member_failure: &MemberFailureSignal,
            physical_epoch: String,
            receipt_store_id: String,
            now: std::time::Instant,
        ) -> Result<(SessionSender, Vec<crate::exec_core::ControlAction>), OuterSessionFailure>
        {
            if member_failure.is_failed() {
                let failure = member_failure_terminal(Some(self.generation));
                self.liveness.trip(failure.clone());
                return Err(failure);
            }
            #[cfg(test)]
            let cr2_key = super::cr2::cr2_id(&self.liveness.state_word());
            #[cfg(test)]
            super::cr2::cr2_hit_sync(cr2_key, 7, false);
            if !try_publish(&self.liveness, self.liveness.attempt_id(), self.generation) {
                let failure = self
                    .liveness
                    .closed_failure(self.generation)
                    .unwrap_or_else(|| {
                        OuterSessionFailure::reconnect(
                            super::OuterSessionStage::Connect,
                            super::OuterSessionOperation::None,
                            None,
                            "outer-session physical connection closed",
                            Some(self.generation),
                        )
                    });
                return Err(failure.with_reconnect_after(Some(self.generation)));
            }
            self.admitted.store(true, Ordering::Release);
            #[cfg(test)]
            crate::exec_core::test_points::record_session_connected_generation(self.generation);
            let connect_actions = control.step(
                crate::exec_core::ControlEvent::SessionConnected {
                    physical_epoch,
                    connection_generation: self.generation,
                    receipt_store_id,
                },
                now,
            );
            #[cfg(test)]
            super::cr2::cr2_hit_sync(cr2_key, 7, true);
            let sender = SessionSender::new(
                self.sender.clone(),
                self.liveness.state_word(),
                self.liveness.epoch_cancel(),
            );
            Ok((sender, connect_actions))
        }
    }
}

pub type ExchangeResult = Result<(crate::contract::HostDesiredSet, String), OuterSessionFailure>;
pub type SpawnedExchange = (
    tokio::sync::oneshot::Receiver<(u64, ExchangeResult)>,
    tokio::task::AbortHandle,
);

impl EstablishedOuterSession {
    /// Returns `true` once this session generation has ended for any cause.
    pub fn is_closed(&self) -> bool {
        self.liveness.is_closed()
    }

    /// Returns the monotonic liveness latch for this established session.
    pub fn liveness(&self) -> SessionLiveness {
        self.liveness.clone()
    }

    /// Awaits closure on the lock-free monotonic `SessionLiveness` watch (R2-4 P1 / P3).
    pub async fn wait_closed(&self) -> OuterSessionFailure {
        self.liveness.wait_closed(self.generation).await
    }

    /// Spawns `"session.exchange"` through the ONE Rule 2 guarded helper, tripping this session's
    /// liveness latch on Err (including HTTP 503), panic, or drop strictly BEFORE releasing the
    /// result.
    pub fn spawn_exchange(
        &self,
        member_failure: MemberFailureSignal,
        authority: String,
        sender: SessionSender,
        inventory: crate::contract::HostObjectInventory,
    ) -> SpawnedExchange {
        let generation = self.generation;
        let (ex_tx, ex_rx) = tokio::sync::oneshot::channel();
        let handle = spawn_guarded_attempt_task(
            "session.exchange",
            self.liveness.clone(),
            AttemptTaskTripPolicy::OnErrorOrAbort {
                invalidate_epoch: false,
            },
            move || {
                OuterSessionFailure::reconnect(
                    OuterSessionStage::Poll,
                    OuterSessionOperation::None,
                    None,
                    "outer-session exchange task closed without result",
                    Some(generation),
                )
            },
            move |res| match res {
                Err(err) => err.clone().with_reconnect_after(Some(generation)),
                Ok(_) => OuterSessionFailure::reconnect(
                    OuterSessionStage::Poll,
                    OuterSessionOperation::None,
                    None,
                    "outer-session exchange ended",
                    Some(generation),
                ),
            },
            || {},
            async move {
                #[cfg(test)]
                crate::exec_core::test_points::record_exchange_task_id();
                scope_member_failure(
                    member_failure,
                    Box::pin(EstablishedOuterSession::exchange_objects(
                        &authority, &sender, &inventory,
                    )),
                )
                .await
            },
            move |res| {
                let _ = ex_tx.send((generation, res));
            },
            || async {},
        );
        (ex_rx, handle.abort_handle())
    }

    /// Spawns `"commit-readiness"` through the ONE Rule 2 `spawn_guarded_attempt_task` helper
    /// (executing the blocking closure via `spawn_epoch_blocking`), tripping this session's
    /// liveness latch on Err, panic, or drop strictly BEFORE releasing the result.
    pub fn spawn_commit_readiness<E, F>(
        &self,
        work: F,
    ) -> tokio::sync::oneshot::Receiver<Result<(), (OuterSessionFailure, E)>>
    where
        E: Send + 'static,
        F: FnOnce() -> Result<(), (OuterSessionFailure, E)> + Send + 'static,
    {
        let generation = self.generation;
        let (tx, rx) = tokio::sync::oneshot::channel();
        let _handle = spawn_guarded_attempt_task(
            "session.commit_readiness",
            self.liveness.clone(),
            AttemptTaskTripPolicy::OnErrorOrAbort {
                invalidate_epoch: false,
            },
            move || {
                OuterSessionFailure::terminal(
                    OuterSessionStage::Readiness,
                    OuterSessionOperation::None,
                    None,
                    "readiness commit task dropped",
                )
                .with_reconnect_after(Some(generation))
            },
            move |res: &Result<(), Option<(OuterSessionFailure, E)>>| match res {
                Err(Some((err, _))) => err.clone().with_reconnect_after(Some(generation)),
                Err(None) => OuterSessionFailure::terminal(
                    OuterSessionStage::Readiness,
                    OuterSessionOperation::None,
                    None,
                    "readiness commit task dropped",
                )
                .with_reconnect_after(Some(generation)),
                Ok(()) => OuterSessionFailure::reconnect(
                    OuterSessionStage::Readiness,
                    OuterSessionOperation::None,
                    None,
                    "readiness commit ended",
                    Some(generation),
                ),
            },
            || {},
            async move {
                match crate::exec_core::AttemptRuntime::spawn_epoch_blocking(
                    "commit-readiness",
                    work,
                )
                .await
                {
                    Ok(Ok(())) => Ok(()),
                    Ok(Err(err_with_proof)) => Err(Some(err_with_proof)),
                    Err(_) => Err(None),
                }
            },
            move |res| match res {
                Ok(()) => {
                    let _ = tx.send(Ok(()));
                }
                Err(Some(err_with_proof)) => {
                    let _ = tx.send(Err(err_with_proof));
                }
                Err(None) => {
                    // Blocking task panicked/dropped: drop `tx` unsent so driver observes TaskDropped.
                    drop(tx);
                }
            },
            || async {},
        );
        rx
    }

    /// Explicitly trips the latch and stops the HTTP/2 connection driver.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn close(self) {
        self.liveness.trip(OuterSessionFailure::reconnect(
            OuterSessionStage::Connect,
            OuterSessionOperation::None,
            None,
            "outer-session closed locally",
            Some(self.generation),
        ));
        self.connection_abort.abort();
    }
}

/// Unpacked readiness inputs for `EstablishedOuterSession::establish` supporting both the
/// production `EstablishAttemptContext` (R2-4 CR2 Rules 1 & 5) and standalone test callers.
pub struct EstablishReadinessParts<S1, S2, R> {
    attempt: Option<EstablishAttemptContext>,
    physical_epoch: S1,
    receipt_store_id: S2,
    startup_deadline: tokio::time::Instant,
    inspection: Option<Arc<crate::observe::InspectionState>>,
    readiness_gate: R,
}

pub trait IntoEstablishReadiness {
    type EpochStr: AsRef<str>;
    type StoreStr: AsRef<str>;
    type Gate: FnOnce() -> Result<Option<tokio::time::Instant>, OuterSessionFailure>;
    fn into_parts(self) -> EstablishReadinessParts<Self::EpochStr, Self::StoreStr, Self::Gate>;
}

impl<S1, S2, R> IntoEstablishReadiness
    for (
        S1,
        S2,
        tokio::time::Instant,
        Option<Arc<crate::observe::InspectionState>>,
        R,
    )
where
    S1: AsRef<str>,
    S2: AsRef<str>,
    R: FnOnce() -> Result<Option<tokio::time::Instant>, OuterSessionFailure>,
{
    type EpochStr = S1;
    type StoreStr = S2;
    type Gate = R;

    fn into_parts(self) -> EstablishReadinessParts<S1, S2, R> {
        EstablishReadinessParts {
            attempt: None,
            physical_epoch: self.0,
            receipt_store_id: self.1,
            startup_deadline: self.2,
            inspection: self.3,
            readiness_gate: self.4,
        }
    }
}

impl<S1, S2, R> IntoEstablishReadiness
    for (
        EstablishAttemptContext,
        S1,
        S2,
        tokio::time::Instant,
        Option<Arc<crate::observe::InspectionState>>,
        R,
    )
where
    S1: AsRef<str>,
    S2: AsRef<str>,
    R: FnOnce() -> Result<Option<tokio::time::Instant>, OuterSessionFailure>,
{
    type EpochStr = S1;
    type StoreStr = S2;
    type Gate = R;

    fn into_parts(self) -> EstablishReadinessParts<S1, S2, R> {
        EstablishReadinessParts {
            attempt: Some(self.0),
            physical_epoch: self.1,
            receipt_store_id: self.2,
            startup_deadline: self.3,
            inspection: self.4,
            readiness_gate: self.5,
        }
    }
}

/// Completes HTTP/2 handshake, admission, and readiness acknowledgement without borrowing the
/// caller's control loop, returning an `EstablishedOuterSession` (H-P6).
pub async fn establish_outer_session<IO, R>(
    io: IO,
    authority: &str,
    context: &CredentialSelectionContext,
    presentation: &CredentialPresentationOutcome,
    reconnect_after: Option<u64>,
    readiness: (
        &str,
        &str,
        tokio::time::Instant,
        Option<Arc<crate::observe::InspectionState>>,
        R,
    ),
) -> Result<EstablishedOuterSession, OuterSessionFailure>
where
    IO: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    R: FnOnce() -> Result<Option<tokio::time::Instant>, OuterSessionFailure>,
{
    establish_outer_session_with_parts(
        io,
        authority,
        context,
        presentation,
        reconnect_after,
        readiness.into_parts(),
    )
    .await
}

struct EstablishScopeGuard {
    liveness: SessionLiveness,
    h2_driver_abort: Arc<OnceLock<tokio::task::AbortHandle>>,
    reconnect_after: Option<u64>,
    admitted_generation: Arc<AtomicU64>,
    completed: bool,
}

impl EstablishScopeGuard {
    /// Trips `SessionLiveness` with the exact returned failure class and aborts the pre-admission
    /// H2 driver, disarming the generic no-result reconnect drop fallback (R2-4 CR2 Rule 4).
    fn fail_with(&mut self, failure: OuterSessionFailure) {
        self.completed = true;
        self.liveness.trip(failure);
        if let Some(abort) = self.h2_driver_abort.get() {
            abort.abort();
        }
    }
}

impl Drop for EstablishScopeGuard {
    fn drop(&mut self) {
        if !self.completed {
            let generation = self.admitted_generation.load(Ordering::Acquire);
            let reconnect = (generation != 0)
                .then_some(generation)
                .or(self.reconnect_after);
            self.liveness.trip(OuterSessionFailure::reconnect(
                OuterSessionStage::Connect,
                OuterSessionOperation::None,
                None,
                "outer-session establish aborted",
                reconnect,
            ));
            if let Some(abort) = self.h2_driver_abort.get() {
                abort.abort();
            }
        }
    }
}

async fn establish_outer_session_with_parts<IO, S1, S2, R>(
    io: IO,
    authority: &str,
    context: &CredentialSelectionContext,
    presentation: &CredentialPresentationOutcome,
    reconnect_after: Option<u64>,
    parts: EstablishReadinessParts<S1, S2, R>,
) -> Result<EstablishedOuterSession, OuterSessionFailure>
where
    IO: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    S1: AsRef<str>,
    S2: AsRef<str>,
    R: FnOnce() -> Result<Option<tokio::time::Instant>, OuterSessionFailure>,
{
    let EstablishReadinessParts {
        attempt,
        physical_epoch,
        receipt_store_id,
        startup_deadline,
        inspection,
        readiness_gate,
    } = parts;
    let physical_epoch = physical_epoch.as_ref();
    let receipt_store_id = receipt_store_id.as_ref();
    let (liveness, _inspection_lifetime, admitted, h2_driver_abort, readiness_recorder) =
        match attempt {
            Some(ctx) => {
                let obs = inspection.as_ref().map(|state| {
                    Arc::new(
                        crate::observe::ConnectionObservation::new_with_liveness_state(
                            Arc::clone(state),
                            ctx.liveness.state_word(),
                        ),
                    )
                });
                (
                    ctx.liveness,
                    obs,
                    ctx.admitted,
                    ctx.h2_driver_abort,
                    ctx.readiness_recorder,
                )
            }
            None => {
                let liveness = SessionLiveness::new_standalone();
                let obs = inspection.as_ref().map(|state| {
                    Arc::new(
                        crate::observe::ConnectionObservation::new_with_liveness_state(
                            Arc::clone(state),
                            liveness.state_word(),
                        ),
                    )
                });
                (
                    liveness,
                    obs,
                    Arc::new(AtomicBool::new(false)),
                    Arc::new(OnceLock::new()),
                    None,
                )
            }
        };
    if !crate::contract::Contract::is_physical_epoch(physical_epoch) || !crate::contract::Contract::hex_id(receipt_store_id) {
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
        Some(crate::observe::ReadinessInventory {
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
        .initial_connection_window_size(crate::contract::Contract::CONNECTION_RECEIVE_WINDOW_BYTES as u32)
        .initial_window_size(crate::contract::Contract::PER_STREAM_RECEIVE_WINDOW_BYTES as u32)
        .max_send_buffer_size(crate::contract::Contract::PER_STREAM_RECEIVE_WINDOW_BYTES)
        .max_concurrent_streams(crate::contract::Contract::OUTER_MAX_CONCURRENT_STREAMS);
    let startup_ctx = ExecDeadline::from_std_deadline(startup_deadline.into_std());
    let handshake = async {
        startup_ctx
            .run_cancellable(builder.handshake(io))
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
    #[cfg(test)]
    let cr2_key = cr2::cr2_id(&liveness.state_word());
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
                    crate::contract::Contract::NANOHOST_TRANSPORT_REVISION_HEADER,
                    crate::contract::Contract::NANOHOST_TRANSPORT_REVISION.trim(),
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
            #[cfg(test)]
            cr2::cr2_hit(cr2_key, 2, false).await;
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
            #[cfg(test)]
            cr2::cr2_hit(cr2_key, 2, true).await;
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
            #[cfg(test)]
            cr2::cr2_hit(cr2_key, 3, false).await;
            let response = response.await.map_err(|_| {
                OuterSessionFailure::reconnect(
                    OuterSessionStage::Admission,
                    OuterSessionOperation::None,
                    None,
                    "outer-session admission response failed",
                    reconnect_after,
                )
            })?;
            #[cfg(test)]
            cr2::cr2_hit(cr2_key, 3, true).await;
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
                            > crate::contract::Contract::NANOHOST_CONTROL_IN_FLIGHT_BYTES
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
            if required_header(response.headers(), crate::contract::Contract::NANOHOST_TRANSPORT_REVISION_HEADER).ok()
                != Some(crate::contract::Contract::NANOHOST_TRANSPORT_REVISION.trim())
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
                    > crate::contract::Contract::NANOHOST_CONTROL_IN_FLIGHT_BYTES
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
                #[cfg(test)]
                crate::exec_core::test_points::hit_readiness_before_send_async().await;
                #[cfg(test)]
                cr2::cr2_hit(cr2_key, 4, false).await;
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
                #[cfg(test)]
                cr2::cr2_hit(cr2_key, 4, true).await;
                request_body.send_data(readiness_body, true).map_err(|_| {
                    OuterSessionFailure::reconnect(
                        OuterSessionStage::Readiness,
                        OuterSessionOperation::None,
                        None,
                        "outer-session physical connection closed",
                        Some(connection_generation),
                    )
                })?;
                #[cfg(test)]
                cr2::cr2_hit(cr2_key, 5, false).await;
                let response = response.await.map_err(|_| {
                    OuterSessionFailure::reconnect(
                        OuterSessionStage::Readiness,
                        OuterSessionOperation::None,
                        None,
                        "outer-session physical connection closed",
                        Some(connection_generation),
                    )
                })?;
                #[cfg(test)]
                cr2::cr2_hit(cr2_key, 5, true).await;
                let status = response.status();
                if status != StatusCode::NO_CONTENT {
                    return Err(OuterSessionFailure::terminal(
                        OuterSessionStage::Readiness,
                        OuterSessionOperation::None,
                        Some(status.as_u16()),
                        "outer-session readiness rejected",
                    )
                    .with_reconnect_after(Some(connection_generation)));
                }
                let mut response_body = response.into_body();
                // R2-4 CR2 Rule 5: `VerifiedReadinessAck` is constructible ONLY after `204` and
                // empty body EOF, and consumed immediately (zero `.await`s) by move-only
                // `ReadinessAckRecorder::record`. 503/other status/reset/no reply mint nothing.
                let verified_ack = readiness_ack::verify_empty_204_body(
                    status,
                    &mut response_body,
                    connection_generation,
                )
                .await?;
                #[cfg(test)]
                cr2::cr2_hit_sync(cr2_key, 6, false);
                if let Some(recorder) = readiness_recorder {
                    recorder.record(verified_ack);
                }
                #[cfg(test)]
                cr2::cr2_hit_sync(cr2_key, 6, true);
                if readiness_deadline.is_some_and(|deadline| tokio::time::Instant::now() > deadline)
                {
                    return Err(hard_bound_failure());
                }
                Ok(())
            };
            if let Some(deadline) = readiness_deadline {
                let readiness_ctx = ExecDeadline::from_std_deadline(deadline.into_std());
                readiness_ctx
                    .run_cancellable(readiness_exchange)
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
            inspection.record_admission(
                &context.identity_id,
                &context.deployment_id,
                connection_generation,
            );
        }
        let _ = startup_ready.send(());
        Ok((
            connection_generation,
            sender,
            _admission_request,
            _admission_response,
            _inspection_lifetime,
        ))
    };
    let mut scope_guard = EstablishScopeGuard {
        liveness: liveness.clone(),
        h2_driver_abort: Arc::clone(&h2_driver_abort),
        reconnect_after,
        admitted_generation: Arc::clone(&admitted_generation),
        completed: false,
    };
    let driver_gen_drop = Arc::clone(&admitted_generation);
    let driver_gen_finish = Arc::clone(&admitted_generation);
    #[cfg(test)]
    cr2::cr2_hit(cr2_key, 0, false).await;
    let mut connection = spawn_guarded_attempt_task(
        "nanocore-h2-driver",
        liveness.clone(),
        AttemptTaskTripPolicy::AlwaysReconnect,
        move || {
            let generation = driver_gen_drop.load(Ordering::Acquire);
            OuterSessionFailure::reconnect(
                OuterSessionStage::Connect,
                OuterSessionOperation::None,
                None,
                "outer-session physical connection closed",
                (generation != 0).then_some(generation).or(reconnect_after),
            )
        },
        move |_| {
            let generation = driver_gen_finish.load(Ordering::Acquire);
            OuterSessionFailure::reconnect(
                OuterSessionStage::Connect,
                OuterSessionOperation::None,
                None,
                "outer-session physical connection closed",
                (generation != 0).then_some(generation).or(reconnect_after),
            )
        },
        || {
            #[cfg(test)]
            crate::exec_core::test_points::record_h2_driver_exit();
            #[cfg(test)]
            crate::exec_core::test_points::record_outer_session_close_sent();
            enqueue_diagnostic_line(
                "nanohost physical connection ended: source=driver_task outcome=aborted initiator=local reason=none io=none"
                    .to_owned(),
            );
        },
        async move {
            let result = connection.await;
            #[cfg(test)]
            cr2::cr2_detect(cr2_key);
            result
        },
        move |result| {
            #[cfg(test)]
            crate::exec_core::test_points::record_h2_driver_exit();
            #[cfg(test)]
            crate::exec_core::test_points::record_outer_session_close_sent();
            enqueue_diagnostic_line(format_h2_driver_close(&result));
        },
        || async {},
    );
    #[cfg(test)]
    cr2::cr2_hit(cr2_key, 0, true).await;
    let connection_abort = connection.abort_handle();
    let _ = h2_driver_abort.set(connection_abort.clone());
    if liveness.is_closed() && !admitted.load(Ordering::Acquire) {
        connection_abort.abort();
    }
    tokio::pin!(exchange);
    let startup_timeout = async {
        if matches!(
            startup_ctx.run_cancellable(startup_observation).await,
            Ok(Ok(()))
        ) {
            std::future::pending::<()>().await;
        }
    };
    let outcome = tokio::select! {
        biased;
        result = &mut exchange => result,
        () = startup_timeout => {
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
                enqueue_diagnostic_line(format!(
                    "nanohost physical connection ended: source=driver_task outcome={outcome} initiator=local reason=none io=none"
                ));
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
    };
    let (
        generation,
        sender,
        admission_request,
        admission_response,
        inspection_lifetime,
    ) = match outcome {
        Ok(parts) => {
            scope_guard.completed = true;
            parts
        }
        Err(err) => {
            scope_guard.fail_with(err.clone());
            return Err(err);
        }
    };
    Ok(EstablishedOuterSession {
        generation,
        sender,
        _admission_request: admission_request,
        _admission_response: admission_response,
        _inspection_lifetime: inspection_lifetime,
        connection_abort,
        liveness,
        admitted,
    })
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
#[cfg(test)]
async fn run_outer_session<IO, R, D, F>(
    io: IO,
    authority: &str,
    context: &CredentialSelectionContext,
    presentation: &CredentialPresentationOutcome,
    reconnect_after: Option<u64>,
    readiness: (
        &str,
        &str,
        tokio::time::Instant,
        Option<Arc<crate::observe::InspectionState>>,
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
    let established =
        establish_outer_session(io, authority, context, presentation, reconnect_after, readiness)
            .await?;
    let generation = established.generation;
    let sender = established.sender.clone();
    let dispatch_fut = dispatch(generation, sender);
    tokio::pin!(dispatch_fut);
    let out = tokio::select! {
        biased;
        result = &mut dispatch_fut => {
            result.map_err(|mut failure| {
                if reconnect_after.is_some()
                    && failure.disposition == OuterSessionDisposition::Reconnect
                    && failure.reason == FIRST_EFFECT_POLL_RESPONSE_LOST
                {
                    failure.disposition = OuterSessionDisposition::Terminal;
                }
                failure.with_reconnect_after(Some(generation))
            })?;
            Ok(generation)
        }
        closed = established.wait_closed() => Err(closed),
    };
    established.close();
    out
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
async fn poll_effect_command(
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
    let deadline = tokio::time::Instant::now() + crate::contract::Contract::OUTER_SESSION_RECONNECT_DELAY;
    let retry_ctx = ExecDeadline::from_std_deadline(deadline.into_std());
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
        let retry_at = tokio::time::Instant::now() + crate::contract::EFFECT_POLL_IDLE_DELAY;
        if retry_at >= deadline {
            break;
        }
        if retry_ctx
            .sleep_bounded(crate::contract::EFFECT_POLL_IDLE_DELAY)
            .await
            .is_err()
        {
            break;
        }
        if tokio::time::Instant::now() >= deadline {
            break;
        }
        polled = match retry_ctx
            .run_cancellable(poll_effect_command_once(
                authority,
                sender,
                original_cursor,
                live_bridge,
                staging_root,
                deadline,
            ))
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
        crate::durable_store::CollectCommand::validate(&body)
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
pub(super) async fn exchange_objects_inner(
    authority: &str,
    sender: &SessionSender,
    inventory: &crate::contract::HostObjectInventory,
) -> Result<(crate::contract::HostDesiredSet, String), OuterSessionFailure> {
    let body_value = serde_json::to_value(inventory).map_err(|_| {
        OuterSessionFailure::terminal(
            OuterSessionStage::Poll,
            OuterSessionOperation::None,
            None,
            "object exchange inventory serialization invalid",
        )
    })?;
    let body_text = crate::contract::Contract::canonical_json_string(&body_value);
    if body_text.len() > crate::contract::Contract::MAX_SNAPSHOT_BYTES {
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
    let (response, mut request_body) =
        sender.send_request_if_live(request, false).await.map_err(|_| {
            OuterSessionFailure::reconnect(
                OuterSessionStage::Poll,
                OuterSessionOperation::None,
                None,
                "object exchange connection closed",
                None,
            )
        })?;
    #[cfg(test)]
    let cr2_key = cr2::cr2_id(&sender.liveness_state);
    #[cfg(test)]
    cr2::cr2_hit(cr2_key, 8, false).await;
    OuterRouteProjection::send_h2_bytes(&mut request_body, Bytes::from(body_text), true)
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
    #[cfg(test)]
    cr2::cr2_hit(cr2_key, 8, true).await;
    #[cfg(all(test, target_os = "linux"))]
    crate::exec_core::test_points::note_poll_send();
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
        if bytes.len() + chunk.len() > crate::contract::Contract::MAX_SNAPSHOT_BYTES {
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
    let canonical_bytes = crate::contract::Contract::canonical_json_string(&raw_value);
    let desired: crate::contract::HostDesiredSet =
        serde_json::from_value(raw_value).map_err(|_| {
            OuterSessionFailure::terminal(
                OuterSessionStage::Poll,
                OuterSessionOperation::None,
                Some(status.as_u16()),
                "object exchange desired schema invalid",
            )
        })?;
    // R2-1 B2: Sandbox object.id MUST equal spec.incarnationId at decode (matching Core A3-a).
    for entry in &desired.objects {
        if entry.kind == crate::contract::HostObjectKind::Sandbox
            && let Ok(spec) = crate::contract::Contract::parse_sandbox_spec(&entry.spec)
            && spec.incarnation_id != entry.id
        {
            return Err(OuterSessionFailure::terminal(
                OuterSessionStage::Poll,
                OuterSessionOperation::None,
                Some(status.as_u16()),
                "object exchange sandbox id mismatch",
            ));
        }
    }
    Ok((desired, canonical_bytes))
}

/// Fetches and completely verifies one active `image.build` object's Dockerfile bytes under `ExecCtx` (D5 / R2-4 C2).
pub async fn fetch_object_build_input_with_ctx(
    ctx: &ExecCtx,
    authority: &str,
    sender: &SessionSender,
    object_id: &str,
    expected_digest: &str,
    expected_byte_length: u64,
) -> Result<String, &'static str> {
    ctx.run_cancellable(fetch_object_build_input(
        authority,
        sender,
        object_id,
        expected_digest,
        expected_byte_length,
    ))
    .await
    .map_err(|_| "image.build input aborted")?
}

/// Fetches and completely verifies one active `image.build` object's Dockerfile bytes under the
/// object-addressed byte route `POST /api/nanohost/transport/objects/bytes/build-input`.
async fn fetch_object_build_input(
    authority: &str,
    sender: &SessionSender,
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
    #[cfg(test)]
    crate::exec_core::test_points::hit_build_input_before_send_async().await;
    let (response, mut request_body) = sender
        .send_request_if_live(request, false)
        .await
        .map_err(|_| "image.build input connection closed")?;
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

/// Fetches and completely verifies one active `transfer.import` payload under `ExecCtx` (D5 / R2-4 C2).
pub async fn fetch_transfer_import_bytes_with_ctx(
    ctx: &ExecCtx,
    authority: &str,
    sender: &SessionSender,
    object_id: &str,
    staging_root: &std::path::Path,
    seal_on_complete: bool,
) -> Result<(RawImportEntry, Option<serde_json::Value>), &'static str> {
    ctx.run_cancellable(fetch_transfer_import_bytes_inner(
        Some(ctx),
        authority,
        sender,
        object_id,
        staging_root,
        seal_on_complete,
    ))
    .await
    .map_err(|_| "transfer.import aborted")?
}

/// Fetches and completely verifies one active `transfer.import` object's payload and optional
/// provider-binding prefix under `POST /api/nanohost/transport/objects/bytes/import` (R6).
#[cfg(test)]
async fn fetch_transfer_import_bytes(
    authority: &str,
    sender: &SessionSender,
    object_id: &str,
    staging_root: &std::path::Path,
    seal_on_complete: bool,
) -> Result<(RawImportEntry, Option<serde_json::Value>), &'static str> {
    fetch_transfer_import_bytes_inner(
        None,
        authority,
        sender,
        object_id,
        staging_root,
        seal_on_complete,
    )
    .await
}

pub(super) async fn fetch_transfer_import_bytes_inner(
    ctx: Option<&ExecCtx>,
    authority: &str,
    sender: &SessionSender,
    object_id: &str,
    staging_root: &std::path::Path,
    seal_on_complete: bool,
) -> Result<(RawImportEntry, Option<serde_json::Value>), &'static str> {
    if let Some(ctx) = ctx
        && ctx.check().is_err()
    {
        return Err("transfer.import aborted");
    }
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
    let (response, mut request_body) = sender
        .send_request_if_live(request, false)
        .await
        .map_err(|_| "transfer.import connection closed")?;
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
        .filter(|value| crate::contract::Contract::canonical_v7(value, "sbxi_"))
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
            crate::exec_core::ImportEntry::Directory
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
                                crate::contract::Contract::FILE_BYTES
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
            let mut provider_metadata =
                crate::exec_core::ScrubbedBytes::with_capacity(provider_metadata_length);
            let mut response_body = response.into_body();
            let is_secret_slot = matches!(
                slot.as_str(),
                "runtime-credential" | "runtime-credential-replace"
            );
            let file = if let Some(exec_ctx) = ctx
                && is_secret_slot
            {
                // U7: allocate the lock-free revocable RAM `MaterialUnit` BEFORE reading the
                // first H2 body byte — zero memfd copy and zero shared control mutex.
                let expected_len = usize::try_from(byte_length)
                    .map_err(|_| "transfer.import byte length invalid")?;
                let scope = crate::exec_core::MaterialRevocationScope::from_flags(
                    exec_ctx.epoch_material_revoked_flag(),
                    exec_ctx.attempt_material_revoked_flag(),
                    Arc::new(std::sync::atomic::AtomicBool::new(false)),
                );
                let unit =
                    crate::exec_core::MaterialUnit::new(scope, expected_len, "h2-import-chunk");
                let mut hash = Sha256::new();
                let mut observed = 0_u64;
                let mut first_chunk_hit = false;
                while let Some(chunk) = response_body.data().await {
                    if unit.is_revoked() || exec_ctx.check().is_err() {
                        unit.scrub_now();
                        return Err("transfer.import aborted");
                    }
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
                        unit.scrub_now();
                        return Err("transfer.import body exceeded declared length");
                    }
                    for consumed in material.chunks(FILE_DATA_APPLICATION_CHUNK_BYTES) {
                        if unit.write_chunk(consumed).is_err() {
                            unit.scrub_now();
                            return Err("transfer.import aborted");
                        }
                        hash.update(consumed);
                        observed += consumed.len() as u64;
                        response_body
                            .flow_control()
                            .release_capacity(consumed.len())
                            .map_err(|_| "transfer.import flow control failed")?;
                    }
                    if !first_chunk_hit && !material.is_empty() {
                        first_chunk_hit = true;
                        #[cfg(test)]
                        crate::exec_core::test_points::hit_material_first_chunk_async().await;
                        if unit.is_revoked() || exec_ctx.check().is_err() {
                            unit.scrub_now();
                            return Err("transfer.import aborted");
                        }
                    }
                }
                if provider_metadata.len() != provider_metadata_length {
                    unit.scrub_now();
                    return Err("transfer.import provider metadata truncated");
                }
                if provider_metadata_length > 0 {
                    let metadata: serde_json::Value =
                        serde_json::from_slice(provider_metadata.as_slice())
                            .map_err(|_| "transfer.import provider metadata invalid")?;
                    crate::contract::Contract::prepare_static_binding(&metadata)
                        .map_err(|_| "transfer.import provider intent invalid")?;
                    provider_binding = Some(metadata);
                }
                let actual_digest = format!("sha256:{:x}", hash.finalize());
                if observed != byte_length || actual_digest != sha256 {
                    unit.scrub_now();
                    return Err("transfer.import body digest or length mismatch");
                }
                let secret = unit
                    .into_secret_buf()
                    .map_err(|_| "transfer.import aborted")?;
                crate::exec_core::VerifiedFile::from_secret(secret, sha256, byte_length)
            } else {
                let mut stage = if is_secret_slot {
                    crate::exec_core::FileStage::create_memory(byte_length)
                } else {
                    crate::exec_core::FileStage::create(staging_root, byte_length, byte_length)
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
                    let metadata: serde_json::Value =
                        serde_json::from_slice(provider_metadata.as_slice())
                            .map_err(|_| "transfer.import provider metadata invalid")?;
                    crate::contract::Contract::prepare_static_binding(&metadata)
                        .map_err(|_| "transfer.import provider intent invalid")?;
                    provider_binding = Some(metadata);
                }
                if seal_on_complete {
                    stage.complete(Some((byte_length, &sha256)))
                } else {
                    stage.complete_unsealed(Some((byte_length, &sha256)))
                }
                .map_err(|_| "transfer.import body digest or length mismatch")?
            };
            crate::exec_core::ImportEntry::File { executable, file }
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

/// Streams one exported file payload under `ExecCtx` (D5 / R2-4 C2).
pub async fn upload_transfer_export_bytes_with_ctx(
    ctx: &ExecCtx,
    authority: &str,
    sender: &SessionSender,
    object_id: &str,
    max_byte_length: u64,
    result: &RetainedExportResult,
) -> Result<(), &'static str> {
    ctx.run_cancellable(upload_transfer_export_bytes(
        authority,
        sender,
        object_id,
        max_byte_length,
        result,
    ))
    .await
    .map_err(|_| "transfer.export aborted")?
}

/// Streams one exported file payload under `POST /api/nanohost/transport/objects/bytes/export`.
async fn upload_transfer_export_bytes(
    authority: &str,
    sender: &SessionSender,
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
    let (response, mut request_body) = sender
        .send_request_if_live(request, false)
        .await
        .map_err(|_| "transfer.export connection closed")?;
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

/// Fetches ephemeral runtime-env check values under `ExecCtx` (D5 / R2-4 C2).
pub async fn fetch_transfer_collect_checks_with_ctx(
    ctx: &ExecCtx,
    authority: &str,
    sender: &SessionSender,
    object_id: &str,
) -> Result<serde_json::Value, &'static str> {
    ctx.run_cancellable(fetch_transfer_collect_checks(authority, sender, object_id))
        .await
        .map_err(|_| "transfer.collect checks aborted")?
}

/// Fetches ephemeral runtime-env check values under `POST /api/nanohost/transport/objects/bytes/collect-checks` (R6).
async fn fetch_transfer_collect_checks(
    authority: &str,
    sender: &SessionSender,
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
    let (response, mut request_body) = sender
        .send_request_if_live(request, false)
        .await
        .map_err(|_| "transfer.collect checks connection closed")?;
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

/// Streams a workspace collection candidate archive bounded solely by `ExecCtx` (D5 / R2-4 C2).
pub async fn upload_transfer_collect_candidate_with_ctx(
    ctx: &ExecCtx,
    authority: &str,
    sender: &SessionSender,
    object_id: &str,
    result: &crate::durable_store::WorkspaceCollectDelivery,
) -> Result<(), &'static str> {
    upload_transfer_collect_candidate_inner(
        ctx.as_deadline(),
        authority,
        sender,
        object_id,
        result,
    )
    .await
}

/// Streams a workspace collection candidate archive under `POST /api/nanohost/transport/objects/bytes/collect`.
#[cfg(test)]
async fn upload_transfer_collect_candidate(
    authority: &str,
    sender: &SessionSender,
    object_id: &str,
    result: &crate::durable_store::WorkspaceCollectDelivery,
) -> Result<(), &'static str> {
    let deadline = ExecDeadline::from_budget(
        OwnerBudget::new(120_000, None, None),
        Arc::new(SystemClock::new()),
        EpochCancelToken::new(),
    );
    upload_transfer_collect_candidate_inner(&deadline, authority, sender, object_id, result).await
}

async fn upload_transfer_collect_candidate_inner(
    deadline: &ExecDeadline,
    authority: &str,
    sender: &SessionSender,
    object_id: &str,
    result: &crate::durable_store::WorkspaceCollectDelivery,
) -> Result<(), &'static str> {
    const OBJECT_ID_HEADER: &str = "x-openkit-object-id";
    let attempt = async {
        if result.request_id() != object_id
            || !is_lowercase_hex(object_id, 64)
            || result.body_len() > FILE_DATA_BODY_MAX_BYTES
            || !crate::contract::Contract::collect_result_is_admissible(result.body_len())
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
        for header in result.delivery_headers() {
            builder = builder.header(header.name, header.value);
        }
        let request = builder
            .body(())
            .map_err(|_| "transfer.collect candidate request invalid")?;
        let (response, mut request_body) = sender
            .send_request_if_live(request, false)
            .await
            .map_err(|_| "transfer.collect candidate connection closed")?;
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
    deadline
        .run_cancellable(attempt)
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
    crate::exec_core::test_points::note_poll_send();
    let response = response
        .await
        .map_err(|_| reconnect_without_status("reference.import response failed"))?;
    let trace_context = crate::observe::extract(response.headers());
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
            let poll_ctx = ExecDeadline::from_std_deadline(deadline.into_std());
            poll_ctx
                .run_cancellable(collect_effect_response_body(status, response.into_body()))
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
            .filter(|value| crate::contract::Contract::canonical_v7(value, "sbxi_"))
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
                crate::exec_core::ImportEntry::Directory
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
                                    crate::contract::Contract::FILE_BYTES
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
                    crate::exec_core::FileStage::create_memory(byte_length)
                } else {
                    crate::exec_core::FileStage::create(staging_root, byte_length, byte_length)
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
                    crate::contract::Contract::prepare_static_binding(&metadata)
                        .map_err(|_| terminal("reference.import Provider intent invalid"))?;
                    provider_binding = Some(metadata);
                }
                let file = stage
                    .complete(Some((byte_length, &sha256)))
                    .map_err(|_| terminal("reference.import body digest or length mismatch"))?;
                crate::exec_core::ImportEntry::File { executable, file }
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
async fn submit_effect_result(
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
    if body.len() > crate::contract::Contract::NANOHOST_CONTROL_IN_FLIGHT_BYTES {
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
async fn submit_file_export_result(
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
    crate::observe::inject(&command.trace_context, request.headers_mut());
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
async fn submit_workspace_collect_result(
    authority: &str,
    sender: &mut h2::client::SendRequest<Bytes>,
    command: &PolledEffectCommand,
    result: &crate::durable_store::WorkspaceCollectDelivery,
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
            || !crate::contract::Contract::collect_result_is_admissible(result.body_len())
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
        for header in result.delivery_headers() {
            request = request.header(header.name, header.value);
        }
        let mut request = request
            .body(())
            .map_err(|_| terminal_without_status("workspace collect result invalid"))?;
        crate::observe::inject(&command.trace_context, request.headers_mut());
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
    let delivery_ctx = ExecDeadline::from_budget(
        OwnerBudget::new(120_000, None, None),
        Arc::new(SystemClock::new()),
        EpochCancelToken::new(),
    );
    delivery_ctx
        .run_cancellable(attempt)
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
        crate::observe::inject(context, request.headers_mut());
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
        crate::exec_core::test_points::note_poll_send();
    }
    let response = response
        .await
        .map_err(|_| (None, "effect response failed"))?;
    let context = crate::observe::extract(response.headers());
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
        if bytes.len() + chunk.len() > crate::contract::Contract::NANOHOST_CONTROL_IN_FLIGHT_BYTES {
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
struct OuterSessionEnvelope {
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
struct OuterSessionState {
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
            || envelope.byte_length > crate::contract::Contract::NANOHOST_CONTROL_IN_FLIGHT_BYTES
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
mod fixtures;

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicBool;

    use super::*;
    use crate::exec_core::{CredentialSlot, SelectedCredential};
    use crate::contract::{
        CAPABILITY_IN_FLIGHT_BYTES, CONNECTION_RECEIVE_WINDOW_BYTES, INFERENCE_IN_FLIGHT_BYTES,
        NANOHOST_CONTROL_IN_FLIGHT_BYTES, NANOHOST_TRANSPORT_REVISION,
        NANOHOST_TRANSPORT_REVISION_HEADER, OUTER_MAX_CONCURRENT_STREAMS,
        PER_STREAM_RECEIVE_WINDOW_BYTES, WORKER_CONTROL_IN_FLIGHT_BYTES,
    };

    const TEST_IMPORT_INCARNATION: &str = "sbxi_018f1234-5678-7abc-8123-456789abcdef";

    fn bind_projection_for_test(
        projection: &OuterRouteProjection,
        generation: u64,
        authority: &str,
        sender: h2::client::SendRequest<Bytes>,
    ) {
        let wrapped = SessionSender::for_test(sender);
        projection.bind_transport(
            generation,
            authority,
            Arc::new(AtomicU64::new(0)),
            EpochCancelToken::new(),
            move |request, end_of_stream| {
                let wrapped = wrapped.clone();
                async move { wrapped.send_request_if_live(request, end_of_stream).await }
            },
        );
    }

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
            let (sender, connection) = h2::client::handshake(client_io).await.unwrap();
            let driver = tokio::spawn(async move {
                let _ = connection.await;
            });
            let server = tokio::spawn(async move {
                let mut connection = h2::server::handshake(server_io).await.unwrap();
                let (request, mut respond) = connection.accept().await.unwrap().unwrap();
                assert_eq!(
                    request.uri().path(),
                    "/api/nanohost/transport/objects/bytes/import"
                );
                let headers = Response::builder()
                    .status(200)
                    .header("content-type", FILE_CONTENT_TYPE)
                    .header("content-length", body_length.to_string())
                    .header("x-openkit-object-id", "a".repeat(64))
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
            let parsed = fetch_transfer_import_bytes(
                "http://core:80",
                &SessionSender::for_test(sender.clone()),
                &"a".repeat(64),
                std::env::temp_dir().as_path(),
                true,
            )
            .await;
            drop(sender);
            server.await.unwrap();
            driver.await.unwrap();
            if unknown_authority {
                assert!(
                    parsed.is_err(),
                    "unrecognized authority yielded a sealed file"
                );
                continue;
            }
            let (raw, metadata) = parsed.unwrap();
            assert_eq!(metadata.as_ref(), Some(&binding));
            assert_eq!(raw.incarnation_id, TEST_IMPORT_INCARNATION);
            assert_eq!(raw.attachment_generation, 1);
            assert_eq!(raw.slot, "runtime-credential");
            assert_eq!(
                raw.relative_path.as_path(),
                std::path::Path::new("provider/plan/receipt")
            );
            match raw.entry {
                crate::exec_core::ImportEntry::File { executable, file } => {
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
                crate::exec_core::ImportEntry::Directory => {
                    panic!("Provider material became a directory")
                }
            }
        }
    }

    async fn read_session_fixture_body<T>(
        connection: &mut h2::server::Connection<T, Bytes>,
        body: &mut h2::RecvStream,
        trailing_exchange: bool,
    ) -> Result<Option<Vec<u8>>, h2::Error>
    where
        T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
    {
        let mut bytes = Vec::new();
        loop {
            let read = std::future::poll_fn(|cx| {
                if let Poll::Ready(chunk) = body.poll_data(cx) {
                    return Poll::Ready(Some(chunk));
                }
                match connection.poll_closed(cx) {
                    Poll::Pending => body.poll_data(cx).map(Some),
                    Poll::Ready(result) => {
                        if let Err(error) = result {
                            return Poll::Ready(Some(Some(Err(error))));
                        }
                        Poll::Ready(match body.poll_data(cx) {
                            Poll::Ready(chunk) => Some(chunk),
                            Poll::Pending => None,
                        })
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
                    if trailing_exchange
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

    #[tokio::test]
    async fn r2_image_settlement_reconnect_retains_exact_status_and_attempt() {
        let outcome = serde_json::json!([{
            "id":"a".repeat(64), "kind":"image", "phase":"succeeded", "attempt":1,
            "result":{"digest":format!("sha256:{}", "b".repeat(64))},
        }]);
        for lost in [
            ExchangeReply::PhysicalClose,
            ExchangeReply::Rejected(StatusCode::SERVICE_UNAVAILABLE),
        ] {
            let failure = exchange_session(1, outcome.clone(), vec![lost])
                .await
                .unwrap_err();
            assert_eq!(failure.disposition(), OuterSessionDisposition::Reconnect);
            assert_eq!(
                exchange_session(2, outcome.clone(), vec![ExchangeReply::Desired])
                    .await
                    .unwrap(),
                2
            );
        }
    }

    fn staged_export(
        bytes: &[u8],
    ) -> (
        crate::epoch_runtime::RetainedExportResult,
        std::path::PathBuf,
    ) {
        use crate::epoch_runtime::{FileEffectKind, FileEffectPresence, FileEffectRequest};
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
        let mut stage = crate::exec_core::FileStage::create(&root, request.byte_length, 0)
            .expect("private file stage");
        std::io::Write::write_all(&mut stage, bytes).expect("export bytes");
        let retained =
            crate::epoch_runtime::stage_export(&request, stage, false).expect("verified export");
        (retained, root)
    }

    /// R8/B2: one complete upload, then either exact acknowledgement,
    /// explicit refusal, or lost observation. Never silently resend the bytes.
    async fn export_outcome(status: Option<StatusCode>) -> Result<(), &'static str> {
        let bytes = b"exported report bytes";
        let (retained, root) = staged_export(bytes);
        let (client_io, server_io) = tokio::io::duplex(65536);
        let (sender, connection) = h2::client::handshake(client_io).await.unwrap();
        let driver = tokio::spawn(connection);
        let server = tokio::spawn(async move {
            let mut connection = h2::server::handshake(server_io).await.unwrap();
            let (request, mut respond) = connection.accept().await.unwrap().unwrap();
            assert_eq!(
                request.uri().path(),
                "/api/nanohost/transport/objects/bytes/export"
            );
            for header in ["x-openkit-object-id", REQUEST_ID_HEADER] {
                assert_eq!(request.headers()[header], "e".repeat(64));
            }
            assert_eq!(
                request.headers()[SHA256_HEADER],
                format!("sha256:{:x}", Sha256::digest(bytes))
            );
            let mut body = request.into_body();
            let payload = read_session_fixture_body(
                &mut connection,
                &mut body,
                false,
            )
            .await
            .unwrap()
            .unwrap();
            assert_eq!(payload, bytes);
            if let Some(status) = status {
                respond
                    .send_response(Response::builder().status(status).body(()).unwrap(), true)
                    .unwrap();
                assert!(
                    connection.accept().await.transpose().unwrap().is_none(),
                    "unexpected resend"
                );
            }
        });
        let outcome = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            upload_transfer_export_bytes(
                "http://nanocore.test",
                &SessionSender::for_test(sender.clone()),
                retained.request_id(),
                1024,
                &retained,
            ),
        )
        .await
        .expect("bounded upload");
        drop(sender);
        server.await.unwrap();
        let _ = driver.await.unwrap();
        drop(retained);
        std::fs::remove_dir_all(root).unwrap();
        outcome
    }

    #[tokio::test]
    async fn raw_export_non_204_is_a_definite_refusal_and_is_not_retried() {
        assert_eq!(export_outcome(Some(StatusCode::NO_CONTENT)).await, Ok(()));
        assert_eq!(
            export_outcome(Some(StatusCode::SERVICE_UNAVAILABLE)).await,
            Err("transfer.export upload rejected")
        );
    }

    #[tokio::test]
    async fn b2_raw_export_physical_close_does_not_acknowledge_delivered_bytes() {
        assert_eq!(
            export_outcome(None).await,
            Err("transfer.export response failed")
        );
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
            let (sender, connection) = h2::client::handshake(client_io).await.unwrap();
            let driver = tokio::spawn(async move {
                let _ = connection.await;
            });
            let server = tokio::spawn(async move {
                let mut connection = h2::server::handshake(server_io).await.unwrap();
                let (request, mut respond) = connection.accept().await.unwrap().unwrap();
                assert_eq!(
                    request.uri().path(),
                    "/api/nanohost/transport/objects/bytes/import"
                );
                let mut headers = Response::builder()
                    .header("x-openkit-object-id", "a".repeat(64))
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
            let result = fetch_transfer_import_bytes(
                "http://core:80",
                &SessionSender::for_test(sender.clone()),
                &"a".repeat(64),
                std::env::temp_dir().as_path(),
                true,
            )
            .await;
            let admitted = result.is_ok();
            if admitted != accepted {
                mismatches.push(format!(
                    "case {index}: {kind}/{slot}/{executable:?}, accepted={} expected={accepted}",
                    admitted
                ));
            }
            if let (true, Ok((raw, metadata))) = (accepted, result) {
                assert!(metadata.is_none());
                assert_eq!(raw.slot, slot);
                match raw.entry {
                    crate::exec_core::ImportEntry::Directory => assert_eq!(kind, "directory"),
                    crate::exec_core::ImportEntry::File {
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
            drop(sender);
            server.await.unwrap();
            driver.await.unwrap();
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
        assert!(source.contains("initial_connection_window_size(crate::contract::Contract::CONNECTION_RECEIVE_WINDOW_BYTES"));
        assert!(source.contains("initial_window_size(crate::contract::Contract::PER_STREAM_RECEIVE_WINDOW_BYTES"));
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
        for suffix in [
            "exchange",
            "bytes/build-input",
            "bytes/import",
            "bytes/export",
            "bytes/collect-checks",
            "bytes/collect",
        ] {
            let path = format!("/api/nanohost/transport/objects/{suffix}");
            assert!(source.contains(&path), "missing {path}");
        }
        assert!(!source.contains("attempt-session.cleanup"));
        assert!(!source.contains("/effects/{operation}"));
        let route_source = include_str!("../epoch_runtime/route_projection.rs");
        let client_source = include_str!("../epoch_runtime/openshell_client.rs");
        for bridge_rule in [
            "sandbox_integration_binding_ref",
            "x-openkit-integration-binding",
            "/worker-control/harness/poll",
            "/worker-control/harness/result",
            "bridge.open",
            "accepted",
            "unknown",
        ] {
            assert!(
                source.contains(bridge_rule)
                    || route_source.contains(bridge_rule)
                    || client_source.contains(bridge_rule),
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
            .find("let _ = startup_ready.send(());")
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
        assert!(readiness_exchange.contains("run_cancellable(readiness_exchange)"));

        let main_source = include_str!("../main.rs")
            .split_once("\n#[cfg(test)]\nasync fn run_sessions_fixture(")
            .expect("NanoHost main production section")
            .0;
        let epoch_start = main_source
            .find("EpochCoordinator::start(")
            .expect("fresh Runtime Epoch start");
        let session_start = main_source
            .find("EstablishedOuterSession::establish(")
            .expect("authoritative outer session activation");
        assert!(epoch_start < session_start);
    }

    #[test]
    fn initial_harness_poll_reads_core_and_is_credential_free() {
        let headers = http::HeaderMap::new();
        let body = br#"{"schemaVersion":2}"#;
        assert!(crate::epoch_runtime::is_initial_harness_poll(
            &Method::POST,
            "/worker-control/harness/poll",
            &headers,
            body,
        ));
        assert!(!crate::epoch_runtime::is_initial_harness_poll(
            &Method::POST,
            "/worker-control/harness/result",
            &headers,
            body,
        ));
        assert!(crate::epoch_runtime::is_initial_harness_poll(
            &Method::POST,
            "/worker-control/harness/poll",
            &headers,
            br#"{"schemaVersion":2,"note":"ignored"}"#,
        ));
        assert!(crate::epoch_runtime::is_initial_harness_poll(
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
            assert!(!crate::epoch_runtime::is_initial_harness_poll(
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
        assert!(!crate::epoch_runtime::is_initial_harness_poll(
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
        assert!(!crate::epoch_runtime::is_initial_harness_poll(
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
            let projection = crate::epoch_runtime::OuterRouteProjection::new();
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
            bind_projection_for_test(&projection, 1, "http://core.test", outer_sender);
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
            let projection = crate::epoch_runtime::OuterRouteProjection::new();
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
            bind_projection_for_test(&projection, 1, "http://core.test", outer_sender);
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
                            let family = crate::contract::route_family(request.uri().path()).unwrap();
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
            let projection = crate::epoch_runtime::OuterRouteProjection::new();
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
            bind_projection_for_test(&projection, 1, "http://core.test", outer_sender);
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
        let projection = crate::epoch_runtime::OuterRouteProjection::new();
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
        bind_projection_for_test(&projection, 1, "http://predecessor.test", outer_sender.clone());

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

        bind_projection_for_test(&projection, 2, "http://successor.test", outer_sender);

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
        let (sender, connection) = h2::client::handshake(client_io)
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
            let expected_path = "/api/nanohost/transport/objects/bytes/build-input";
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
            assert!(request.headers().get(REQUEST_ID_HEADER).is_none());
            let mut body = request.into_body();
            let mut request_bytes = BytesMut::new();
            while let Some(chunk) = body.data().await {
                let chunk = chunk.expect("request body");
                body.flow_control()
                    .release_capacity(chunk.len())
                    .expect("request flow control");
                request_bytes.extend_from_slice(&chunk);
            }
            assert_eq!(
                serde_json::from_slice::<serde_json::Value>(&request_bytes).unwrap(),
                serde_json::json!({"objectId":server_request_id, "dockerfileDigest":server_digest})
            );
            let response = Response::builder()
                .status(StatusCode::OK)
                .header("content-type", FILE_CONTENT_TYPE)
                .header("content-length", server_bytes.len().to_string())
                .header("x-openkit-object-id", server_request_id.as_str())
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
        });
        let verified = fetch_object_build_input(
            "http://sandbox-integration:80",
            &SessionSender::for_test(sender.clone()),
            &request_id,
            &dockerfile_digest,
            dockerfile_bytes.len() as u64,
        )
        .await
        .expect("complete verified object input");
        assert!(
            verified == dockerfile,
            "verified bytes differ from the selected input"
        );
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
            let (sender, connection) = h2::client::handshake(client_io)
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
                    "/api/nanohost/transport/objects/bytes/build-input"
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
                assert_eq!(
                    serde_json::from_slice::<serde_json::Value>(&request_bytes).unwrap(),
                    serde_json::json!({"objectId":server_request_id, "dockerfileDigest":server_digest})
                );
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
                    .header("x-openkit-object-id", server_request_id.as_str())
                    .header(BYTE_LENGTH_HEADER, dockerfile.len().to_string());
                if case != "missing" {
                    response = response.header(SHA256_HEADER, server_digest.as_str());
                }
                if case == "duplicate" {
                    response = response.header("x-openkit-object-id", server_request_id.as_str());
                }
                respond
                    .send_response(response.body(()).expect("invalid raw input response"), true)
                    .expect("invalid raw input response send");
                assert!(connection.accept().await.transpose().unwrap().is_none());
            });

            assert!(
                fetch_object_build_input(
                    "http://sandbox-integration:80",
                    &SessionSender::for_test(sender.clone()),
                    &request_id,
                    &dockerfile_digest,
                    dockerfile.len() as u64,
                )
                .await
                .is_err(),
                "{case} image build input was accepted"
            );
            drop(sender);
            server.await.expect("server task");
            client_driver.abort();
        }
    }

    /// R8: a byte response is usable only for the exact requested object.
    async fn check_import_reply(case: &'static str) -> Result<RawImportEntry, &'static str> {
        let (client_io, server_io) = tokio::io::duplex(4096);
        let (sender, connection) = h2::client::handshake(client_io).await.unwrap();
        let driver = tokio::spawn(connection);
        let server = tokio::spawn(async move {
            let mut connection = h2::server::handshake(server_io).await.unwrap();
            let (request, mut respond) = connection.accept().await.unwrap().unwrap();
            assert_eq!(
                request.uri().path(),
                "/api/nanohost/transport/objects/bytes/import"
            );
            let mut body = request.into_body();
            let bytes = read_session_fixture_body(
                &mut connection,
                &mut body,
                false,
            )
            .await
            .unwrap()
            .unwrap();
            let id = "a".repeat(64);
            assert_eq!(
                serde_json::from_slice::<serde_json::Value>(&bytes).unwrap(),
                serde_json::json!({"objectId":id})
            );
            let mut response = Response::builder()
                .status(match case {
                    "unauthorized" => 401,
                    "stale" => 409,
                    _ => 200,
                })
                .header("content-type", FILE_CONTENT_TYPE)
                .header("content-length", "0")
                .header(IMPORT_INCARNATION_HEADER, TEST_IMPORT_INCARNATION)
                .header(IMPORT_ATTACHMENT_GENERATION_HEADER, "1")
                .header(SLOT_HEADER, "worker-supply")
                .header(RELATIVE_PATH_HEADER, "session/supply/empty")
                .header(EXECUTABLE_HEADER, "false")
                .header(BYTE_LENGTH_HEADER, "0")
                .header(
                    SHA256_HEADER,
                    if case == "bad-digest" {
                        format!("sha256:{}", "0".repeat(64))
                    } else {
                        format!("sha256:{:x}", Sha256::digest([]))
                    },
                );
            if case != "missing-header" {
                response = response.header(ENTRY_KIND_HEADER, "file");
            }
            for (scope, header) in [
                ("object", "x-openkit-object-id"),
                ("request", REQUEST_ID_HEADER),
            ] {
                if case == format!("{scope}-missing") {
                    continue;
                }
                let value = if case == format!("{scope}-invalid") {
                    "b".repeat(64)
                } else {
                    id.clone()
                };
                response = response.header(header, value);
                if case == format!("{scope}-duplicate") {
                    response = response.header(header, id.as_str());
                }
            }
            respond
                .send_response(response.body(()).unwrap(), true)
                .unwrap();
            assert!(connection.accept().await.transpose().unwrap().is_none());
        });
        let result = fetch_transfer_import_bytes(
            "http://core:80",
            &SessionSender::for_test(sender.clone()),
            &"a".repeat(64),
            std::env::temp_dir().as_path(),
            true,
        )
        .await;
        drop(sender);
        server.await.unwrap();
        driver.await.unwrap().unwrap();
        result.map(|(entry, _)| entry)
    }

    #[tokio::test]
    async fn uncorrelated_reference_import_and_auth_rejections_never_expose_an_entry() {
        assert!(check_import_reply("valid").await.is_ok());
        for case in [
            "request-missing",
            "request-invalid",
            "request-duplicate",
            "object-missing",
            "object-invalid",
            "object-duplicate",
            "unauthorized",
            "stale",
        ] {
            assert!(check_import_reply(case).await.is_err(), "{case}");
        }
    }

    #[tokio::test]
    async fn malformed_reference_import_refuses_the_entry_without_publishing_bytes() {
        for (case, expected) in [
            ("missing-header", "file-data header missing"),
            (
                "bad-digest",
                "transfer.import body digest or length mismatch",
            ),
        ] {
            assert_eq!(
                check_import_reply(case).await.err(),
                Some(expected),
                "{case}"
            );
        }
    }

    #[tokio::test]
    async fn wp5_r7_inventory_has_one_exact_typed_failure_until_forgotten() {
        let failure = serde_json::json!([{
            "id":"a".repeat(64), "kind":"image", "phase":"failed", "attempt":1,
            "cause":"effect_failed", "residue":"none",
        }]);
        let generation = exchange_session(1, failure, vec![ExchangeReply::Desired; 2])
            .await
            .unwrap();
        assert_eq!(generation, 1);

        let source = include_str!("nanocore_session.rs")
            .split_once("\n#[cfg(test)]\nmod tests {")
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
            .split_once("pub struct EstablishedOuterSession")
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
    enum ExchangeReply {
        Desired,
        Rejected(StatusCode),
        PhysicalClose,
        OversizedBody,
    }

    fn inventory(
        generation: u64,
        seq: u64,
        objects: serde_json::Value,
    ) -> crate::contract::HostObjectInventory {
        serde_json::from_value(serde_json::json!({
            "schemaVersion":1,
            "session":{"physicalEpoch":TEST_PHYSICAL_EPOCH, "connectionGeneration":generation,
                "receiptStoreId":TEST_RECEIPT_STORE_ID},
            "seq":seq, "appliedRevision":1,
            "health":{"status":"healthy","ownerReviewLagMs":0},
            "objects":objects,
        }))
        .unwrap()
    }

    async fn exchange_session(
        generation: u64,
        objects: serde_json::Value,
        replies: Vec<ExchangeReply>,
    ) -> Result<u64, OuterSessionFailure> {
        let count = replies.len();
        let (io, server) = scripted_outer_server(
            generation,
            TestReadinessResponse::Status(StatusCode::NO_CONTENT),
            None,
            replies
                .into_iter()
                .map(|reply| (objects.clone(), reply))
                .collect(),
        );
        let (context, presentation) = test_outer_credentials();
        let result = run_outer_session(
            io,
            "http://nanocore.test",
            &context,
            &presentation,
            (generation > 1).then_some(generation - 1),
            (
                TEST_PHYSICAL_EPOCH,
                TEST_RECEIPT_STORE_ID,
                test_startup_deadline(),
                None,
                || Ok(None),
            ),
            |admitted, sender| async move {
                assert_eq!(admitted, generation);
                for seq in 1..=count {
                    let snapshot = inventory(admitted, seq as u64, objects.clone());
                    let (desired, canonical) =
                        exchange_objects_inner(
                            "http://nanocore.test",
                            &SessionSender::for_test(sender.clone()),
                            &snapshot,
                        )
                        .await?;
                    assert_eq!(desired.session.connection_generation, generation);
                    assert_eq!(desired.session.physical_epoch, TEST_PHYSICAL_EPOCH);
                    assert_eq!(desired.revision, 1);
                    assert!(desired.objects.is_empty());
                    assert_eq!(
                        canonical,
                        crate::contract::canonical_json_string(
                            &serde_json::to_value(desired).unwrap()
                        )
                    );
                }
                Ok(())
            },
        )
        .await;
        server.await.expect("physical exchange script");
        result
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
        exchanges: Vec<(serde_json::Value, ExchangeReply)>,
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

            for (index, (objects, reply)) in exchanges.into_iter().enumerate() {
                let (request, mut respond) = connection.accept().await.unwrap().unwrap();
                assert_eq!(request.method(), Method::POST);
                assert_eq!(
                    request.uri().path(),
                    "/api/nanohost/transport/objects/exchange"
                );
                assert_eq!(request.headers()["content-type"], "application/json");
                let mut body = request.into_body();
                let bytes = read_session_fixture_body(
                    &mut connection,
                    &mut body,
                    false,
                )
                .await
                .unwrap()
                .expect("complete inventory");
                let observed: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
                assert_eq!(
                    observed["session"],
                    serde_json::json!({
                        "connectionGeneration":generation,
                        "physicalEpoch":TEST_PHYSICAL_EPOCH,
                        "receiptStoreId":TEST_RECEIPT_STORE_ID,
                    })
                );
                assert_eq!(observed["seq"], index + 1);
                assert_eq!(observed["objects"], objects);
                assert_eq!(
                    bytes,
                    crate::contract::canonical_json_string(&observed).as_bytes()
                );
                let (status, payload) = match reply {
                    ExchangeReply::PhysicalClose => return,
                    ExchangeReply::Rejected(status) => (status, br#"{"code":"unavailable"}"#.to_vec()),
                    ExchangeReply::OversizedBody => (
                        StatusCode::OK, vec![b'x'; crate::contract::MAX_SNAPSHOT_BYTES + 1],
                    ),
                    ExchangeReply::Desired => (StatusCode::OK, serde_json::to_vec(&serde_json::json!({
                        "schemaVersion":1, "revision":1,
                        "session":{"physicalEpoch":TEST_PHYSICAL_EPOCH,"connectionGeneration":generation},
                        "objects":[],
                    })).unwrap()),
                };
                let mut response = respond
                    .send_response(Response::builder().status(status).body(()).unwrap(), false)
                    .unwrap();
                response.send_data(Bytes::from(payload), true).unwrap();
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

    #[tokio::test]
    async fn b4_r2_readiness_then_503_reconnects_without_an_accepted_exchange() {
        for generation in 1..=3 {
            let failure = exchange_session(
                generation,
                serde_json::json!([]),
                vec![ExchangeReply::Rejected(StatusCode::SERVICE_UNAVAILABLE)],
            )
            .await
            .unwrap_err();
            assert_eq!(failure.disposition(), OuterSessionDisposition::Reconnect);
            assert_eq!(failure.status(), Some(503));
            assert_eq!(failure.reconnect_after(), Some(generation));
            assert_eq!(failure.reason(), "object exchange temporarily unavailable");
        }
    }

    #[tokio::test]
    async fn r2_terminal_exchange_refusal_does_not_retry_or_expose_the_response_body() {
        for status in [
            StatusCode::BAD_REQUEST,
            StatusCode::CONFLICT,
            StatusCode::FORBIDDEN,
        ] {
            let failure = exchange_session(
                8,
                serde_json::json!([]),
                vec![ExchangeReply::Rejected(status)],
            )
            .await
            .unwrap_err();
            assert_eq!(failure.disposition(), OuterSessionDisposition::Terminal);
            assert_eq!(failure.stage, OuterSessionStage::Poll);
            assert_eq!(failure.operation, OuterSessionOperation::None);
            assert_eq!(failure.status(), Some(status.as_u16()));
            assert_eq!(failure.reconnect_after(), Some(8));
            assert_eq!(failure.reason(), "object exchange rejected");
            assert!(!failure.to_string().contains("unavailable"));
        }
    }

    #[tokio::test]
    async fn terminal_exchange_body_failure_preserves_received_http_status() {
        let failure =
            exchange_session(1, serde_json::json!([]), vec![ExchangeReply::OversizedBody])
                .await
                .unwrap_err();
        assert_eq!(failure.disposition(), OuterSessionDisposition::Terminal);
        assert_eq!(
            failure.reason(),
            "object exchange desired snapshot exceeds bound"
        );
        assert_eq!(
            failure.to_string(),
            "nanohost outer session failure: disposition=terminal stage=poll operation=none status=200"
        );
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

    #[tokio::test]
    async fn r2_first_and_later_close_reconnect_on_initial_and_successor_sessions() {
        use ExchangeReply::{Desired, PhysicalClose};
        for generation in [1, 8, 9] {
            for replies in [
                vec![PhysicalClose],
                vec![Desired, PhysicalClose],
                vec![Desired, Desired, PhysicalClose],
            ] {
                let failure = exchange_session(generation, serde_json::json!([]), replies)
                    .await
                    .unwrap_err();
                assert_eq!(failure.disposition(), OuterSessionDisposition::Reconnect);
                assert_eq!(failure.reconnect_after(), Some(generation));
            }
        }
    }

    #[tokio::test]
    async fn nhc_fnd_059_live_bridge_inventory_close_remains_reconnectable() {
        let standing = serde_json::json!([{
            "id": TEST_IMPORT_INCARNATION, "kind":"sandbox","phase":"running","attempt":1,
            "facts":{"bridge":"open"},
        }]);
        let failure = exchange_session(1, standing.clone(), vec![ExchangeReply::PhysicalClose])
            .await
            .unwrap_err();
        assert_eq!(failure.disposition(), OuterSessionDisposition::Reconnect);
        assert_eq!(
            exchange_session(2, standing, vec![ExchangeReply::Desired])
                .await
                .unwrap(),
            2
        );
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

    fn candidate_delivery(body: Vec<u8>) -> crate::durable_store::WorkspaceCollectDelivery {
        let pair = |tree: &str, manifest: &str| crate::contract::SnapshotPair {
            tree: tree.to_string(),
            manifest: manifest.to_string(),
        };
        crate::durable_store::WorkspaceCollectDelivery::Candidate(
            crate::durable_store::WorkspaceCandidate {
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
                body: crate::durable_store::CandidateBody::fixture(body),
            },
        )
    }

    #[derive(Clone, Copy)]
    enum CollectResultScript {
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

    struct CollectObserved {
        paths: Vec<String>,
        chunks: Vec<usize>,
        result_body: Vec<u8>,
        result_headers: Vec<(String, String)>,
    }

    async fn collect_transport(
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

    async fn drive_collect(
        script: CollectResultScript,
        window: u32,
        frame: u32,
        bytes: Vec<u8>,
    ) -> (Result<(), &'static str>, CollectObserved) {
        let (sender, driver, server) = collect_transport(script, window, frame).await;
        let delivery = candidate_delivery(bytes);
        let outcome = tokio::time::timeout(
            std::time::Duration::from_secs(8),
            upload_transfer_collect_candidate(
                "http://nanocore.test",
                &SessionSender::for_test(sender.clone()),
                &collect_request_id(),
                &delivery,
            ),
        )
        .await
        .expect("collect delivery stalled");
        drop(sender);
        let observed = tokio::time::timeout(std::time::Duration::from_secs(4), server)
            .await
            .expect("collect server stalled")
            .unwrap();
        let _ = driver.await.unwrap();
        assert_eq!(observed.paths.len(), 1);
        (outcome, observed)
    }

    #[tokio::test]
    async fn h1_r2_lost_transfer_status_keeps_the_attempt_not_the_bulk_bytes() {
        for operation in ["collect", "export"] {
            let status = serde_json::json!([{
                "id":"ab".repeat(32), "kind":"transfer", "phase":"unknown",
                "attempt":1, "what":operation, "inspection":"required",
            }]);
            let lost = exchange_session(1, status.clone(), vec![ExchangeReply::PhysicalClose])
                .await
                .unwrap_err();
            assert_eq!(lost.disposition(), OuterSessionDisposition::Reconnect);
            assert_eq!(
                exchange_session(2, status, vec![ExchangeReply::Desired])
                    .await
                    .unwrap(),
                2
            );
        }
    }

    #[test]
    fn h1_r12_collect_accepts_additive_input_and_rejects_missing_or_duplicate_fields() {
        use crate::durable_store::validate_collect_command;
        let typed = validate_collect_command(&collect_command_body(true)).unwrap();
        let plain = validate_collect_command(&collect_command_body(false)).unwrap();
        assert!(typed == plain);
        assert!(validate_collect_command(br#"{"workSlot":"slotA"}"#).is_err());
        let duplicate = String::from_utf8(collect_command_body(false))
            .unwrap()
            .replacen(r#""workSlot""#, r#""workSlot":"slotA","work\u0053lot""#, 1);
        assert!(validate_collect_command(duplicate.as_bytes()).is_err());
    }

    #[tokio::test]
    async fn h1_r12_result_bytes_headers_window_and_chunk_limit() {
        let body = vec![0x5au8; 200 * 1024];
        let (submitted, observed) = drive_collect(
            CollectResultScript::NoContent,
            1024 * 1024,
            256 * 1024,
            body.clone(),
        )
        .await;
        submitted.expect("candidate result");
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
        assert_eq!(observed.paths.len(), 1);
        assert!(
            observed.result_headers.iter().any(
                |(name, value)| name == "x-openkit-object-id" && value == &collect_request_id()
            )
        );

        let modest = vec![0x11u8; 200 * 1024];
        let (submitted, observed) = drive_collect(
            CollectResultScript::NoContent,
            1024,
            16 * 1024,
            modest.clone(),
        )
        .await;
        submitted.expect("small window");
        assert_eq!(observed.result_body, modest);
        assert!(
            observed
                .chunks
                .iter()
                .all(|len| *len <= FILE_DATA_APPLICATION_CHUNK_BYTES)
        );
        assert!(crate::contract::collect_result_is_admissible(
            256 * 1024 * 1024
        ));
        assert!(!crate::contract::collect_result_is_admissible(
            256 * 1024 * 1024 + 1
        ));
    }

    #[tokio::test]
    async fn h1_r2_lost_result_points_are_not_resubmitted() {
        for script in [
            CollectResultScript::CloseBeforeBody,
            CollectResultScript::CloseAfterOneChunk,
            CollectResultScript::CloseAfterBody,
        ] {
            let lost = vec![0xab; 200 * 1024];
            let (failure, observed) = drive_collect(script, 1024, 16 * 1024, lost.clone()).await;
            assert!(failure.is_err());
            match script {
                CollectResultScript::CloseBeforeBody => assert!(observed.result_body.is_empty()),
                CollectResultScript::CloseAfterOneChunk => {
                    assert!(!observed.result_body.is_empty());
                    assert!(observed.result_body.len() < lost.len());
                }
                CollectResultScript::CloseAfterBody => assert_eq!(observed.result_body, lost),
                _ => unreachable!(),
            }
        }
        let fresh = vec![0x42; 4096];
        let (sent, observed) =
            drive_collect(CollectResultScript::NoContent, 65536, 16384, fresh.clone()).await;
        sent.unwrap();
        assert_eq!(observed.result_body, fresh);
    }

    #[tokio::test]
    async fn h1_r12_rejection_and_reset_fail_the_result() {
        let (rejected, _) = drive_collect(
            CollectResultScript::Status(StatusCode::BAD_REQUEST),
            65536,
            16384,
            vec![1; 256],
        )
        .await;
        assert_eq!(rejected, Err("transfer.collect candidate upload rejected"));
        let (reset, _) =
            drive_collect(CollectResultScript::Reset, 65536, 16384, vec![1; 256]).await;
        assert!(reset.is_err());
        assert_ne!(reset, rejected);
    }

    #[tokio::test]
    async fn h1_r3_nonempty_ack_and_early_rejection_with_blocked_capacity() {
        for (script, window, expected) in [
            (
                CollectResultScript::NonemptyNoContent,
                65536,
                "transfer.collect candidate non-empty ack rejected",
            ),
            (
                CollectResultScript::EarlyReject,
                0,
                "transfer.collect candidate rejected early",
            ),
        ] {
            let (result, observed) = drive_collect(script, window, 16384, vec![0x12; 200000]).await;
            assert_eq!(result, Err(expected));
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
        let (sender, connection) = h2::client::handshake(client_io).await.unwrap();
        let driver = tokio::spawn(async move {
            let _ = connection.await;
        });
        let delivery = candidate_delivery(vec![0x41; 200 * 1024]);
        let start = tokio::time::Instant::now();
        let result = upload_transfer_collect_candidate(
            "http://nanocore.test",
            &SessionSender::for_test(sender.clone()),
            &collect_request_id(),
            &delivery,
        )
        .await;
        assert_eq!(
            tokio::time::Instant::now().duration_since(start),
            std::time::Duration::from_secs(120)
        );
        assert_eq!(result, Err("transfer.collect candidate upload timed out"));
        driver.abort();
        server.abort();
    }

    async fn collect_checks_reply(
        status: u16,
        id: String,
        bytes: Vec<u8>,
    ) -> Result<serde_json::Value, &'static str> {
        let (client_io, server_io) = tokio::io::duplex(1024 * 1024);
        let server = tokio::spawn(async move {
            let mut connection = h2::server::handshake(server_io).await.unwrap();
            let (request, mut respond) = connection.accept().await.unwrap().unwrap();
            assert_eq!(
                request.uri().path(),
                "/api/nanohost/transport/objects/bytes/collect-checks"
            );
            let mut body = request.into_body();
            let request_bytes = read_session_fixture_body(
                &mut connection,
                &mut body,
                false,
            )
            .await
            .unwrap()
            .unwrap();
            assert_eq!(
                serde_json::from_slice::<serde_json::Value>(&request_bytes).unwrap(),
                serde_json::json!({"objectId":collect_request_id()})
            );
            let response = Response::builder()
                .status(status)
                .header("x-openkit-object-id", id)
                .body(())
                .unwrap();
            respond
                .send_response(response, false)
                .unwrap()
                .send_data(Bytes::from(bytes), true)
                .unwrap();
            assert!(connection.accept().await.transpose().unwrap().is_none());
        });
        let (sender, client) = h2::client::handshake(client_io).await.unwrap();
        let driver = tokio::spawn(client);
        let checks = fetch_transfer_collect_checks(
            "http://nanocore.test",
            &SessionSender::for_test(sender.clone()),
            &collect_request_id(),
        )
        .await;
        drop(sender);
        server.await.unwrap();
        driver.await.unwrap().unwrap();
        checks
    }

    #[tokio::test]
    async fn b2_r8_collect_checks_missing_after_restart_or_wrong_object_refuse_delivery() {
        let valid = br#"{"runtimeEnv":[],"loopbackDigests":[]}"#.to_vec();
        assert_eq!(
            collect_checks_reply(409, collect_request_id(), valid.clone()).await,
            Err("transfer.collect checks rejected")
        );
        assert_eq!(
            collect_checks_reply(200, "cd".repeat(32), valid).await,
            Err("transfer.collect checks object id mismatch")
        );
    }

    #[tokio::test]
    async fn h1_r3_control_size_boundary_runs_through_collect_checks() {
        let expected = serde_json::json!({"runtimeEnv":[],"loopbackDigests":[]});
        let mut body = serde_json::to_vec(&expected).unwrap();
        body.resize(256 * 1024, b' ');
        assert_eq!(
            collect_checks_reply(200, collect_request_id(), body.clone())
                .await
                .unwrap(),
            expected
        );
        body.push(b' ');
        assert_eq!(
            collect_checks_reply(200, collect_request_id(), body).await,
            Err("transfer.collect checks exceeded bound")
        );
    }

    #[tokio::test(start_paused = true)]
    async fn l2_upload_transfer_collect_candidate_with_ctx_honors_caller_deadline_beyond_120s_cancel_and_epoch() {
        use crate::exec_core::{AttemptCancelHandle, Clock, ManualClock};
        use crate::exec_core::AttemptId;

        // Case 1: Caller deadline of 180s is NOT clamped to any hidden 120s client timer.
        let (client_io, server_io) = tokio::io::duplex(1024 * 1024);
        let server = tokio::spawn(async move {
            let mut connection = h2::server::Builder::new()
                .initial_window_size(0)
                .handshake::<_, Bytes>(server_io)
                .await
                .unwrap();
            let (request, response) = connection.accept().await.unwrap().unwrap();
            let _held = (request, response);
            while connection.accept().await.is_some() {}
        });
        let (sender, connection) = h2::client::handshake(client_io).await.unwrap();
        let driver = tokio::spawn(async move {
            let _ = connection.await;
        });
        let delivery = candidate_delivery(vec![0x42; 200 * 1024]);
        let clock = Arc::new(SystemClock::new());
        let cancel = AttemptCancelHandle::new();
        let epoch = EpochCancelToken::new();
        let start = tokio::time::Instant::now();
        let ctx = ExecCtx::bind(
            AttemptId::for_test(601),
            OwnerBudget::new(180_000, None, None),
            clock.now(),
            clock,
            cancel,
            epoch,
        );
        let result = upload_transfer_collect_candidate_with_ctx(
            &ctx,
            "http://nanocore.test",
            &SessionSender::for_test(sender.clone()),
            &collect_request_id(),
            &delivery,
        )
        .await;
        assert_eq!(
            tokio::time::Instant::now().duration_since(start),
            std::time::Duration::from_secs(180)
        );
        assert_eq!(result, Err("transfer.collect candidate upload timed out"));
        driver.abort();
        server.abort();

        // Case 2: Cancel and Epoch invalidation abort stalled upload immediately.
        let (client_io2, server_io2) = tokio::io::duplex(1024 * 1024);
        let server2 = tokio::spawn(async move {
            let mut connection = h2::server::Builder::new()
                .initial_window_size(0)
                .handshake::<_, Bytes>(server_io2)
                .await
                .unwrap();
            let (request, response) = connection.accept().await.unwrap().unwrap();
            let _held = (request, response);
            while connection.accept().await.is_some() {}
        });
        let (sender2, connection2) = h2::client::handshake(client_io2).await.unwrap();
        let driver2 = tokio::spawn(async move {
            let _ = connection2.await;
        });
        let mclock = Arc::new(ManualClock::new(1_000));
        let cancel2 = AttemptCancelHandle::new();
        let epoch2 = EpochCancelToken::new();
        let ctx2 = ExecCtx::bind(
            AttemptId::for_test(602),
            OwnerBudget::new(180_000, None, None),
            mclock.now(),
            mclock,
            cancel2.clone(),
            epoch2,
        );
        let cancel_trigger = cancel2.clone();
        let trigger = tokio::spawn(async move {
            tokio::task::yield_now().await;
            cancel_trigger.cancel();
        });
        let res2 = upload_transfer_collect_candidate_with_ctx(
            &ctx2,
            "http://nanocore.test",
            &SessionSender::for_test(sender2.clone()),
            &collect_request_id(),
            &delivery,
        )
        .await;
        trigger.await.unwrap();
        assert_eq!(res2, Err("transfer.collect candidate upload timed out"));
        driver2.abort();
        server2.abort();
    }

    #[tokio::test]
    async fn l2_connect_verified_session_transport_with_ctx_honors_cancel_and_epoch() {
        use crate::exec_core::{AttemptCancelHandle, Clock, ManualClock};
        use crate::exec_core::AttemptId;

        let transport = prepare_verified_session_transport(
            "http://127.0.0.1:41999",
            &TlsTrustMaterial::Platform,
        )
        .expect("loopback transport");
        let clock = Arc::new(ManualClock::new(0));
        let cancel = AttemptCancelHandle::new();
        let epoch = EpochCancelToken::new();
        let ctx = ExecCtx::bind(
            AttemptId::for_test(603),
            OwnerBudget::new(30_000, None, None),
            clock.now(),
            clock,
            cancel,
            epoch.clone(),
        );
        epoch.invalidate("epoch invalidated");
        let err = connect_verified_session_transport_with_ctx(
            "http://127.0.0.1:41999",
            &transport,
            &ctx,
        )
        .await
        .err()
        .expect("epoch-invalidated ExecCtx must fail connect before touching TCP");
        assert_eq!(err, "nanohost NanoCore rendezvous timed out");
    }
}
