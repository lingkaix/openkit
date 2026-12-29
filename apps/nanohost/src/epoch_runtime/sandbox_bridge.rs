//! Per-sandbox stock `ForwardTcp`/`RelayStream` bridge owner.

#![allow(dead_code, clippy::assertions_on_constants)]

use std::collections::VecDeque;
use std::future::Future;
use std::io::{self, Write};
use std::path::{Component, Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use bytes::Bytes;
use h2::server::SendResponse;
use http::{Method, Request, Response, StatusCode};
use openshell_sdk::raw::proto::{TcpForwardFrame, tcp_forward_frame};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::sync::{Semaphore, mpsc};
use tokio::task::JoinHandle;
use tokio_stream::Stream;

use super::fault::{WatchedTask, record_task_abort};
#[cfg(test)]
use super::route_projection::OuterRouteProjection;
#[cfg(test)]
use crate::contract::{
    BRIDGE_REESTABLISH_HARD_BOUND, BRIDGE_REESTABLISH_TARGET, CAPABILITY_IN_FLIGHT_BYTES,
    HTTP2_PRIORITY_ENABLED, INFERENCE_IN_FLIGHT_BYTES, NANOHOST_CONTROL_IN_FLIGHT_BYTES,
    OUTER_MAX_CONCURRENT_STREAMS, WORKER_CONTROL_IN_FLIGHT_BYTES,
};
#[cfg(test)]
use crate::contract::{
    CONNECTION_RECEIVE_WINDOW_BYTES, MAX_INFERENCE_WRITE_BYTES, NESTED_MAX_CONCURRENT_STREAMS,
    PER_STREAM_RECEIVE_WINDOW_BYTES, route_family, route_stream_limit,
};
use crate::contract::{MemberFailureSubject, RouteFamily};
use crate::exec_core::{FileStage, VerifiedFile};

pub const FORWARD_FRAME_CHANNEL_CAPACITY: usize = 4;
const PRODUCED_FACT_CAPACITY_BYTES: usize = 8 * 1024 * 1024;
const PRODUCED_FACT_MAX_AGE: Duration = Duration::from_secs(300);
const EFFECT_REFERENCE_MAX_BYTES: usize = 4096;
pub const FILE_EFFECT_MAX_BYTES: u64 = crate::contract::Contract::EVIDENCE_BYTES;
const FILE_EFFECT_HELPER: &str = "/usr/local/bin/openkit-file-effect";

/// Direct receive shapes needed by live gRPC and the released channel check.
enum TcpForwardInbound {
    Channel(mpsc::Receiver<Result<TcpForwardFrame, tonic::Status>>),
    Grpc(Box<tonic::Streaming<TcpForwardFrame>>),
}

impl TcpForwardInbound {
    /// Polls the next stock frame from either the test channel or live gRPC stream.
    fn poll_next(
        &mut self,
        context: &mut Context<'_>,
    ) -> Poll<Option<Result<TcpForwardFrame, tonic::Status>>> {
        match self {
            Self::Channel(receiver) => receiver.poll_recv(context),
            Self::Grpc(stream) => Pin::new(stream.as_mut()).poll_next(context),
        }
    }

    /// Prevents a bounded test channel from accepting more frames after cancellation.
    fn close(&mut self) {
        if let Self::Channel(receiver) = self {
            receiver.close();
        }
    }
}

/// Owned bounded-channel capacity awaited across `AsyncWrite` polls.
type PendingFramePermit = Pin<
    Box<
        dyn Future<Output = Result<mpsc::OwnedPermit<TcpForwardFrame>, mpsc::error::SendError<()>>>
            + Send,
    >,
>;

/// Adapts the pinned stock `TcpForwardFrame` stream to bounded asynchronous bytes.
pub struct TcpForwardByteStream {
    inbound: TcpForwardInbound,
    outbound: mpsc::Sender<TcpForwardFrame>,
    buffered: Vec<u8>,
    buffered_offset: usize,
    pending_permit: Option<PendingFramePermit>,
    cancelled: bool,
}

impl TcpForwardByteStream {
    /// Creates an adapter over a bounded channel, primarily for direct checks.
    pub fn new(
        inbound: mpsc::Receiver<Result<TcpForwardFrame, tonic::Status>>,
        outbound: mpsc::Sender<TcpForwardFrame>,
    ) -> Self {
        Self::from_inbound(TcpForwardInbound::Channel(inbound), outbound)
    }

    /// Creates an adapter over the live stock gRPC response stream.
    pub fn from_grpc(
        inbound: tonic::Streaming<TcpForwardFrame>,
        outbound: mpsc::Sender<TcpForwardFrame>,
    ) -> Self {
        Self::from_inbound(TcpForwardInbound::Grpc(Box::new(inbound)), outbound)
    }

    /// Creates the shared direct adapter state.
    fn from_inbound(inbound: TcpForwardInbound, outbound: mpsc::Sender<TcpForwardFrame>) -> Self {
        Self {
            inbound,
            outbound,
            buffered: Vec::new(),
            buffered_offset: 0,
            pending_permit: None,
            cancelled: false,
        }
    }

    /// Cancels the current byte stream without opening a replacement pair.
    pub fn cancel(&mut self) {
        self.cancelled = true;
        self.inbound.close();
        self.buffered = Vec::new();
        self.buffered_offset = 0;
        self.pending_permit = None;
    }

    /// Returns whether the byte stream has been cancelled.
    pub fn is_cancelled(&self) -> bool {
        self.cancelled
    }

    /// Copies buffered DATA into one caller read buffer.
    fn copy_buffered(&mut self, output: &mut ReadBuf<'_>) {
        let available = &self.buffered[self.buffered_offset..];
        let count = available.len().min(output.remaining());
        output.put_slice(&available[..count]);
        self.buffered_offset += count;
        if self.buffered_offset == self.buffered.len() {
            self.buffered.clear();
            self.buffered_offset = 0;
        }
    }
}

impl AsyncRead for TcpForwardByteStream {
    /// Polls stock DATA frames and maps stream completion to definite EOF.
    fn poll_read(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        output: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if self.buffered_offset < self.buffered.len() {
            self.copy_buffered(output);
            return Poll::Ready(Ok(()));
        }
        if self.cancelled {
            return Poll::Ready(Ok(()));
        }

        loop {
            match self.inbound.poll_next(context) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(None) => return Poll::Ready(Ok(())),
                Poll::Ready(Some(Err(status))) => {
                    return Poll::Ready(Err(io::Error::new(
                        io::ErrorKind::ConnectionAborted,
                        status,
                    )));
                }
                Poll::Ready(Some(Ok(frame))) => match frame.payload {
                    Some(tcp_forward_frame::Payload::Data(data)) if !data.is_empty() => {
                        self.buffered = data;
                        self.copy_buffered(output);
                        return Poll::Ready(Ok(()));
                    }
                    Some(tcp_forward_frame::Payload::Data(_)) => continue,
                    Some(tcp_forward_frame::Payload::Init(_)) | None => {
                        return Poll::Ready(Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            "unexpected ForwardTcp frame",
                        )));
                    }
                },
            }
        }
    }
}

impl AsyncWrite for TcpForwardByteStream {
    /// Writes at most one bounded stock DATA frame.
    fn poll_write(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        input: &[u8],
    ) -> Poll<io::Result<usize>> {
        if self.cancelled {
            return Poll::Ready(Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "ForwardTcp stream cancelled",
            )));
        }
        if input.is_empty() {
            return Poll::Ready(Ok(0));
        }
        if self.pending_permit.is_none() {
            self.pending_permit = Some(Box::pin(self.outbound.clone().reserve_owned()));
        }
        let permit = self.pending_permit.as_mut().expect("permit future present");
        match permit.as_mut().poll(context) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(Err(_)) => {
                self.pending_permit = None;
                Poll::Ready(Err(io::Error::new(
                    io::ErrorKind::BrokenPipe,
                    "ForwardTcp stream closed",
                )))
            }
            Poll::Ready(Ok(permit)) => {
                self.pending_permit = None;
                let count = input
                    .len()
                    .min(crate::contract::Contract::MAX_INFERENCE_WRITE_BYTES);
                permit.send(TcpForwardFrame {
                    payload: Some(tcp_forward_frame::Payload::Data(input[..count].to_vec())),
                });
                Poll::Ready(Ok(count))
            }
        }
    }

    /// Flushes the channel-backed adapter; each accepted frame is already queued.
    fn poll_flush(self: Pin<&mut Self>, _context: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    /// Completes the writer side; dropping the bridge closes the stock request stream.
    fn poll_shutdown(self: Pin<&mut Self>, _context: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }
}

/// Owns the live byte stream and short-lived authorization for one stock pair.
pub struct OpenSandboxBridge {
    route_server: WatchedTask<Result<(), h2::Error>>,
    authorization_token: String,
    bootstrap: WorkerBootstrapBinding,
}

/// Static Sandbox Shim-bridge binding and readiness state retained beside one `ForwardTcp` pair.
/// One `OpenSandboxBridge` carries multiplexed control, inference, and capability streams for all
/// concurrent Harnesses running inside the Sandbox.
struct WorkerBootstrapBinding {
    sandbox_integration_binding_ref: String,
    shim_control_ready: bool,
    exec_monitor_live: bool,
}

impl FileEffectRequest {
    pub fn new_import(
        request_id: String,
        sandbox_id: String,
        slot: String,
        relative_path: PathBuf,
        sha256: String,
        byte_length: u64,
        executable: bool,
    ) -> Self {
        Self {
            artifact_submission: false,
            request_id,
            sandbox_id,
            slot,
            relative_path,
            sha256,
            byte_length,
            kind: FileEffectKind::ImportReference { executable },
            presence: FileEffectPresence::Required,
        }
    }

    pub fn new_directory(
        request_id: String,
        sandbox_id: String,
        slot: String,
        relative_path: PathBuf,
    ) -> Self {
        Self {
            artifact_submission: false,
            request_id,
            sandbox_id,
            slot,
            relative_path,
            sha256: String::new(),
            byte_length: 0,
            kind: FileEffectKind::ImportDirectory,
            presence: FileEffectPresence::Required,
        }
    }

