//! Test-only fixtures and test-only types for `epoch_runtime`.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant};

/// Guard holding the live session `StandingResourceVault` mutex on an off-loop OS thread until
/// dropped or `max_hold` elapses (U8 long-held vault lock witness fixture).
#[allow(dead_code)]
pub struct VaultHoldGuard {
    held: Arc<AtomicBool>,
    released: Arc<AtomicBool>,
    release_tx: Option<mpsc::SyncSender<()>>,
    thread: Option<std::thread::JoinHandle<()>>,
}

#[allow(dead_code)]
impl VaultHoldGuard {
    /// Returns true once the off-loop thread has acquired the live session vault mutex.
    pub fn held(&self) -> bool {
        self.held.load(Ordering::SeqCst)
    }

    /// Returns true once the off-loop thread has released the live session vault mutex.
    pub fn released(&self) -> bool {
        self.released.load(Ordering::SeqCst)
    }
}

impl Drop for VaultHoldGuard {
    fn drop(&mut self) {
        if let Some(tx) = self.release_tx.take() {
            let _ = tx.try_send(());
        }
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

/// Acquires and holds the live session `StandingResourceVault` mutex on a dedicated off-loop
/// thread until the returned `VaultHoldGuard` is dropped or `max_hold` elapses.
#[allow(dead_code)]
pub fn hold_session_vault(max_hold: Duration) -> VaultHoldGuard {
    let (held, released, release_tx, thread) =
        super::standing_vault::StandingResourceVault::spawn_live_vault_hold(max_hold);
    VaultHoldGuard {
        held,
        released,
        release_tx: Some(release_tx),
        thread: Some(thread),
    }
}

use openshell_sdk::{OpenShellClient, SandboxRef};
use prost_types::Struct;

use super::credential_carrier::{CredentialCarrier, CredentialMountView, StorageMount};
use super::fault::EpochFault;
use super::openshell_client::{
    WorkerBootstrapMonitor, dormant_provider_create_inner, dormant_provider_import_inner,
    storage_driver_config_for_projection,
};
use super::sandbox_bridge::OpenSandboxBridge;

/// Separates native absence after a failed create from an Epoch-invalidating fault.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LifecycleEffectError {
    /// The existing fail-stop fault still owns the complete Epoch.
    Epoch(EpochFault),
    /// Native absence is proved; the coordinator exposes this only after credential and attachment cleanup.
    CreateCleanupProved,
}

impl From<EpochFault> for LifecycleEffectError {
    fn from(fault: EpochFault) -> Self {
        Self::Epoch(fault)
    }
}

/// Keep present folds the template, envelope, Volume writer and carrier into
/// one contract. The current wire stages these two parts of the same order.
pub enum KeepPresent<T, E, A, C> {
    Provision {
        template: T,
        envelope: E,
        attachment: A,
    },
    Carry(C),
}

/// Physical readiness and shim readiness have different observations on the
/// current wire. A provision result has no proof about the carrier.
pub enum Present<S, B, M> {
    Provisioned(S),
    Carried { bridge: B, monitor: M },
}

/// The current wire orders carrier close separately from physical deletion.
/// The Sandbox name is an opaque address from the admitted incarnation.
pub enum KeepAbsent<'a, B> {
    Carrier(B),
    Sandbox {
        name: &'a str,
        expected_native_id: &'a str,
        timeout: Duration,
    },
}

/// Stop refusals before observation or at the terminal Epoch boundary.
#[derive(Debug)]
pub enum StopIncarnationError {
    /// The request cannot act on the admitted original.
    Refused,
    /// The original remains unproved and the Epoch must end without a Stop result.
    #[allow(dead_code)]
    Epoch(EpochFault),
}

#[derive(Default)]
pub struct IncarnationResources {
    pub sandbox: Option<SandboxRef>,
    pub bridge: Option<OpenSandboxBridge>,
    pub bootstrap: Option<WorkerBootstrapMonitor>,
    pub credentials: Option<CredentialCarrier>,
    pub credential_view: Option<CredentialMountView>,
    pub providers: Vec<crate::contract::StaticProviderBinding>,
}

