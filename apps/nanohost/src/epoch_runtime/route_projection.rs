//! Outer H2 route projection owned by the Runtime Epoch (Rank 4 `epoch_runtime`).

// Owner of outer route projection readiness clocks.
#![allow(clippy::disallowed_methods)]

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use bytes::{Bytes, BytesMut};
use h2::server::SendResponse;
use http::{HeaderMap, Method, Request, Response, StatusCode};
use std::io::Write;
use tokio::sync::{Semaphore, watch};

use crate::contract::RouteFamily;
use crate::exec_core::EpochCancelToken;

const CAPABILITY_BODY_MAX_BYTES: usize = 512 * 1024;
const SANDBOX_BINDING_HEADER: &str = "x-openkit-sandbox-binding";
const SANDBOX_INTEGRATION_BINDING_HEADER: &str = "x-openkit-integration-binding";
const HARNESS_POLL_PATH: &str = "/worker-control/harness/poll";
const HARNESS_RESULT_PATH: &str = "/worker-control/harness/result";
const HARNESS_LOGIN_PATH: &str = "/worker-control/harness/login";

type OuterSendFuture = Pin<
    Box<
        dyn Future<
                Output = Result<(h2::client::ResponseFuture, h2::SendStream<Bytes>), &'static str>,
            > + Send,
    >,
>;

type OuterSendFn = dyn Fn(Request<()>, bool) -> OuterSendFuture + Send + Sync;

/// Cloneable route projection bound to one authoritative outer H2 connection.
#[derive(Clone)]
pub struct OuterRouteProjection {
    target: Arc<watch::Sender<Option<Arc<OuterRouteTarget>>>>,
}

const SESSION_LIVENESS_ENDED: u64 = u64::MAX;

/// Current authoritative outer target replaced in place across reconnects.
struct OuterRouteTarget {
    generation: u64,
    authority: String,
    predecessor_fenced: watch::Sender<bool>,
    liveness_state: Arc<AtomicU64>,
    epoch_cancel: EpochCancelToken,
    send: Arc<OuterSendFn>,
    /// Outgoing route permits shared by every nested bridge on this physical session.
    route_permits: [Arc<Semaphore>; 3],
}

impl OuterRouteTarget {
    fn is_closed(&self) -> bool {
        self.liveness_state.load(Ordering::SeqCst) == SESSION_LIVENESS_ENDED
            || self.epoch_cancel.is_invalidated()
    }
}

impl OuterRouteProjection {
    /// Creates one initially unbound projection retained for the Runtime Epoch.
    pub fn new() -> Self {
        let (target, _rx) = watch::channel(None);
        Self {
            target: Arc::new(target),
        }
    }

    /// Rebinds route carriage synchronously on the session loop to one admitted authoritative
    /// successor connection, strictly monotonic by `generation` (U8 / R2 / R2-4 P3).
    ///
    /// Restricted to `session::ConnectedSession::bind_route` (enforced by static rule; raw
    /// `h2::client::SendRequest` never leaves `session`). Ignores stale (`generation == 0` or
    /// `<= current.generation`) or already-closed binds without altering or fencing the active target.
    pub fn bind_transport<F, Fut>(
        &self,
        generation: u64,
        authority: &str,
        liveness_state: Arc<AtomicU64>,
        epoch_cancel: EpochCancelToken,
        send: F,
    ) -> bool
    where
        F: Fn(Request<()>, bool) -> Fut + Send + Sync + 'static,
        Fut: Future<
                Output = Result<(h2::client::ResponseFuture, h2::SendStream<Bytes>), &'static str>,
            > + Send
            + 'static,
    {
        if generation == 0
            || liveness_state.load(Ordering::SeqCst) == SESSION_LIVENESS_ENDED
            || epoch_cancel.is_invalidated()
        {
            return false;
        }
        let send: Arc<OuterSendFn> =
            Arc::new(move |request, end_of_stream| Box::pin(send(request, end_of_stream)));
        let mut bound = false;
        self.target.send_if_modified(|slot| {
            if slot
                .as_ref()
                .is_some_and(|current| current.generation >= generation)
            {
                return false;
            }
            if let Some(predecessor) = slot.as_ref() {
                predecessor.predecessor_fenced.send_replace(true);
            }
            let (predecessor_fenced, _) = watch::channel(false);
            *slot = Some(Arc::new(OuterRouteTarget {
                generation,
                authority: authority.trim_end_matches('/').to_string(),
                predecessor_fenced,
                liveness_state: Arc::clone(&liveness_state),
                epoch_cancel: epoch_cancel.clone(),
                send: Arc::clone(&send),
                route_permits: [
                    RouteFamily::WorkerControl,
                    RouteFamily::Inference,
                    RouteFamily::Capabilities,
                ]
                .map(|family| {
                    Arc::new(Semaphore::new(
                        crate::contract::Contract::route_stream_limit(family),
                    ))
                }),
            }));
            bound = true;
            true
        });
        bound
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
            .borrow()
            .clone()
            .ok_or("outer route connection unavailable")?;
        if target.is_closed() {
            return Err("outer route connection closed");
        }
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
        // Core accepts the login of a Worker only through the bridge of its own Sandbox.
        let names_bridge = private_harness_route || path == HARNESS_LOGIN_PATH;
        if request.headers().contains_key(SANDBOX_BINDING_HEADER)
            || (names_bridge
                && request
                    .headers()
                    .contains_key(SANDBOX_INTEGRATION_BINDING_HEADER))
            || (private_harness_route
                && (request.headers().contains_key(http::header::AUTHORIZATION)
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
            RouteFamily::WorkerControl => crate::contract::Contract::WORKER_CONTROL_IN_FLIGHT_BYTES,
            RouteFamily::Inference => crate::contract::Contract::INFERENCE_IN_FLIGHT_BYTES,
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
        if names_bridge {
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
        let outer_target = Arc::clone(&target);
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
                        if outer_target.is_closed() {
                            return Err("outer route connection closed");
                        }
                        let (outer_response, mut outer_body) = (outer_target.send)(
                            outer_request,
                            body.is_empty(),
                        )
                        .await
                        .map_err(|_| "outer route connection closed")?;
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
impl OuterRouteProjection {
    pub async fn send_h2_bytes(
        stream: &mut h2::SendStream<Bytes>,
        bytes: Bytes,
        end_stream: bool,
    ) -> Result<(), &'static str> {
        send_h2_bytes(stream, bytes, end_stream).await
    }
}

pub async fn send_h2_bytes(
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

/// Recognizes the known Integration-scoped poll eligible for the readiness latch.
pub fn is_initial_harness_poll(
    method: &Method,
    path: &str,
    headers: &HeaderMap,
    body: &[u8],
) -> bool {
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

#[cfg(test)]
mod fixtures;