    pub fn new_export(
        artifact_submission: bool,
        request_id: String,
        sandbox_id: String,
        slot: String,
        relative_path: PathBuf,
        byte_length: u64,
        optional: bool,
    ) -> Self {
        Self {
            artifact_submission,
            request_id,
            sandbox_id,
            slot,
            relative_path,
            sha256: String::new(),
            byte_length,
            kind: FileEffectKind::ExportFile,
            presence: if optional {
                FileEffectPresence::Optional
            } else {
                FileEffectPresence::Required
            },
        }
    }

    pub fn is_directory(&self) -> bool {
        self.kind == FileEffectKind::ImportDirectory
    }

    pub fn is_optional(&self) -> bool {
        self.presence == FileEffectPresence::Optional
    }

    pub fn reference_carriage(
        request_id: &str,
        uri: &str,
        byte_length: u64,
    ) -> Result<EffectCarriage, &'static str> {
        EffectCarriage::reference(request_id, uri, byte_length)
    }
}

impl OpenSandboxBridge {
    /// Creates one retained bridge after the authenticated starting round trip.
    pub fn new(
        route_server: JoinHandle<Result<(), h2::Error>>,
        authorization_token: String,
        sandbox_integration_binding_ref: String,
        shim_control_ready: bool,
    ) -> Self {
        Self {
            route_server: WatchedTask::new(route_server),
            authorization_token,
            bootstrap: WorkerBootstrapBinding {
                sandbox_integration_binding_ref,
                shim_control_ready,
                exec_monitor_live: true,
            },
        }
    }

    /// Shares only the existing route join and abort proof for member diagnostics.
    pub fn task_handle(&self) -> WatchedTask<Result<(), h2::Error>> {
        self.route_server.clone()
    }

    /// Returns whether the Sandbox's shared `worker-shim` control bridge remains live.
    pub fn shim_control_ready(&self) -> bool {
        self.bootstrap.shim_control_ready
            && !self.bootstrap.sandbox_integration_binding_ref.is_empty()
            && self.bootstrap.exec_monitor_live
            && !self.route_server.is_finished()
    }

    /// Returns a lock-free liveness probe for `StandingCustodyHandle`.
    pub(super) fn liveness_probe(&self) -> Arc<dyn Fn() -> bool + Send + Sync> {
        let ready = self.bootstrap.shim_control_ready
            && !self.bootstrap.sandbox_integration_binding_ref.is_empty()
            && self.bootstrap.exec_monitor_live;
        let route = self.route_server.abort_handle();
        Arc::new(move || ready && !route.is_finished())
    }

    /// Splits the bridge for explicit close and authorization revocation.
    pub(super) fn into_close_parts(mut self) -> String {
        record_task_abort(MemberFailureSubject::HarnessRoute);
        self.route_server.abort();
        self.bootstrap.sandbox_integration_binding_ref.clear();
        std::mem::take(&mut self.authorization_token)
    }

    /// Cancels route carriage, clears retained binding material, and awaits route termination (R2-5).
    pub(super) async fn abort_and_join(
        mut self,
        deadline: std::time::Instant,
    ) -> Result<(), String> {
        record_task_abort(MemberFailureSubject::HarnessRoute);
        self.bootstrap.sandbox_integration_binding_ref.clear();
        self.authorization_token.clear();
        self.route_server
            .abort_and_join(Some(MemberFailureSubject::HarnessRoute), deadline)
            .await
            .map_err(str::to_owned)
    }
}

impl Drop for OpenSandboxBridge {
    /// Cancels only route carriage and clears retained binding material on drop.
    fn drop(&mut self) {
        record_task_abort(MemberFailureSubject::HarnessRoute);
        self.route_server.abort();
        self.bootstrap.sandbox_integration_binding_ref.clear();
        self.authorization_token.clear();
    }
}

/// Serves one bounded standard HTTP/2 session on the stock bridge.
///
/// The handler receives only worker-control, inference, and capability requests. CONNECT, absolute-origin, saturated-family, and unknown routes fail closed before semantic dispatch.
///
/// Saturation observations use only the retained binding, closed family and numeric stream/status; journal errors have no carriage authority.
///
/// # Errors
///
/// Returns the stock HTTP/2 error when handshake or connection processing fails.
pub async fn serve_sandbox_http2<H, F>(
    stream: &mut TcpForwardByteStream,
    sandbox_integration_binding_ref: &str,
    handler: H,
) -> Result<(), h2::Error>
where
    H: Fn(RouteFamily, Request<h2::RecvStream>, SendResponse<Bytes>) -> F
        + Clone
        + Send
        + Sync
        + 'static,
    F: Future<Output = ()> + Send + 'static,
{
    let mut builder = h2::server::Builder::new();
    builder
        .initial_connection_window_size(
            crate::contract::Contract::CONNECTION_RECEIVE_WINDOW_BYTES as u32,
        )
        .initial_window_size(crate::contract::Contract::PER_STREAM_RECEIVE_WINDOW_BYTES as u32)
        .max_send_buffer_size(crate::contract::Contract::PER_STREAM_RECEIVE_WINDOW_BYTES)
        .max_concurrent_streams(crate::contract::Contract::NESTED_MAX_CONCURRENT_STREAMS);
    let mut connection: h2::server::Connection<_, Bytes> = builder.handshake(stream).await?;
    let worker_control = Arc::new(Semaphore::new(
        crate::contract::Contract::route_stream_limit(RouteFamily::WorkerControl),
    ));
    let inference = Arc::new(Semaphore::new(
        crate::contract::Contract::route_stream_limit(RouteFamily::Inference),
    ));
    let capabilities = Arc::new(Semaphore::new(
        crate::contract::Contract::route_stream_limit(RouteFamily::Capabilities),
    ));

    while let Some(incoming) = connection.accept().await {
        let (request, mut respond) = incoming?;
        if request.method() == Method::CONNECT
            || request.uri().scheme_str() != Some("http")
            || request.uri().authority().map(|value| value.as_str())
                != Some(crate::contract::Contract::SANDBOX_INTEGRATION_HTTP_AUTHORITY)
        {
            send_empty_response(&mut respond, StatusCode::BAD_REQUEST)?;
            continue;
        }
        let family = match crate::contract::Contract::route_family(request.uri().path()) {
            Ok(family) => family,
            Err(_) => {
                send_empty_response(&mut respond, StatusCode::NOT_FOUND)?;
                continue;
            }
        };
        let semaphore = match family {
            RouteFamily::WorkerControl => Arc::clone(&worker_control),
            RouteFamily::Inference => Arc::clone(&inference),
            RouteFamily::Capabilities => Arc::clone(&capabilities),
        };
        let Ok(permit) = semaphore.try_acquire_owned() else {
            let family = match family {
                RouteFamily::WorkerControl => "worker_control",
                RouteFamily::Inference => "inference",
                RouteFamily::Capabilities => "capability",
            };
            // Refusal precedes forwarding, so its only correlation is this admitted bridge and stream.
            let _ = writeln!(
                io::stderr(),
                "nanohost carriage refusal family={family} binding={sandbox_integration_binding_ref:?} stream={} status=429 code=nested_route_family_saturated",
                request.body().stream_id().as_u32()
            );
            send_empty_response(&mut respond, StatusCode::TOO_MANY_REQUESTS)?;
            continue;
        };
        let handler = handler.clone();
        drop(crate::exec_core::AttemptRuntime::spawn_epoch_standing_task(
            "sandbox-bridge-stream",
            async move {
                let _permit = permit;
                handler(family, request, respond).await;
            },
        ));
    }
    Ok(())
}

/// Sends one bodyless fail-closed HTTP/2 response.
fn send_empty_response(
    respond: &mut SendResponse<Bytes>,
    status: StatusCode,
) -> Result<(), h2::Error> {
    let response = Response::builder()
        .status(status)
        .body(())
        .expect("fixed HTTP response is valid");
    respond.send_response(response, true).map(|_| ())
}

/// Exact lineage binding required before one successor stock pair is admitted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BridgeBinding {
    /// Current Runtime Epoch identity.
    pub epoch_id: String,
    /// Current epoch-local Gateway identity.
    pub gateway_id: String,
    /// Current NanoCore lease identity.
    pub lease_id: String,
    /// Immutable package snapshot identity.
    pub package_snapshot_id: String,
    /// Exact resolved route-binding digest.
    pub route_bindings_digest: String,
    /// Current sandbox principal.
    pub sandbox_principal: String,
    /// Current stock Supervisor session identity.
    pub supervisor_session_id: String,
}

/// Holds the predecessor fence before admitting one exact-lineage successor.
pub struct BridgePredecessorFence {
    binding: BridgeBinding,
    predecessor_closed: bool,
}

impl BridgePredecessorFence {
    /// Creates a fence for one still-open predecessor pair.
    pub fn new(binding: BridgeBinding) -> Self {
        Self {
            binding,
            predecessor_closed: false,
        }
    }

    /// Records definite predecessor closure.
    pub fn close_predecessor(&mut self) {
        self.predecessor_closed = true;
    }

    /// Admits one exact-lineage successor only after predecessor closure.
    ///
    /// # Errors
    ///
    /// Returns an error while the predecessor is open or the binding differs.
    pub fn begin_successor(
        &self,
        binding: BridgeBinding,
    ) -> Result<ActiveSandboxBridge, &'static str> {
        if !self.predecessor_closed {
            return Err("bridge predecessor remains open");
        }
        if binding != self.binding {
            return Err("bridge successor binding mismatch");
        }
        Ok(ActiveSandboxBridge)
    }
}

/// Observable single-pair, zero-replay successor state.
pub struct ActiveSandboxBridge;

impl ActiveSandboxBridge {
    /// Returns the mandatory one current stock pair.
    pub fn current_pair_count(&self) -> usize {
        1
    }

    /// Returns the forbidden logical replay count.
    pub fn replayed_request_count(&self) -> usize {
        0
    }
}