pub const INCARNATION_STOP_ALLOWANCE: Duration = Duration::from_secs(90);

/// The Create either bound a ready resident or proved and cleaned up a rejection.
pub enum ReservedCreate {
    Ready,
    Rejected,
}

/// Existing lifecycle state with optional delete-only, host-observed diagnostics.
pub struct LifecycleEffectOutput {
    /// Unchanged lifecycle result state.
    pub state: String,
    /// Available exact-container observations, never lifecycle authority.
    pub resource_summary: Option<serde_json::Value>,
}

/// Races one bounded async backend call against both an absolute `deadline` and optional `cancel` (G4, G8).
pub(super) async fn race_cancel_deadline<F, T>(
    fut: F,
    deadline: Instant,
    cancel: Option<(&AtomicBool, &tokio::sync::Notify)>,
) -> Result<T, &'static str>
where
    F: std::future::Future<Output = T>,
{
    if cancel.is_some_and(|(flag, _)| flag.load(Ordering::SeqCst)) {
        return Err("cancelled");
    }
    if Instant::now() >= deadline {
        return Err("deadline exceeded");
    }
    let bound = crate::exec_core::ExecDeadline::from_std_deadline(deadline);
    if let Some((flag, notify)) = cancel {
        let notified = notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if flag.load(Ordering::SeqCst) {
            return Err("cancelled");
        }
        tokio::select! {
            biased;
            () = &mut notified => Err("cancelled"),
            _ = bound.wait_until_aborted() => Err("deadline exceeded"),
            value = fut => Ok(value),
        }
    } else {
        bound
            .run_cancellable(fut)
            .await
            .map_err(|_| "deadline exceeded")
    }
}

/// Builds the sole NanoHost-generated Docker bind envelope for retained volumes.
pub(crate) fn storage_driver_config(mounts: &[StorageMount]) -> Result<Option<Struct>, EpochFault> {
    storage_driver_config_for_projection(mounts, None)
}

/// Imports an already-projected non-secret profile through the pinned SDK only.
pub(crate) async fn dormant_provider_import(
    client: &OpenShellClient,
    deployment: &str,
    profile: openshell_sdk::raw::proto::ProviderProfile,
) -> Result<(), crate::contract::ProviderRefusal> {
    dormant_provider_import_inner(client, deployment, profile).await
}

/// Supplies transient credential material directly to native instance creation.
pub(crate) async fn dormant_provider_create(
    client: &OpenShellClient,
    deployment: &str,
    provider: openshell_sdk::raw::proto::Provider,
) -> Result<serde_json::Value, crate::contract::ProviderRefusal> {
    dormant_provider_create_inner(client, deployment, provider).await
}

/// Exercises the production completion point without exposing it as a runtime interface.
pub(super) fn fixture_finished_watched_task(
    tasks: &super::openshell_client::HarnessTaskHandles,
) -> crate::contract::MemberFailure {
    super::epoch_coordinator::finished_watched_task(tasks)
        .expect("fixture must establish actual task completion")
}

pub mod tests {
    /// Gives the composed debug SDK/session fixture enough stack without changing production.
    pub(crate) fn on_create_fixture_stack(test: impl FnOnce() + Send + 'static) {
        if let Err(panic) = std::thread::Builder::new()
            .name("native-create-fixture".into())
            .stack_size(16 * 1024 * 1024)
            .spawn(test)
            .expect("create fixture thread")
            .join()
        {
            std::panic::resume_unwind(panic);
        }
    }

    /// Shares RPC observations between the fixture peer and its assertions.
    type GatewayCalls = std::sync::Arc<std::sync::Mutex<Vec<(String, Vec<u8>)>>>;

    /// Records only fixture-owned RPC methods and request bytes for exact-name cleanup checks.
    pub struct CreateGatewayFixture {
        pub peer: tokio::task::JoinHandle<()>,
        pub calls: GatewayCalls,
    }

    /// Encodes a length-delimited fixture field in the pinned protobuf.
    fn field(tag: u8, value: &[u8]) -> Vec<u8> {
        let mut len = value.len();
        let mut bytes = vec![tag];
        while len >= 128 {
            bytes.push((len as u8 & 0x7f) | 0x80);
            len >>= 7;
        }
        bytes.push(len as u8);
        bytes.extend_from_slice(value);
        bytes
    }