/// Bounded non-authoritative carriage evidence for one file or immutable reference effect.
pub struct EffectCarriage {
    request_id: String,
    reference: String,
    byte_length: u64,
    cancelled: bool,
}

impl EffectCarriage {
    /// Creates bounded reference evidence without carrying the referenced bytes.
    ///
    /// # Errors
    ///
    /// Rejects empty, oversized, control-bearing, or secret-shaped references.
    pub fn reference(
        request_id: &str,
        reference: &str,
        byte_length: u64,
    ) -> Result<Self, &'static str> {
        if request_id.is_empty()
            || request_id.len() > EFFECT_REFERENCE_MAX_BYTES
            || reference.is_empty()
            || reference.len() > EFFECT_REFERENCE_MAX_BYTES
            || request_id.contains(['\r', '\n', '\0'])
            || reference.contains(['\r', '\n', '\0'])
            || reference.contains("okt_")
        {
            return Err("effect reference rejected");
        }
        Ok(Self {
            request_id: request_id.to_string(),
            reference: reference.to_string(),
            byte_length,
            cancelled: false,
        })
    }

    /// Rejects inline effect bytes on the control transport.
    ///
    /// # Errors
    ///
    /// Always returns an error because bulk bytes require a separate data path.
    pub fn inline_control_bytes(_request_id: &str, _bytes: Vec<u8>) -> Result<Self, &'static str> {
        Err("inline effect bytes rejected")
    }

    /// Returns the exact request identity for this effect.
    pub fn request_id(&self) -> &str {
        &self.request_id
    }

    /// Returns the declared length of the referenced bytes.
    pub fn byte_length(&self) -> u64 {
        self.byte_length
    }

    /// Cancels this carriage before completion.
    pub fn cancel(&mut self) {
        self.cancelled = true;
    }

    /// Returns whether cancellation has definitively closed this carriage.
    pub fn is_cancelled(&self) -> bool {
        self.cancelled
    }

    /// Completes the non-authoritative reference handoff.
    ///
    /// # Errors
    ///
    /// Returns an error after cancellation and never substitutes inline bytes.
    pub fn complete(&self) -> Result<&str, &'static str> {
        if self.cancelled {
            Err("effect carriage cancelled")
        } else {
            Ok(&self.reference)
        }
    }
}

/// One closed import entry or regular-file export on the existing V1 path.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileEffectKind {
    /// Places one immutable staged input before worker launch.
    ImportReference {
        /// Normalized executable permission, admitted only for worker supply.
        executable: bool,
    },
    /// Creates one inventory-bound worker-supply directory, including an empty directory.
    ImportDirectory,
    /// Collects one regular output after the terminal barrier.
    ExportFile,
}

/// Declares whether one export may prove that its exact leaf is absent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileEffectPresence {
    /// The declared regular file must exist.
    Required,
    /// Exact final-leaf absence is an accepted transport result.
    Optional,
}

impl FileEffectKind {
    /// Returns the fixed wire operation carried to the image-owned helper.
    fn wire_name(self) -> &'static str {
        match self {
            Self::ImportReference { .. } | Self::ImportDirectory => "reference.import",
            Self::ExportFile => "file.export",
        }
    }
}

/// Validated envelope for one import entry or regular-file export.
pub struct FileEffectRequest {
    /// Correlated outer-session request identity.
    pub request_id: String,
    /// Explicit live Artifact purpose, derived only from the authenticated Core command.
    pub artifact_submission: bool,
    /// Current ready sandbox identity.
    pub sandbox_id: String,
    /// Declared package slot, never a host path.
    pub slot: String,
    /// Normalized path relative to the declared slot.
    pub relative_path: PathBuf,
    /// Exact lowercase SHA-256 for a file import; empty for a directory or export.
    pub sha256: String,
    /// Exact file import length, zero for a directory, or the fixed export maximum.
    pub byte_length: u64,
    /// Closed effect direction.
    pub kind: FileEffectKind,
    /// Closed presence policy; imports are always required.
    pub presence: FileEffectPresence,
}

impl FileEffectRequest {
    /// Validates the immutable slot/path/digest/length envelope before RPC admission.
    ///
    /// # Errors
    ///
    /// Rejects malformed identity, undeclared path shape, non-canonical digest,
    /// and every file larger than 256 MiB.
    pub fn validate(&self) -> Result<(), &'static str> {
        let request_id_invalid = self.request_id.len() != 64
            || !self
                .request_id
                .bytes()
                .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'));
        let sandbox_invalid = self.sandbox_id.is_empty()
            || self.sandbox_id.len() > EFFECT_REFERENCE_MAX_BYTES
            || self.sandbox_id.contains(['/', '\\', '\r', '\n', '\0']);
        let mut slot_bytes = self.slot.bytes();
        let slot_invalid = self.slot.len() > 128
            || !slot_bytes
                .next()
                .is_some_and(|byte| byte.is_ascii_alphanumeric())
            || !slot_bytes
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'));
        let path_text = self.relative_path.to_str();
        let path_invalid = self.relative_path.as_os_str().is_empty()
            || self.relative_path.is_absolute()
            || path_text
                .is_none_or(|path| path.contains('\\') || path.chars().any(char::is_control))
            || self
                .relative_path
                .components()
                .any(|component| !matches!(component, Component::Normal(_)))
            || self.relative_path.components().collect::<PathBuf>() != self.relative_path;
        let digest_valid = self.sha256.strip_prefix("sha256:").is_some_and(|digest| {
            digest.len() == 64
                && digest
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
        });
        let file_facts_valid = match self.kind {
            FileEffectKind::ImportReference { executable } => {
                (!executable || self.slot == "worker-supply")
                    && self.presence == FileEffectPresence::Required
                    && digest_valid
                    && self.byte_length
                        <= if matches!(
                            self.slot.as_str(),
                            "artifact-input" | "turn-inputs" | "context"
                        ) {
                            crate::contract::Contract::FILE_BYTES
                        } else {
                            FILE_EFFECT_MAX_BYTES
                        }
            }
            FileEffectKind::ImportDirectory => {
                self.slot == "worker-supply" && self.presence == FileEffectPresence::Required
            }
            FileEffectKind::ExportFile => {
                self.sha256.is_empty()
                    && if self.artifact_submission {
                        self.byte_length >= 1
                            && self.byte_length <= crate::contract::Contract::FILE_BYTES + 1
                            && self.presence == FileEffectPresence::Optional
                    } else {
                        self.byte_length == FILE_EFFECT_MAX_BYTES
                    }
            }
        };
        if path_invalid {
            return Err("artifact_path_refused");
        }
        if request_id_invalid
            || sandbox_invalid
            || slot_invalid
            || path_invalid
            || !file_facts_valid
        {
            return Err("single-file effect envelope rejected");
        }
        Ok(())
    }

    /// Returns the one fixed helper argv; no caller-selected executable is accepted.
    pub fn helper_command(&self) -> Result<Vec<String>, &'static str> {
        self.validate()?;
        let mut command = vec![
            FILE_EFFECT_HELPER.to_string(),
            self.kind.wire_name().to_string(),
            "--slot".to_string(),
            self.slot.clone(),
            "--path".to_string(),
            self.relative_path.to_string_lossy().into_owned(),
        ];
        match self.kind {
            FileEffectKind::ImportReference { executable } => command.extend([
                "--length".to_string(),
                self.byte_length.to_string(),
                "--sha256".to_string(),
                self.sha256.clone(),
                "--entry-kind".to_string(),
                "file".to_string(),
                "--executable".to_string(),
                executable.to_string(),
            ]),
            FileEffectKind::ImportDirectory => {
                command.extend(["--entry-kind".to_string(), "directory".to_string()]);
            }
            FileEffectKind::ExportFile => {
                command.extend(["--max-length".to_string(), self.byte_length.to_string()])
            }
        }
        if self.artifact_submission {
            command.insert(command.len() - 2, "--artifact-submission".to_string());
        }
        if self.kind == FileEffectKind::ExportFile && self.presence == FileEffectPresence::Optional
        {
            if self.artifact_submission {
                command.insert(command.len() - 2, "--allow-missing".to_string());
            } else {
                command.push("--allow-missing".to_string());
            }
        }
        Ok(command)
    }
}

/// One completely verified export retained on disk for exact successor delivery.
pub struct RetainedExportResult {
    request_id: String,
    slot: String,
    relative_path: PathBuf,
    file: VerifiedFile,
}

impl RetainedExportResult {
    /// Correlated effect identity.
    pub fn request_id(&self) -> &str {
        &self.request_id
    }
    /// Declared output slot.
    pub fn slot(&self) -> &str {
        &self.slot
    }
    /// Normalized slot-relative output path.
    pub fn relative_path(&self) -> &Path {
        &self.relative_path
    }
    /// Exact original digest.
    pub fn sha256(&self) -> &str {
        self.file.digest()
    }
    /// Actual complete byte length.
    pub fn byte_length(&self) -> u64 {
        self.file.length()
    }
    /// Revalidates the retained source on every original or successor delivery.
    pub fn reader(&self) -> Result<std::fs::File, &'static str> {
        self.file
            .reader()
            .map_err(|_| "export staging integrity failed")
    }
}

/// Verifies a complete private source before invoking the fixed helper.
impl OpenSandboxBridge {
    pub const FILE_EFFECT_MAX_BYTES: u64 = FILE_EFFECT_MAX_BYTES;

    pub fn read_import_staging(
        source: &VerifiedFile,
        request: &FileEffectRequest,
    ) -> Result<std::fs::File, &'static str> {
        read_import_staging(source, request)
    }

    pub fn stage_export(
        request: &FileEffectRequest,
        stage: FileStage,
        terminal_barrier_proved: bool,
    ) -> Result<RetainedExportResult, &'static str> {
        stage_export(request, stage, terminal_barrier_proved)
    }
}

pub fn read_import_staging(
    source: &VerifiedFile,
    request: &FileEffectRequest,
) -> Result<std::fs::File, &'static str> {
    request.validate()?;
    if source.length() != request.byte_length || source.digest() != request.sha256 {
        return Err("import staging identity mismatch");
    }
    source
        .reader()
        .map_err(|_| "import staging integrity failed")
}

/// Settles a streamed export only after the existing helper completion and barrier proofs.
pub fn stage_export(
    request: &FileEffectRequest,
    stage: FileStage,
    terminal_barrier_proved: bool,
) -> Result<RetainedExportResult, &'static str> {
    request.validate()?;
    if request.kind != FileEffectKind::ExportFile
        || (!request.artifact_submission && !terminal_barrier_proved)
        || stage.length() > request.byte_length
    {
        return Err("file export terminal barrier or size invalid");
    }
    let file = stage
        .complete(None)
        .map_err(|_| "export staging unavailable")?;
    Ok(RetainedExportResult {
        request_id: request.request_id.clone(),
        slot: request.slot.clone(),
        relative_path: request.relative_path.clone(),
        file,
    })
}

/// Bounded ordered epoch-local runtime-produced candidate facts.
pub struct ProducedFactBuffer {
    epoch_id: String,
    facts: VecDeque<(Duration, Vec<u8>)>,
    bytes: usize,
    ended: bool,
}

impl ProducedFactBuffer {
    /// Creates an empty buffer owned by one Runtime Epoch identity.
    pub fn new(epoch_id: &str) -> Self {
        Self {
            epoch_id: epoch_id.to_string(),
            facts: VecDeque::new(),
            bytes: 0,
            ended: false,
        }
    }