    /// Encodes one pinned SandboxResponse without introducing another protobuf dependency.
    fn sandbox_response(
        id: &str,
        name: &str,
        phase: u8,
        identity: Option<(&str, &str)>,
    ) -> Vec<u8> {
        // openshell.proto: response.sandbox=1; sandbox.metadata=1, status=3.
        // datamodel.proto: metadata.id=1, name=2, labels=4, workspace=7; SandboxStatus.phase=6.
        let mut metadata = [field(0x0a, id.as_bytes()), field(0x12, name.as_bytes())].concat();
        if let Some((incarnation, epoch)) = identity {
            for (label, value) in [
                (crate::contract::INCARNATION_LABEL, incarnation),
                (crate::contract::EPOCH_LABEL, epoch),
            ] {
                if value.is_empty() {
                    continue;
                }
                let entry = [field(0x0a, label.as_bytes()), field(0x12, value.as_bytes())].concat();
                metadata.extend(field(0x22, &entry));
            }
            metadata.extend(field(0x3a, b"default"));
        }
        field(
            0x0a,
            &[field(0x0a, &metadata), field(0x1a, &[0x30, phase])].concat(),
        )
    }

    /// Runs only the external gRPC peer; the production SDK and lifecycle mapping stay intact.
    pub(crate) async fn create_gateway_fixture(
        case: &'static str,
    ) -> (openshell_sdk::OpenShellClient, CreateGatewayFixture) {
        create_gateway_fixture_for(case, "sandbox-one", None).await
    }

    /// Runs the scripted Gateway with the original provider name and immutable lineage.
    pub(crate) async fn create_gateway_fixture_for(
        case: &'static str,
        sandbox: &str,
        identity: Option<(&str, &str)>,
    ) -> (openshell_sdk::OpenShellClient, CreateGatewayFixture) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let calls = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let observed = calls.clone();
        let sandbox = sandbox.to_owned();
        let identity =
            identity.map(|(incarnation, epoch)| (incarnation.to_owned(), epoch.to_owned()));
        let peer = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let mut connection = h2::server::handshake(socket).await.unwrap();
            let mut handlers = tokio::task::JoinSet::new();
            let deleted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            loop {
                tokio::select! {
                    completion = handlers.join_next(), if !handlers.is_empty() => {
                        completion.unwrap().expect("Gateway handler assertions");
                    }
                    stream = connection.accept() => {
                        let Some(stream) = stream else { break };
                        let (request, mut respond) = stream.expect("Gateway H2 stream");
                        let method = request.uri().path().rsplit('/').next().unwrap().to_string();
                        let observed = observed.clone();
                        let deleted = deleted.clone();
                        let sandbox = sandbox.clone();
                        let identity = identity.clone();
                        handlers.spawn(async move {
                            let sandbox = sandbox.as_str();
                            let identity = identity
                                .as_ref()
                                .map(|(incarnation, epoch)| (incarnation.as_str(), epoch.as_str()));
                            let mut body = request.into_body();
                            let mut bytes = Vec::new();
                            // Interactive execution keeps stdin open until the exit event.
                            // Read its initial gRPC frame, not EOF, before supplying file bytes.
                            if method == "ExecSandboxInteractive" && case == "ready-export" {
                                while bytes.len() < 5 || bytes.len() < 5 + u32::from_be_bytes(
                                    bytes[1..5].try_into().unwrap()
                                ) as usize {
                                    let chunk = body.data().await.unwrap().unwrap();
                                    body.flow_control().release_capacity(chunk.len()).unwrap();
                                    bytes.extend_from_slice(&chunk);
                                }
                                assert!(bytes.windows(sandbox.len()).any(|v| v == sandbox.as_bytes()));
                                observed.lock().unwrap().push((method, bytes));
                                let mut output = respond.send_response(
                                    http::Response::builder().status(200)
                                        .header("content-type", "application/grpc").body(()).unwrap(),
                                    false,
                                ).unwrap();
                                // ExecSandboxEvent: stdout.data, then exit with status 0.
                                for event in [field(0x0a, &field(0x0a, b"proof\n")), field(0x1a, &[])] {
                                    let mut frame = vec![0];
                                    frame.extend_from_slice(&(event.len() as u32).to_be_bytes());
                                    frame.extend_from_slice(&event);
                                    output.send_data(bytes::Bytes::from(frame), false).unwrap();
                                }
                                let mut trailers = http::HeaderMap::new();
                                trailers.insert("grpc-status", http::HeaderValue::from_static("0"));
                                output.send_trailers(trailers).unwrap();
                                return;
                            }
                            while let Some(chunk) = body.data().await {
                                let chunk = chunk.unwrap();
                                body.flow_control().release_capacity(chunk.len()).unwrap();
                                bytes.extend_from_slice(&chunk);
                            }
                            if matches!(method.as_str(), "GetSandbox" | "DeleteSandbox") {
                                // Name is the pinned native lookup key for both deletion and NotFound proof.
                                let name = sandbox.as_bytes();
                                let mut expected = vec![0, 0, 0, 0, (name.len() + 13) as u8, 0x0a, name.len() as u8];
                                expected.extend_from_slice(name);
                                expected.extend_from_slice(b"\x12\x09\x0a\x07default");
                                assert_eq!(bytes, expected, "native cleanup must address the exact expected name in the default workspace");
                            }
                            if method == "ListSandboxes" && identity.is_some() {
                                let expected = field(0x22, &field(0x0a, b"default"));
                                assert_eq!(&bytes[5..], expected, "rejection listing must cover the complete original workspace");
                            }
                            let first_rejection_listing = {
                                let mut calls = observed.lock().unwrap();
                                let first = !calls.iter().any(|(previous, _)| previous == "ListSandboxes");
                                calls.push((method.clone(), bytes));
                                first
                            };
                            if method == "CreateSandbox" && case == "create-reply-lost" {
                                respond.send_reset(h2::Reason::NO_ERROR);
                                return;
                            }
                            let absent = deleted.load(std::sync::atomic::Ordering::SeqCst);
                            if (method == "DeleteSandbox" && case == "delete-stalled")
                                || (method == "GetSandbox" && absent && case == "absence-stalled")
                                || (method == "GetSandbox" && !absent && case == "ready-stalled") {
                                std::future::pending::<()>().await;
                            }
                            let (code, payload) = match method.as_str() {
                                "ListSandboxes" if case == "fresh-empty" => ("0", Vec::new()),
                                "ListSandboxes" if case == "fresh-present" => ("0", sandbox_response("native-id", sandbox, 2, identity)),
                                "ListSandboxes" if identity.is_some() => match case {
                                    "rejected-present" => ("0", sandbox_response("native-id", sandbox, 2, identity)),
                                    "rejected-reproof-conflict" if first_rejection_listing => ("0", Vec::new()),
                                    "rejected-reproof-conflict" => ("0", sandbox_response("different-native-id", sandbox, 2, identity)),
                                    "rejected-foreign" => ("0", sandbox_response("foreign-id", "foreign-sandbox", 2, identity)),
                                    "rejected-conflicting-name" => ("0", sandbox_response("foreign-id", sandbox, 2,
                                        identity.map(|(_, epoch)| ("sbxi_019af584-1234-7abc-8123-456789abcdee", epoch)))),
                                    "rejected-missing-label" => ("0", sandbox_response("foreign-id", sandbox, 2, Some(("", identity.unwrap().1)))),
                                    "invalid-argument" | "invalid-argument-delete-not-found"
                                    | "failed-precondition" | "resource-exhausted" => ("0", Vec::new()),
                                    _ => ("14", Vec::new()),
                                },
                                "CreateSandbox" => match case {
                                    "invalid-argument" | "invalid-argument-delete-not-found"
                                        | "rejected-present" | "rejected-foreign"
                                        | "rejected-conflicting-name" | "rejected-missing-label"
                                        | "rejected-reproof-conflict"
                                        | "delete-not-found-unproved" | "delete-unproved" | "absence-error"
                                        | "absence-unproved" | "delete-stalled" | "absence-stalled" => ("3", Vec::new()),
                                    "failed-precondition" => ("9", Vec::new()),
                                    "resource-exhausted" => ("8", Vec::new()),
                                    "unavailable" => ("14", Vec::new()),
                                    "deadline" => ("4", Vec::new()),
                                    "aborted" => ("10", Vec::new()),
                                    "already-exists" => ("6", Vec::new()),
                                    "invalid-response" => ("0", Vec::new()),
                                    "wrong-name" => ("0", sandbox_response("native-id", "other-name", 1, identity)),
                                    _ => ("0", sandbox_response("native-id", sandbox, 1, identity)),
                                },
                                "GetSandbox" if absent && matches!(case, "absence-error" | "delete-not-found-unproved") => ("14", Vec::new()),
                                "GetSandbox" if absent && case != "absence-unproved" => ("5", Vec::new()),
                                "GetSandbox" => match case {
                                    "observation-unproved" => ("14", Vec::new()),
                                    "wrong-id" => ("0", sandbox_response("other-id", sandbox, 2, identity)),
                                    "wrong-error-id" => ("0", sandbox_response("other-id", sandbox, 3, identity)),
                                    "wrong-pending-name" => ("0", sandbox_response("native-id", "other-name", 1, identity)),
                                    "timeout" => ("0", sandbox_response("native-id", sandbox, 1, identity)),
                                    "foreign-delete-completed" | "foreign-delete-accepted" | "ready-collection" | "ready-export" => ("0", sandbox_response("native-id", sandbox, 2, identity)),
                                    _ => ("0", sandbox_response("native-id", sandbox, 3, identity)),
                                },
                                "DeleteSandbox" => {
                                    deleted.store(true, std::sync::atomic::Ordering::SeqCst);
                                    (match case {
                                        "delete-unproved" => "14",
                                        "invalid-argument-delete-not-found" | "delete-not-found-unproved" => "5",
                                        _ => "0",
                                    }, match case {
                                        "foreign-delete-completed" => b"\x10\x01\x1a\x08other-id".to_vec(),
                                        "foreign-delete-accepted" => b"\x10\x02\x1a\x08other-id".to_vec(),
                                        _ => b"\x10\x01\x1a\x09native-id".to_vec(),
                                    })
                                }
                                // Receipt witnesses deliberately have no Worker Shim endpoint.
                            "ExecSandbox" if case == "foreign-delete-completed" => ("14", Vec::new()),
                            _ => panic!("unexpected Gateway method {method}"),
                            };
                            if code != "0" && case == "rejected-present" && method == "CreateSandbox" {
                                let mut stream = respond.send_response(http::Response::builder().status(200)
                                    .header("content-type", "application/grpc")
                                    .body(()).unwrap(), false).unwrap();
                                let mut trailers = http::HeaderMap::new();
                                trailers.insert("grpc-status", http::HeaderValue::from_static(code));
                                stream.send_trailers(trailers).unwrap();
                            } else if code != "0" {
                                respond.send_response(http::Response::builder().status(200)
                                    .header("content-type", "application/grpc")
                                    .header("grpc-status", code).body(()).unwrap(), true).unwrap();
                            } else {
                                let mut stream = respond.send_response(http::Response::builder().status(200)
                                    .header("content-type", "application/grpc").body(()).unwrap(), false).unwrap();
                                let mut frame = vec![0];
                                frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
                                frame.extend_from_slice(&payload);
                                stream.send_data(bytes::Bytes::from(frame), false).unwrap();
                                let mut trailers = http::HeaderMap::new();
                                trailers.insert("grpc-status", http::HeaderValue::from_static("0"));
                                stream.send_trailers(trailers).unwrap();
                            }
                        });
                    }
                }
            }
            while let Some(completion) = handlers.join_next().await {
                completion.expect("Gateway handler assertions");
            }
        });
        let channel = tonic::transport::Endpoint::from_shared(format!("http://{address}"))
            .unwrap()
            .connect()
            .await
            .unwrap();
        (
            openshell_sdk::OpenShellClient::from_parts(
                channel,
                openshell_sdk::EdgeAuthInterceptor::noop(),
            ),
            CreateGatewayFixture { peer, calls },
        )
    }
}