    /// Appends one fact without exceeding the 8 MiB sandbox ceiling.
    ///
    /// # Errors
    ///
    /// Returns an error after epoch end or before an append would exceed the ceiling.
    pub fn push(&mut self, observed_at: Duration, fact: Vec<u8>) -> Result<(), &'static str> {
        if self.ended {
            return Err("produced-fact epoch ended");
        }
        let Some(bytes) = self.bytes.checked_add(fact.len()) else {
            return Err("produced-fact buffer full");
        };
        if bytes > PRODUCED_FACT_CAPACITY_BYTES {
            return Err("produced-fact buffer full");
        }
        self.bytes = bytes;
        self.facts.push_back((observed_at, fact));
        Ok(())
    }

    /// Removes all facts in insertion order while they remain inside the age bound.
    ///
    /// # Errors
    ///
    /// Returns an error without dropping data when the oldest fact is 300 seconds old.
    pub fn take(&mut self, now: Duration) -> Result<Vec<Vec<u8>>, &'static str> {
        if self.facts.front().is_some_and(|(observed_at, _)| {
            now.checked_sub(*observed_at)
                .is_some_and(|age| age >= PRODUCED_FACT_MAX_AGE)
        }) {
            return Err("produced-fact buffer expired");
        }
        self.bytes = 0;
        Ok(self.facts.drain(..).map(|(_, fact)| fact).collect())
    }

    /// Ends and clears the buffer only for its exact owning epoch.
    pub fn end_epoch(&mut self, epoch_id: &str) {
        if epoch_id == self.epoch_id {
            self.facts.clear();
            self.bytes = 0;
            self.ended = true;
        }
    }

    /// Returns whether no produced fact remains buffered.
    pub fn is_empty(&self) -> bool {
        self.facts.is_empty()
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::disallowed_methods, clippy::disallowed_types)]
    use std::io::ErrorKind;
    use std::path::PathBuf;
    use std::pin::Pin;
    use std::sync::Arc;
    use std::task::{Context, Poll, Waker};
    use std::time::Duration;

    use http::{Method, Request, Response, StatusCode};
    use openshell_sdk::raw::proto::{TcpForwardFrame, tcp_forward_frame};
    use tokio::io::{AsyncReadExt, AsyncWrite, AsyncWriteExt};
    use tokio::sync::{Notify, Semaphore, mpsc};

    use super::{
        BRIDGE_REESTABLISH_TARGET, BridgeBinding, BridgePredecessorFence,
        CAPABILITY_IN_FLIGHT_BYTES, CONNECTION_RECEIVE_WINDOW_BYTES, EffectCarriage,
        FILE_EFFECT_MAX_BYTES, FileEffectKind, FileEffectPresence, FileEffectRequest,
        HTTP2_PRIORITY_ENABLED, INFERENCE_IN_FLIGHT_BYTES, MAX_INFERENCE_WRITE_BYTES,
        NANOHOST_CONTROL_IN_FLIGHT_BYTES, NESTED_MAX_CONCURRENT_STREAMS,
        OUTER_MAX_CONCURRENT_STREAMS, PER_STREAM_RECEIVE_WINDOW_BYTES, ProducedFactBuffer,
        RouteFamily, TcpForwardByteStream, WORKER_CONTROL_IN_FLIGHT_BYTES, route_family,
        route_stream_limit, serve_sandbox_http2,
    };

    #[test]
    fn wp4_transport_capacity_composes_and_routes_only_declared_families() {
        assert_eq!(route_stream_limit(RouteFamily::WorkerControl), 4);
        assert_eq!(route_stream_limit(RouteFamily::Inference), 8);
        assert_eq!(route_stream_limit(RouteFamily::Capabilities), 4);
        assert_eq!(NESTED_MAX_CONCURRENT_STREAMS, 16);
        assert_eq!(OUTER_MAX_CONCURRENT_STREAMS, 18);
        for (family, family_ceiling) in [
            (RouteFamily::WorkerControl, WORKER_CONTROL_IN_FLIGHT_BYTES),
            (RouteFamily::Inference, INFERENCE_IN_FLIGHT_BYTES),
            (RouteFamily::Capabilities, CAPABILITY_IN_FLIGHT_BYTES),
        ] {
            assert_eq!(family_ceiling % PER_STREAM_RECEIVE_WINDOW_BYTES, 0);
            assert_eq!(
                route_stream_limit(family),
                family_ceiling / PER_STREAM_RECEIVE_WINDOW_BYTES
            );
        }
        let nested_reserved =
            WORKER_CONTROL_IN_FLIGHT_BYTES + INFERENCE_IN_FLIGHT_BYTES + CAPABILITY_IN_FLIGHT_BYTES;
        assert_eq!(
            NESTED_MAX_CONCURRENT_STREAMS as usize,
            route_stream_limit(RouteFamily::WorkerControl)
                + route_stream_limit(RouteFamily::Inference)
                + route_stream_limit(RouteFamily::Capabilities)
        );
        assert_eq!(nested_reserved, 4 * 1024 * 1024);
        assert_eq!(
            nested_reserved + NANOHOST_CONTROL_IN_FLIGHT_BYTES,
            4608 * 1024
        );
        assert!(nested_reserved < CONNECTION_RECEIVE_WINDOW_BYTES);
        assert_eq!(
            OUTER_MAX_CONCURRENT_STREAMS as usize,
            NESTED_MAX_CONCURRENT_STREAMS as usize
                + NANOHOST_CONTROL_IN_FLIGHT_BYTES / PER_STREAM_RECEIVE_WINDOW_BYTES
        );
        assert!(
            nested_reserved + NANOHOST_CONTROL_IN_FLIGHT_BYTES < CONNECTION_RECEIVE_WINDOW_BYTES
        );
        assert!(MAX_INFERENCE_WRITE_BYTES <= PER_STREAM_RECEIVE_WINDOW_BYTES);
        assert!(!HTTP2_PRIORITY_ENABLED);
        assert_eq!(
            route_family("/worker-control/heartbeat"),
            Ok(RouteFamily::WorkerControl)
        );
        assert_eq!(
            route_family("/inference/v1/responses"),
            Ok(RouteFamily::Inference)
        );
        assert_eq!(
            route_family("/capabilities/calls"),
            Ok(RouteFamily::Capabilities)
        );
        assert!(route_family("https://nanocore.example/worker-control/heartbeat").is_err());
        assert!(route_family("/gateway/forward").is_err());
    }

    /// Real bridge admission must recover all four control slots when the nested peer cancels a stalled outer exchange.
    #[tokio::test]
    async fn cancelled_nested_control_releases_forwarding_and_family_permits() {
        for relay_started in [false, true] {
            tokio::time::timeout(Duration::from_secs(5), async {
                let projection = super::OuterRouteProjection::new();
                let (outer_client_io, outer_server_io) = tokio::io::duplex(256 * 1024);
                let (seen_tx, mut seen_rx) = mpsc::unbounded_channel();
                let (reset_tx, mut reset_rx) = mpsc::unbounded_channel();
                let outer_server = tokio::spawn(async move {
                    let mut connection = h2::server::handshake(outer_server_io).await.unwrap();
                    while let Some(incoming) = connection.accept().await {
                        let (request, mut respond) = incoming.unwrap();
                        let seen_tx = seen_tx.clone();
                        let reset_tx = reset_tx.clone();
                        tokio::spawn(async move {
                            let fresh = request.uri().path() == "/worker-control/fresh";
                            let mut body = request.into_body();
                            let mut request_bytes = Vec::new();
                            while let Some(chunk) = body.data().await {
                                let chunk = chunk.unwrap();
                                request_bytes.extend_from_slice(&chunk);
                                body.flow_control().release_capacity(chunk.len()).unwrap();
                            }
                            assert_eq!(request_bytes, b"control request");
                            if fresh {
                                let mut output = respond.send_response(
                                    Response::builder().status(StatusCode::OK)
                                        .header("x-forwarded", "complete").body(()).unwrap(), false,
                                ).unwrap();
                                output.send_data(bytes::Bytes::from_static(b"complete response"), true).unwrap();
                            } else if relay_started {
                                let mut output = respond.send_response(
                                    Response::builder().status(StatusCode::OK).body(()).unwrap(), false,
                                ).unwrap();
                                output.send_data(bytes::Bytes::from_static(b"partial response"), false).unwrap();
                                seen_tx.send(()).unwrap();
                                let reset = std::future::poll_fn(|cx| output.poll_reset(cx)).await;
                                reset_tx.send(reset).unwrap();
                            } else {
                                seen_tx.send(()).unwrap();
                                let reset = std::future::poll_fn(|cx| respond.poll_reset(cx)).await;
                                reset_tx.send(reset).unwrap();
                            }
                        });
                    }
                });
                let (outer_sender, outer_connection) = h2::client::handshake(outer_client_io).await.unwrap();
                let outer_driver = tokio::spawn(outer_connection);
                projection.bind_transport(
                    1,
                    "http://core.test",
                    std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0)),
                    crate::exec_core::EpochCancelToken::new(),
                    move |request, end_of_stream| {
                        let outer_sender = outer_sender.clone();
                        async move {
                            let mut ready = outer_sender
                                .ready()
                                .await
                                .map_err(|_| "outer session connection closed")?;
                            ready
                                .send_request(request, end_of_stream)
                                .map_err(|_| "outer session send failed")
                        }
                    },
                );

                // Reuse the stock-frame adapter and in-memory H2 facilities from the admission regression below.
                let (inbound_tx, inbound_rx) = mpsc::channel(16);
                let (outbound_tx, mut outbound_rx) = mpsc::channel::<TcpForwardFrame>(16);
                let (client_io, wire_io) = tokio::io::duplex(256 * 1024);
                let (mut wire_read, mut wire_write) = tokio::io::split(wire_io);
                let inbound_pump = tokio::spawn(async move {
                    let mut buffer = vec![0_u8; 64 * 1024];
                    loop {
                        let count = wire_read.read(&mut buffer).await.unwrap();
                        if count == 0 { break; }
                        inbound_tx.send(Ok(TcpForwardFrame {
                            payload: Some(tcp_forward_frame::Payload::Data(buffer[..count].to_vec())),
                        })).await.unwrap();
                    }
                });
                let outbound_pump = tokio::spawn(async move {
                    while let Some(frame) = outbound_rx.recv().await {
                        if let Some(tcp_forward_frame::Payload::Data(data)) = frame.payload {
                            wire_write.write_all(&data).await.unwrap();
                        }
                    }
                });
                let (done_tx, mut done_rx) = mpsc::unbounded_channel();
                let server = tokio::spawn(async move {
                    let mut stream = TcpForwardByteStream::new(inbound_rx, outbound_tx);
                    serve_sandbox_http2(&mut stream, "binding", move |family, request, respond| {
                        let projection = projection.clone();
                        let done_tx = done_tx.clone();
                        async move {
                            let result = projection.forward(family, request, respond, "binding", "sandbox-binding").await;
                            done_tx.send(result).unwrap();
                        }
                    }).await
                });
                let (mut client, connection) = h2::client::handshake(client_io).await.unwrap();
                let client_driver = tokio::spawn(connection);
                let mut held_responses = Vec::new();
                let mut held_bodies = Vec::new();
                for index in 0..4 {
                    let request = Request::builder().method(Method::POST)
                        .uri(format!("http://sandbox-integration:80/worker-control/stalled/{index}"))
                        .body(()).unwrap();
                    let (response, mut output) = client.send_request(request, false).unwrap();
                    output.send_data(bytes::Bytes::from_static(b"control request"), true).unwrap();
                    seen_rx.recv().await.unwrap();
                    let response_body = if relay_started {
                        let response = response.await.unwrap();
                        assert_eq!(response.status(), StatusCode::OK);
                        let mut body = response.into_body();
                        let chunk = body.data().await.unwrap().unwrap();
                        assert_eq!(chunk, b"partial response"[..]);
                        body.flow_control().release_capacity(chunk.len()).unwrap();
                        Some(body)
                    } else {
                        // Retain the pending response so only the explicit client reset cancels it.
                        held_responses.push(response);
                        None
                    };
                    output.send_reset(h2::Reason::CANCEL);
                    if let Some(body) = response_body { held_bodies.push(body); }
                }
                // A bounded wait lets the real H2 cancellation traverse both connections; on the base it expires with all four handlers still holding permits.
                let released = tokio::time::timeout(Duration::from_millis(100), async {
                    let mut resets = Vec::new();
                    let mut completions = Vec::new();
                    for _ in 0..4 {
                        resets.push(reset_rx.recv().await.unwrap());
                        completions.push(done_rx.recv().await.unwrap());
                    }
                    (resets, completions)
                }).await;
                let request = Request::builder().method(Method::POST)
                    .uri("http://sandbox-integration:80/worker-control/fresh").body(()).unwrap();
                let (fresh, mut output) = client.send_request(request, false).unwrap();
                output.send_data(bytes::Bytes::from_static(b"control request"), true).unwrap();
                let fresh = fresh.await.unwrap();
                assert_eq!(fresh.status(), StatusCode::OK, "fifth control request must be admitted after four cancellations; relay_started={relay_started}");
                assert_eq!(fresh.headers()["x-forwarded"], "complete");
                let mut body = fresh.into_body();
                let mut response_bytes = Vec::new();
                while let Some(chunk) = body.data().await {
                    let chunk = chunk.unwrap();
                    response_bytes.extend_from_slice(&chunk);
                    body.flow_control().release_capacity(chunk.len()).unwrap();
                }
                assert_eq!(response_bytes, b"complete response");
                let (resets, completions) = released.expect("outer exchanges and forwarding tasks must end promptly");
                for reset in resets { assert_eq!(reset.unwrap(), h2::Reason::CANCEL); }
                for completion in completions { assert!(completion.is_err()); }
                assert_eq!(done_rx.recv().await, Some(Ok(false)));
                drop(held_responses);
                drop(held_bodies);
                client_driver.abort();
                server.abort();
                inbound_pump.abort();
                outbound_pump.abort();
                outer_driver.abort();
                outer_server.abort();
            }).await.expect("cancelled forwarding regression must settle");
        }
    }

    /// Captures the real journal owner while the capacity fixture proves pre-forwarding heartbeat refusal.
    #[test]
    fn nested_control_saturation_journals_one_correlated_refusal() {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "epoch_runtime::sandbox_bridge::tests::wp4_fixed_node_h2_reserves_worker_control_under_inference_saturation",
                "--nocapture",
            ])
            .output()
            .expect("capacity fixture process must run");
        assert!(
            output.status.success(),
            "capacity fixture failed: {output:?}"
        );
        let stderr = String::from_utf8(output.stderr).unwrap();
        let lines: Vec<_> = stderr
            .lines()
            .filter(|line| line.starts_with("nanohost carriage refusal family=worker_control "))
            .collect();
        assert_eq!(
            lines,
            [
                "nanohost carriage refusal family=worker_control binding=\"binding\" stream=11 status=429 code=nested_route_family_saturated"
            ]
        );
    }

    #[tokio::test]
    async fn wp4_fixed_node_h2_reserves_worker_control_under_inference_saturation() {
        tokio::time::timeout(Duration::from_secs(5), async {
            let (inbound_tx, inbound_rx) = mpsc::channel(16);
            let (outbound_tx, mut outbound_rx) = mpsc::channel::<TcpForwardFrame>(16);
            let (client_io, wire_io) = tokio::io::duplex(256 * 1024);
            let (mut wire_read, mut wire_write) = tokio::io::split(wire_io);
            let inbound_pump = tokio::spawn(async move {
                let mut buffer = vec![0_u8; 64 * 1024];
                loop {
                    let count = wire_read
                        .read(&mut buffer)
                        .await
                        .expect("in-memory client bytes must remain readable");
                    if count == 0 {
                        break;
                    }
                    inbound_tx
                        .send(Ok(TcpForwardFrame {
                            payload: Some(tcp_forward_frame::Payload::Data(
                                buffer[..count].to_vec(),
                            )),
                        }))
                        .await
                        .expect("client bytes must enter the stock frame adapter");
                }
            });
            let outbound_pump = tokio::spawn(async move {
                while let Some(frame) = outbound_rx.recv().await {
                    if let Some(tcp_forward_frame::Payload::Data(data)) = frame.payload {
                        wire_write
                            .write_all(&data)
                            .await
                            .expect("server bytes must reach the in-memory client");
                    }
                }
            });
            let (handled_tx, mut handled_rx) = mpsc::unbounded_channel();
            let release_control = Arc::new(Semaphore::new(0));
            let server_release_control = Arc::clone(&release_control);
            let release_inference = Arc::new(Notify::new());
            let server_release_inference = Arc::clone(&release_inference);
            let release_capabilities = Arc::new(Semaphore::new(0));
            let server_release_capabilities = Arc::clone(&release_capabilities);
            let server = tokio::spawn(async move {
                let mut stream = TcpForwardByteStream::new(inbound_rx, outbound_tx);
                serve_sandbox_http2(&mut stream, "binding", move |family, request, mut respond| {
                    let handled_tx = handled_tx.clone();
                    let release_control = Arc::clone(&server_release_control);
                    let release_inference = Arc::clone(&server_release_inference);
                    let release_capabilities = Arc::clone(&server_release_capabilities);
                    async move {
                        handled_tx
                            .send((family, request.uri().to_string()))
                            .expect("handler observation channel must remain open");
                        if request.uri().path().starts_with("/worker-control/held/") {
                            release_control.acquire().await.expect("control release").forget();
                        }
                        if family == RouteFamily::Inference {
                            release_inference.notified().await;
                        }
                        // Keep the selected catalog response body open after headers; all other startup exchanges wait before headers.
                        let hold_capability = family == RouteFamily::Capabilities
                            && request.uri().path() != "/capabilities/mcp/fresh";
                        let hold_body = request.uri().path() == "/capabilities/mcp/catalog";
                        if hold_capability && !hold_body {
                            release_capabilities.acquire().await.expect("startup release").forget();
                        }
                        let mut output = respond
                            .send_response(
                                Response::builder()
                                    .status(StatusCode::OK)
                                    .body(())
                                    .expect("fixed response must build"),
                                !hold_body,
                            )
                            .expect("handler response must remain writable");
                        if hold_body {
                            release_capabilities.acquire().await.expect("response-body release").forget();
                            output.send_data(bytes::Bytes::from_static(b"catalog response"), true)
                                .expect("held response body must complete");
                        }
                    }
                })
                .await
            });
            let (mut client, connection) = h2::client::handshake(client_io)
                .await
                .expect("in-memory standard H2 handshake must succeed");
            let client_driver = tokio::spawn(connection);

            let accepted = Request::builder()
                .method(Method::GET)
                .uri("http://sandbox-integration:80/worker-control/heartbeat")
                .body(())
                .expect("fixed Node H2 request must build");
            let (accepted, _) = client
                .send_request(accepted, true)
                .expect("fixed Node H2 request must be sent");
            assert_eq!(
                accepted.await.expect("fixed Node H2 response").status(),
                StatusCode::OK
            );
            assert_eq!(
                handled_rx.recv().await,
                Some((
                    RouteFamily::WorkerControl,
                    "http://sandbox-integration:80/worker-control/heartbeat".into()
                ))
            );

            // Four active control exchanges exhaust the nested gate before forwarding is entered.
            let mut held_control = Vec::new();
            for index in 0..4 {
                let uri = format!("http://sandbox-integration:80/worker-control/held/{index}");
                let request = Request::builder().method(Method::POST).uri(&uri).body(()).unwrap();
                let (response, _) = client.send_request(request, true).unwrap();
                held_control.push(response);
                assert_eq!(handled_rx.recv().await, Some((RouteFamily::WorkerControl, uri)));
            }
            let request = Request::builder().method(Method::POST)
                .uri("http://sandbox-integration:80/worker-control/heartbeat").body(()).unwrap();
            let (refused, output) = client.send_request(request, true).unwrap();
            assert_eq!(output.stream_id().as_u32(), 11, "journal regression's refused stream");
            let mut refused = refused.await.expect("immediate heartbeat refusal");
            assert_eq!(refused.status(), StatusCode::TOO_MANY_REQUESTS);
            assert!(refused.body_mut().data().await.is_none(), "429 must be empty");
            assert!(handled_rx.try_recv().is_err(), "refused heartbeat must have zero forwarding");
            release_control.add_permits(4);
            for response in held_control {
                assert_eq!(response.await.unwrap().status(), StatusCode::OK);
            }

            let mut saturated_inference = Vec::new();
            for request_index in 0..8 {
                let request = Request::builder()
                    .method(Method::POST)
                    .uri(format!(
                        "http://sandbox-integration:80/inference/v1/responses/{request_index}"
                    ))
                    .body(())
                    .expect("inference request must build");
                let (response, _) = client
                    .send_request(request, true)
                    .expect("reserved inference request must be sent");
                saturated_inference.push(response);
            }
            for request_index in 0..8 {
                assert_eq!(
                    handled_rx.recv().await,
                    Some((
                        RouteFamily::Inference,
                        format!(
                            "http://sandbox-integration:80/inference/v1/responses/{request_index}"
                        )
                    ))
                );
            }

            let overflow = Request::builder()
                .method(Method::POST)
                .uri("http://sandbox-integration:80/inference/v1/responses/overflow")
                .body(())
                .expect("overflow inference request must build");
            let (overflow, _) = client
                .send_request(overflow, true)
                .expect("overflow inference request must reach family admission");
            assert_eq!(
                overflow
                    .await
                    .expect("overflow inference response")
                    .status(),
                StatusCode::TOO_MANY_REQUESTS
            );

            // The two always-supplied built-ins and one catalog server must initialize concurrently without retry.
            let mut held_capabilities = Vec::new();
            let mut catalog_body = None;
            for server_id in ["openkit-generative", "openkit-work", "catalog", "additional"] {
                let uri = format!("http://sandbox-integration:80/capabilities/mcp/{server_id}");
                let request = Request::builder().method(Method::POST).uri(&uri)
                    .header("content-type", "application/json").body(())
                    .expect("concurrent capability request must build");
                let (mut response, mut body) = client.send_request(request, false)
                    .expect("concurrent capability request must reach admission");
                body.send_data(bytes::Bytes::from_static(br#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"startup-regression","version":"1"}}}"#), true)
                    .expect("initialize request body must be sent");
                tokio::select! {
                    biased;
                    arrival = handled_rx.recv() => {
                        assert_eq!(arrival, Some((RouteFamily::Capabilities, uri)));
                    }
                    result = &mut response => {
                        assert_eq!(result.expect("startup response").status(), StatusCode::OK,
                            "the third overlapping supplied MCP initialize must be admitted without retry");
                        panic!("a held startup exchange completed before its handler arrival");
                    }
                }
                if server_id == "catalog" {
                    let response = response.await.expect("catalog response headers");
                    assert_eq!(response.status(), StatusCode::OK);
                    assert!(!response.body().is_end_stream(), "headers do not complete an exchange");
                    catalog_body = Some(response.into_body());
                } else {
                    held_capabilities.push(response);
                }
            }
            assert_eq!(held_capabilities.len() + usize::from(catalog_body.is_some()), 4);
            let overflow = Request::builder().method(Method::POST)
                .uri("http://sandbox-integration:80/capabilities/mcp/overflow").body(())
                .expect("fifth capability request must build");
            let (overflow, _) = client.send_request(overflow, true)
                .expect("fifth capability request must reach admission");
            let mut overflow = overflow.await.expect("immediate capability refusal");
            assert_eq!(overflow.status(), StatusCode::TOO_MANY_REQUESTS);
            assert!(overflow.body_mut().data().await.is_none(), "429 must be empty");
            assert!(handled_rx.try_recv().is_err(), "refused request must not enter the handler");

            let reserved_worker_control = Request::builder()
                .method(Method::POST)
                .uri("http://sandbox-integration:80/worker-control/harness/poll")
                .body(())
                .expect("worker-control request must build");
            let (reserved_worker_control, _) = client
                .send_request(reserved_worker_control, true)
                .expect("worker-control request must remain sendable");
            assert_eq!(
                reserved_worker_control
                    .await
                    .expect("reserved worker-control response")
                    .status(),
                StatusCode::OK
            );
            assert_eq!(
                handled_rx.recv().await,
                Some((
                    RouteFamily::WorkerControl,
                    "http://sandbox-integration:80/worker-control/harness/poll".into()
                ))
            );

            // Completion, including the open catalog response body, returns all four permits.
            release_capabilities.add_permits(4);
            for response in held_capabilities {
                assert_eq!(response.await.expect("released capability response").status(), StatusCode::OK);
            }
            let mut catalog_body = catalog_body.expect("catalog body remains held");
            let data = catalog_body.data().await.expect("catalog body chunk").expect("catalog body bytes");
            assert_eq!(data.as_ref(), b"catalog response");
            catalog_body.flow_control().release_capacity(data.len()).expect("catalog body consumed");
            assert!(catalog_body.data().await.is_none());
            let fresh = Request::builder().method(Method::POST)
                .uri("http://sandbox-integration:80/capabilities/mcp/fresh").body(())
                .expect("fresh capability request must build");
            let (fresh, _) = client.send_request(fresh, true).expect("fresh request after release");
            assert_eq!(fresh.await.expect("fresh capability response").status(), StatusCode::OK);
            assert_eq!(handled_rx.recv().await, Some((RouteFamily::Capabilities,
                "http://sandbox-integration:80/capabilities/mcp/fresh".into())));

            release_inference.notify_waiters();
            for response in saturated_inference {
                assert_eq!(
                    response
                        .await
                        .expect("admitted inference response")
                        .status(),
                    StatusCode::OK
                );
            }

            for request in [
                Request::builder()
                    .method(Method::GET)
                    .uri("https://sandbox-integration:80/worker-control/heartbeat")
                    .body(())
                    .expect("wrong-scheme request must build"),
                Request::builder()
                    .method(Method::GET)
                    .uri("http://wrong-integration:80/worker-control/heartbeat")
                    .body(())
                    .expect("wrong-authority request must build"),
                Request::builder()
                    .method(Method::CONNECT)
                    .uri("sandbox-integration:80")
                    .body(())
                    .expect("CONNECT request must build"),
            ] {
                let (rejected, _) = client
                    .send_request(request, true)
                    .expect("fail-closed request must reach the H2 route guard");
                assert_eq!(
                    rejected.await.expect("fail-closed H2 response").status(),
                    StatusCode::BAD_REQUEST
                );
                assert!(handled_rx.try_recv().is_err());
            }

            drop(client);
            client_driver.abort();
            server.abort();
            inbound_pump.abort();
            outbound_pump.abort();
        })
        .await
        .expect("nested H2 family admission must settle within five seconds");
    }

    #[tokio::test]
    async fn wp4_tcp_forward_data_segmentation_preserves_bytes_and_definite_eof() {
        let expected = b"arbitrary DATA boundaries remain transport-transparent";
        for segments in [
            vec![expected.to_vec()],
            expected.iter().map(|byte| vec![*byte]).collect(),
            vec![
                Vec::new(),
                expected[..3].to_vec(),
                expected[3..17].to_vec(),
                Vec::new(),
                expected[17..].to_vec(),
            ],
        ] {
            let (inbound_tx, inbound_rx) = mpsc::channel(segments.len() + 1);
            let (outbound_tx, _outbound_rx) = mpsc::channel(1);
            let mut stream = TcpForwardByteStream::new(inbound_rx, outbound_tx);
            for data in segments {
                inbound_tx
                    .send(Ok(TcpForwardFrame {
                        payload: Some(tcp_forward_frame::Payload::Data(data)),
                    }))
                    .await
                    .expect("legal DATA frame must enter the adapter");
            }
            drop(inbound_tx);

            let mut actual = Vec::new();
            let mut read_buffer = [0_u8; 3];
            loop {
                let count = stream
                    .read(&mut read_buffer)
                    .await
                    .expect("legal DATA segmentation must remain readable");
                if count == 0 {
                    break;
                }
                actual.extend_from_slice(&read_buffer[..count]);
            }
            assert_eq!(actual, expected);
        }
    }

    #[tokio::test]
    async fn wp4_tcp_forward_write_waits_for_capacity_then_resumes_and_cancels_cleanly() {
        let (inbound_tx, inbound_rx) = mpsc::channel(1);
        let (outbound_tx, mut outbound_rx) = mpsc::channel(1);
        outbound_tx
            .send(TcpForwardFrame {
                payload: Some(tcp_forward_frame::Payload::Data(b"occupied".to_vec())),
            })
            .await
            .expect("fixture must fill the bounded outbound channel");
        let mut stream = TcpForwardByteStream::new(inbound_rx, outbound_tx.clone());
        let mut context = Context::from_waker(Waker::noop());
        assert!(matches!(
            Pin::new(&mut stream).poll_write(&mut context, b"resumed"),
            Poll::Pending
        ));

        assert!(outbound_rx.recv().await.is_some());
        assert!(matches!(
            Pin::new(&mut stream).poll_write(&mut context, b"resumed"),
            Poll::Ready(Ok(7))
        ));
        assert!(matches!(
            outbound_rx.recv().await.and_then(|frame| frame.payload),
            Some(tcp_forward_frame::Payload::Data(data)) if data == b"resumed"
        ));

        outbound_tx
            .send(TcpForwardFrame {
                payload: Some(tcp_forward_frame::Payload::Data(b"occupied-again".to_vec())),
            })
            .await
            .expect("fixture must refill the bounded outbound channel");
        assert!(matches!(
            Pin::new(&mut stream).poll_write(&mut context, b"blocked"),
            Poll::Pending
        ));
        stream.cancel();
        assert!(stream.is_cancelled());
        assert!(
            inbound_tx
                .send(Ok(TcpForwardFrame {
                    payload: Some(tcp_forward_frame::Payload::Data(b"late".to_vec())),
                }))
                .await
                .is_err()
        );
        assert_eq!(
            stream
                .read(&mut [0_u8; 1])
                .await
                .expect("cancelled reads must close definitively"),
            0
        );
        assert_eq!(
            stream
                .write(b"late")
                .await
                .expect_err("cancelled writes must fail definitively")
                .kind(),
            ErrorKind::BrokenPipe
        );

        let (buffered_tx, buffered_rx) = mpsc::channel(1);
        let (discard_tx, _discard_rx) = mpsc::channel(1);
        let mut buffered = TcpForwardByteStream::new(buffered_rx, discard_tx);
        buffered_tx
            .send(Ok(TcpForwardFrame {
                payload: Some(tcp_forward_frame::Payload::Data(b"buffered".to_vec())),
            }))
            .await
            .expect("fixture DATA must enter the adapter");
        let mut first = [0_u8; 1];
        buffered
            .read_exact(&mut first)
            .await
            .expect("fixture must leave unread DATA buffered");
        buffered.cancel();
        assert_eq!(
            buffered
                .read(&mut [0_u8; 1])
                .await
                .expect("cancellation must discard unread DATA"),
            0
        );
    }

    #[tokio::test]
    async fn wp4_tcp_forward_status_error_is_not_misreported_as_eof() {
        let (error_tx, error_rx) = mpsc::channel(1);
        let (discard_tx, _discard_rx) = mpsc::channel(1);
        let mut failed = TcpForwardByteStream::new(error_rx, discard_tx);
        error_tx
            .send(Err(tonic::Status::unavailable("forward stream failed")))
            .await
            .expect("status must enter the adapter");
        assert_eq!(
            failed
                .read(&mut [0_u8; 1])
                .await
                .expect_err("status must fail bytes")
                .kind(),
            ErrorKind::ConnectionAborted
        );
    }

    #[test]
    fn wp4_produced_facts_are_ordered_bounded_and_epoch_local() {
        let mut facts = ProducedFactBuffer::new("epoch-a");
        facts
            .push(Duration::ZERO, b"first".to_vec())
            .expect("first fact");
        facts
            .push(Duration::from_secs(1), b"second".to_vec())
            .expect("second fact");
        assert_eq!(
            facts
                .take(Duration::from_secs(2))
                .expect("facts inside age bound"),
            vec![b"first".to_vec(), b"second".to_vec()]
        );
        assert!(
            facts
                .push(Duration::ZERO, vec![0_u8; 8 * 1024 * 1024 + 1])
                .is_err()
        );
        let mut expired = ProducedFactBuffer::new("epoch-a");
        expired
            .push(Duration::ZERO, b"stale".to_vec())
            .expect("stale fixture");
        assert!(expired.take(Duration::from_secs(300)).is_err());
        expired.end_epoch("epoch-a");
        assert!(expired.is_empty());
        assert!(
            expired
                .push(Duration::from_secs(1), b"late".to_vec())
                .is_err()
        );
    }

    #[test]
    fn wp4_successor_waits_for_exact_predecessor_closure_without_replay_or_second_pair() {
        let binding = BridgeBinding {
            epoch_id: "epoch-a".into(),
            gateway_id: "gateway-a".into(),
            lease_id: "lease-a".into(),
            package_snapshot_id: "package-a".into(),
            route_bindings_digest: "routes-a".into(),
            sandbox_principal: "sandbox-a".into(),
            supervisor_session_id: "supervisor-a".into(),
        };
        let mut fence = BridgePredecessorFence::new(binding.clone());
        assert!(fence.begin_successor(binding.clone()).is_err());
        fence.close_predecessor();
        let successor = fence
            .begin_successor(binding)
            .expect("closed predecessor admits successor");
        assert_eq!(successor.current_pair_count(), 1);
        assert_eq!(successor.replayed_request_count(), 0);
        assert_eq!(BRIDGE_REESTABLISH_TARGET, Duration::from_secs(30));
        assert_eq!(
            super::BRIDGE_REESTABLISH_HARD_BOUND,
            Duration::from_secs(120)
        );
    }

    /// Fixed import arguments retain exact file facts and only normalized executable flags.
    #[test]
    fn physical_skill_import_file_argv_preserves_executable() {
        let mut request = FileEffectRequest {
            artifact_submission: false,
            request_id: "a".repeat(64),
            sandbox_id: "sandbox".into(),
            slot: "worker-supply".into(),
            relative_path: PathBuf::from("session/supply/inputs/skill/script"),
            sha256: format!("sha256:{}", "a".repeat(64)),
            byte_length: 3,
            kind: FileEffectKind::ImportReference { executable: false },
            presence: FileEffectPresence::Required,
        };
        for executable in [false, true] {
            request.kind = FileEffectKind::ImportReference { executable };
            let command = request.helper_command().unwrap();
            assert_eq!(
                command,
                [
                    super::FILE_EFFECT_HELPER.to_string(),
                    "reference.import".into(),
                    "--slot".into(),
                    "worker-supply".into(),
                    "--path".into(),
                    "session/supply/inputs/skill/script".into(),
                    "--length".into(),
                    "3".into(),
                    "--sha256".into(),
                    request.sha256.clone(),
                    "--entry-kind".into(),
                    "file".into(),
                    "--executable".into(),
                    executable.to_string(),
                ]
            );
            request.slot = "context".into();
            assert_eq!(request.validate().is_ok(), !executable);
            request.slot = "worker-supply".into();
        }
    }

    /// Directories carry no file arguments and cannot expand another slot's authority.
    #[test]
    fn physical_skill_import_directory_argv_is_closed() {
        let mut request = FileEffectRequest {
            artifact_submission: false,
            request_id: "b".repeat(64),
            sandbox_id: "sandbox".into(),
            slot: "worker-supply".into(),
            relative_path: PathBuf::from("session/supply/inputs/skill/empty"),
            sha256: String::new(),
            byte_length: 0,
            kind: FileEffectKind::ImportDirectory,
            presence: FileEffectPresence::Required,
        };
        assert_eq!(
            request.helper_command().unwrap(),
            [
                super::FILE_EFFECT_HELPER,
                "reference.import",
                "--slot",
                "worker-supply",
                "--path",
                "session/supply/inputs/skill/empty",
                "--entry-kind",
                "directory",
            ]
        );
        for slot in ["package-config", "context", "turn-inputs", "main-worktree"] {
            request.slot = slot.into();
            assert!(request.helper_command().is_err());
        }
        request.slot = "worker-supply".into();
        request.relative_path = PathBuf::from("../escape");
        assert!(request.helper_command().is_err());
    }

    /// Exercises the current capture/staging boundary without a live Sandbox.
    #[test]
    fn synchronous_artifact_live_export_stages_one_bounded_output_without_terminal_proof() {
        use sha2::{Digest, Sha256};

        let root =
            crate::exec_core::StagedTempDir::create(&std::env::temp_dir(), "live-export").unwrap();
        let request = FileEffectRequest::new_export(
            true,
            "e".repeat(64),
            crate::contract::Contract::sandbox_name("sbxi_019af584-1234-7abc-8123-456789abcded")
                .unwrap(),
            "turn-output".into(),
            PathBuf::from("launch-1/outputs/report.md"),
            17,
            true,
        );
        let mut stage = crate::exec_core::FileStage::create(root.path(), request.byte_length, 0)
            .expect("private file stage");
        let bytes = b"finished report";
        std::io::Write::write_all(&mut stage, bytes).expect("bounded export bytes");
        let retained = super::OpenSandboxBridge::stage_export(&request, stage, false)
            .expect("live Artifact capture without terminal proof");
        assert_eq!(retained.request_id(), request.request_id);
        assert_eq!(retained.slot(), request.slot);
        assert_eq!(retained.relative_path(), request.relative_path);
        assert_eq!(retained.byte_length(), bytes.len() as u64);
        assert_eq!(
            retained.sha256(),
            format!("sha256:{:x}", Sha256::digest(bytes))
        );
        let mut delivered = Vec::new();
        std::io::Read::read_to_end(&mut retained.reader().unwrap(), &mut delivered).unwrap();
        assert_eq!(delivered, bytes);
    }

    #[test]
    fn synchronous_artifact_export_passes_core_selected_reader_bound() {
        let request = FileEffectRequest {
            artifact_submission: true,
            request_id: "f".repeat(64),
            sandbox_id: "sandbox-live".into(),
            slot: "main-worktree".into(),
            relative_path: PathBuf::from("slot-a/report.md"),
            sha256: String::new(),
            byte_length: 17,
            kind: FileEffectKind::ExportFile,
            presence: FileEffectPresence::Optional,
        };
        let command = request
            .helper_command()
            .expect("Core-selected remaining-capacity bound must be admitted");
        assert_eq!(command.last().map(String::as_str), Some("17"));
    }

    #[test]
    fn synchronous_artifact_outside_slot_path_has_typed_refusal() {
        let request = FileEffectRequest {
            artifact_submission: false,
            request_id: "d".repeat(64),
            sandbox_id: "sandbox-live".into(),
            slot: "main-worktree".into(),
            relative_path: PathBuf::from("../outside/report.md"),
            sha256: String::new(),
            byte_length: FILE_EFFECT_MAX_BYTES,
            kind: FileEffectKind::ExportFile,
            presence: FileEffectPresence::Required,
        };
        assert_eq!(request.validate(), Err("artifact_path_refused"));
    }

    #[test]
    fn wp5_effect_carriage_returns_only_bounded_references_and_cancels_definitively() {
        let mut reference = EffectCarriage::reference(
            "request-bridge",
            "nanohost://sandbox/sandbox-a/output/result.json",
            4096,
        )
        .expect("bounded non-secret reference");
        assert_eq!(reference.request_id(), "request-bridge");
        assert_eq!(reference.byte_length(), 4096);
        assert!(EffectCarriage::inline_control_bytes("request-inline", vec![0_u8; 1]).is_err());
        assert!(EffectCarriage::reference("request-empty", "", 1).is_err());
        reference.cancel();
        assert!(reference.is_cancelled());
        assert!(reference.complete().is_err());

        let optional_export = FileEffectRequest {
            artifact_submission: false,
            request_id: "a".repeat(64),
            sandbox_id: "sandbox-a".into(),
            slot: "session".into(),
            relative_path: PathBuf::from("workspace-changes.json"),
            sha256: String::new(),
            byte_length: FILE_EFFECT_MAX_BYTES,
            kind: FileEffectKind::ExportFile,
            presence: FileEffectPresence::Optional,
        };
        let command = optional_export
            .helper_command()
            .expect("optional export command");
        assert_eq!(command.last().map(String::as_str), Some("--allow-missing"));
        assert!(command.windows(2).any(|args| {
            args[0] == "--max-length"
                && args[1] == crate::contract::Contract::EVIDENCE_BYTES.to_string()
        }));

        let source = include_str!("sandbox_bridge.rs")
            .split_once("\n#[cfg(test)]\nmod tests")
            .expect("bridge production section")
            .0;
        for required in [
            "EVIDENCE_BYTES",
            "sha256",
            "reference.import",
            "file.export",
        ] {
            assert!(
                source.contains(required),
                "missing file effect rule {required}"
            );
        }
        let import = source
            .split_once("pub fn read_import_staging(")
            .expect("import private staging owner")
            .1
            .split_once("/// Settles a streamed export")
            .expect("end of import staging owner")
            .0
            .split_whitespace()
            .collect::<String>();
        assert!(
            import
                .find("source.reader()")
                .expect("complete import proof")
                > 0
        );
        let export = source
            .split_once("pub fn stage_export(")
            .expect("export private staging owner")
            .1
            .split_once("/// Bounded ordered epoch-local")
            .expect("end of export staging owner")
            .0
            .split_whitespace()
            .collect::<String>();
        assert!(export.contains("stage.length()>request.byte_length"));
        assert!(export.contains("stage.complete(None)"));
        let stage = include_str!("../exec_core/staging.rs")
            .split_whitespace()
            .collect::<String>();
        // Retained staging keeps atomic placement; the anonymous credential sink has no path.
        let completion = stage
            .split_once("pubfncomplete(")
            .expect("private staging completion owner")
            .1
            .split_once("pubfnlength(")
            .expect("end of private staging completion owner")
            .0;
        let atomic_placement = completion
            .find("fs::rename(directory.join(\"partial\"),directory.join(\"payload\"))")
            .expect("atomic retained private placement");
        let directory_fsync = completion
            .find("File::open(directory)?.sync_all()?")
            .expect("durable retained private placement");
        assert!(
            completion
                .find("self.file.sync_all()")
                .expect("stream fsync")
                < atomic_placement
        );
        assert!(atomic_placement < directory_fsync);
        assert!(
            directory_fsync
                < completion
                    .find("Ok(VerifiedFile{")
                    .expect("verified publication")
        );
        assert!(stage.contains("hash.update(&buffer[..count])"));
        for bootstrap_rule in [
            "sandbox_integration_binding_ref",
            "shim_control_ready",
            "exec_monitor",
            "ForwardTcp",
        ] {
            assert!(
                source.contains(bootstrap_rule),
                "missing bridge bootstrap rule {bootstrap_rule}"
            );
        }
        assert!(!source.contains("worker_control_token"));
        assert!(!source.contains("worker_inference_token"));
    }

    #[tokio::test]
    async fn shared_sandbox_bridge_multiplexes_concurrent_harnesses_across_control_and_inference() {
        tokio::time::timeout(Duration::from_secs(5), async {
            let (inbound_tx, inbound_rx) = mpsc::channel(32);
            let (outbound_tx, mut outbound_rx) = mpsc::channel::<TcpForwardFrame>(32);
            let (client_io, wire_io) = tokio::io::duplex(256 * 1024);
            let (mut wire_read, mut wire_write) = tokio::io::split(wire_io);

            let inbound_pump = tokio::spawn(async move {
                let mut buffer = vec![0_u8; 64 * 1024];
                loop {
                    let count = wire_read
                        .read(&mut buffer)
                        .await
                        .expect("read client h2 bytes");
                    if count == 0 {
                        break;
                    }
                    let _ = inbound_tx
                        .send(Ok(TcpForwardFrame {
                            payload: Some(tcp_forward_frame::Payload::Data(
                                buffer[..count].to_vec(),
                            )),
                        }))
                        .await;
                }
            });
            let outbound_pump = tokio::spawn(async move {
                while let Some(frame) = outbound_rx.recv().await {
                    if let Some(tcp_forward_frame::Payload::Data(chunk)) = frame.payload
                        && wire_write.write_all(&chunk).await.is_err()
                    {
                        break;
                    }
                }
            });

            // Barrier ensures both Harnesses' control streams and both inference streams are active
            // concurrently on the exact same OpenSandboxBridge HTTP/2 session.
            let concurrent_barrier = Arc::new(tokio::sync::Barrier::new(4));
            let route_server = tokio::spawn(async move {
                let mut stream = TcpForwardByteStream::new(inbound_rx, outbound_tx);
                serve_sandbox_http2(
                    &mut stream,
                    "sibind_shared_two_harnesses",
                    move |family, request, mut respond| {
                        let barrier = Arc::clone(&concurrent_barrier);
                        async move {
                            let harness_id = request
                                .headers()
                                .get("x-openkit-harness-instance-id")
                                .and_then(|v| v.to_str().ok())
                                .unwrap_or("none")
                                .to_owned();
                            if matches!(family, RouteFamily::WorkerControl | RouteFamily::Inference)
                            {
                                barrier.wait().await;
                            }
                            let family_tag = match family {
                                RouteFamily::WorkerControl => "control",
                                RouteFamily::Inference => "inference",
                                RouteFamily::Capabilities => "capabilities",
                            };
                            let response = Response::builder()
                                .status(StatusCode::OK)
                                .header("x-echo-harness", &harness_id)
                                .header("x-echo-family", family_tag)
                                .body(())
                                .unwrap();
                            let mut body = respond.send_response(response, false).unwrap();
                            body.send_data(
                                bytes::Bytes::from(format!("{family_tag}:{harness_id}")),
                                true,
                            )
                            .unwrap();
                        }
                    },
                )
                .await
            });
            let bridge = super::OpenSandboxBridge::new(
                route_server,
                "auth_shared".to_string(),
                "sibind_shared_two_harnesses".to_string(),
                true,
            );
            assert!(bridge.shim_control_ready());

            let (client, connection) = h2::client::handshake(client_io).await.unwrap();
            let client_driver = tokio::spawn(async move {
                let _ = connection.await;
            });

            let send_one = |mut client: h2::client::SendRequest<bytes::Bytes>,
                            path: &'static str,
                            harness_id: &'static str| async move {
                let request = Request::builder()
                    .method(Method::POST)
                    .uri(format!("http://sandbox-integration:80{path}"))
                    .header("x-openkit-harness-instance-id", harness_id)
                    .body(())
                    .unwrap();
                let (response_fut, _send_stream) = client.send_request(request, true).unwrap();
                let response = response_fut.await.unwrap();
                assert_eq!(response.status(), StatusCode::OK);
                let mut body = response.into_body();
                let mut bytes = Vec::new();
                while let Some(chunk) = body.data().await {
                    let chunk = chunk.unwrap();
                    bytes.extend_from_slice(&chunk);
                    body.flow_control().release_capacity(chunk.len()).unwrap();
                }
                String::from_utf8(bytes).unwrap()
            };

            let (ctrl_a, ctrl_b, inf_a, inf_b, cap_b) = tokio::join!(
                send_one(
                    client.clone(),
                    "/worker-control/harness/poll",
                    "hinst_codex_1"
                ),
                send_one(client.clone(), "/worker-control/harness/poll", "hinst_pi_2"),
                send_one(client.clone(), "/inference/v1/responses", "hinst_codex_1"),
                send_one(client.clone(), "/inference/v1/responses", "hinst_pi_2"),
                send_one(
                    client.clone(),
                    "/capabilities/mcp/openkit-work",
                    "hinst_pi_2"
                ),
            );

            assert_eq!(ctrl_a, "control:hinst_codex_1");
            assert_eq!(ctrl_b, "control:hinst_pi_2");
            assert_eq!(inf_a, "inference:hinst_codex_1");
            assert_eq!(inf_b, "inference:hinst_pi_2");
            assert_eq!(cap_b, "capabilities:hinst_pi_2");
            assert!(bridge.shim_control_ready());

            drop(client);
            client_driver.abort();
            inbound_pump.abort();
            outbound_pump.abort();
            let _ = bridge
                .abort_and_join(std::time::Instant::now() + Duration::from_secs(1))
                .await;
        })
        .await
        .expect("multi-Harness shared Sandbox bridge multiplexing must settle cleanly");
    }
}
