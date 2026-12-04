//! The private Gateway socket serializes Sandbox admission with Docker mutations.

use std::{
    collections::{BTreeMap, BTreeSet},
    convert::Infallible,
    io,
    os::unix::{fs::PermissionsExt, net::UnixListener},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

use bytes::Bytes;
use http::{Method, Request, Response, StatusCode, header};
use http_body_util::{BodyExt, Either, Full, Limited, combinators::UnsyncBoxBody};
use hyper::{body::Incoming, client::conn::http1, service::service_fn};
use hyper_util::rt::TokioIo;
use serde_json::Value;
use tokio::{net::UnixStream, task::JoinHandle, time::timeout};

const OBSERVATION_BOUND: Duration = Duration::from_secs(100);
const CREATE_BOUND: usize = 2 * 1024 * 1024;
const RESPONSE_BOUND: usize = 16 * 1024 * 1024;
type BoxError = Box<dyn std::error::Error + Send + Sync>;
type Body = UnsyncBoxBody<Bytes, BoxError>;

#[derive(Default)]
struct State {
    active: Option<String>,
    entries: BTreeMap<String, Incarnation>,
    owners: BTreeMap<String, String>,
    volume_owners: BTreeMap<String, String>,
}

#[derive(Default)]
struct Incarnation {
    in_flight: usize,
    uncertain: bool,
    native: Option<String>,
    containers: BTreeSet<String>,
}

/// A sealed listener and the admission state of its one physical Epoch.
pub(crate) struct DockerIngress {
    state: Arc<Mutex<State>>,
    listener: JoinHandle<()>,
}

impl DockerIngress {
    /// Binds the Gateway-only socket before the Gateway starts.
    pub(crate) fn start(path: &Path, upstream: &Path) -> io::Result<Self> {
        let listener = UnixListener::bind(path)?;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
        listener.set_nonblocking(true)?;
        let state = Arc::new(Mutex::new(State::default()));
        let serve_state = state.clone();
        let upstream = Arc::new(upstream.to_path_buf());
        let listener = tokio::net::UnixListener::from_std(listener)?;
        let job = tokio::spawn(async move {
            let mut jobs = tokio::task::JoinSet::new();
            loop {
                tokio::select! {
                    peer = listener.accept(), if jobs.len() < 128 => {
                        let Ok((peer, _)) = peer else { break };
                        let state = serve_state.clone();
                        let upstream = upstream.clone();
                        jobs.spawn(async move {
                            let service = service_fn(|request| {
                                relay(request, state.clone(), upstream.clone())
                            });
                            let _ = hyper::server::conn::http1::Builder::new()
                                .keep_alive(false)
                                .serve_connection(TokioIo::new(peer), service)
                                .await;
                        });
                    }
                    _ = jobs.join_next(), if !jobs.is_empty() => {}
                }
            }
        });
        Ok(Self {
            state,
            listener: job,
        })
    }

    /// Reports the fixed Gateway listener task, independent of any request.
    pub(crate) fn is_live(&self) -> bool {
        !self.listener.is_finished()
    }

    /// Admits one new name. A stopped name is never admitted again in this Epoch.
    pub(crate) fn admit(&self, name: &str) -> Result<(), &'static str> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| "Docker admission unavailable")?;
        if self.listener.is_finished() || state.active.is_some() || state.entries.contains_key(name)
        {
            return Err("Docker admission conflicts with the original");
        }
        state
            .entries
            .insert(name.to_owned(), Incarnation::default());
        state.active = Some(name.to_owned());
        Ok(())
    }

    /// Closes ingress before reporting whether every admitted mutation is joined.
    pub(crate) fn close(&self, name: &str) -> Result<Option<BTreeSet<String>>, &'static str> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| "Docker admission unavailable")?;
        if self.listener.is_finished() {
            return Err("Docker admission listener unavailable");
        }
        if state.active.as_deref() == Some(name) {
            state.active = None;
        }
        let entry = state
            .entries
            .get(name)
            .ok_or("Docker admission original unavailable")?;
        Ok((entry.in_flight == 0 && !entry.uncertain).then(|| entry.containers.clone()))
    }
}

impl Drop for DockerIngress {
    fn drop(&mut self) {
        self.listener.abort();
    }
}

enum Operation<'a> {
    Read,
    Create,
    Container(&'a str),
    VolumeCreate,
    Volume(&'a str),
    ImagePull,
}

/// Only the pinned Docker driver's used paths can reach the private daemon.
fn operation<'a>(method: &Method, path: &'a str) -> Option<Operation<'a>> {
    let path = path.strip_prefix('/')?;
    let path = if let Some((version, suffix)) = path.split_once('/')
        && version
            .strip_prefix('v')
            .and_then(|v| v.split_once('.'))
            .is_some_and(|(major, minor)| {
                !major.is_empty()
                    && !minor.is_empty()
                    && major
                        .bytes()
                        .chain(minor.bytes())
                        .all(|b| b.is_ascii_digit())
            }) {
        suffix
    } else {
        path
    };
    match (method, path) {
        (&Method::GET | &Method::HEAD, "_ping" | "version" | "info") => Some(Operation::Read),
        (&Method::GET, "containers/json" | "volumes") => Some(Operation::Read),
        (&Method::GET, path) if path.starts_with("images/") && path.ends_with("/json") => {
            Some(Operation::Read)
        }
        (&Method::GET, path) if path.starts_with("volumes/") => Some(Operation::Read),
        (&Method::POST, "containers/create") => Some(Operation::Create),
        (&Method::POST, "images/create") => Some(Operation::ImagePull),
        (&Method::POST, "volumes/create") => Some(Operation::VolumeCreate),
        (&Method::DELETE, path) => {
            if let Some(name) = path
                .strip_prefix("volumes/")
                .filter(|name| docker_name(name))
            {
                Some(Operation::Volume(name))
            } else {
                path.strip_prefix("containers/")
                    .filter(|name| docker_name(name))
                    .map(Operation::Container)
            }
        }
        _ => {
            let mut parts = path.strip_prefix("containers/")?.split('/');
            let target = parts.next().filter(|name| docker_name(name))?;
            let action = parts.next();
            if parts.next().is_some() {
                return None;
            }
            match (method, action) {
                (&Method::GET | &Method::HEAD, Some("json" | "archive"))
                | (&Method::POST, Some("wait")) => Some(Operation::Read),
                (
                    &Method::POST,
                    Some("start" | "stop" | "kill" | "restart" | "pause" | "unpause"),
                )
                | (&Method::PUT, Some("archive")) => Some(Operation::Container(target)),
                _ => None,
            }
        }
    }
}

fn docker_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
}

pub(crate) fn container_id(value: &str) -> bool {
    crate::receipt_store::hex_id(value)
}

/// A mutation without a complete daemon observation leaves a sticky uncertainty.
struct Mutation {
    state: Arc<Mutex<State>>,
    owner: String,
    joined: bool,
}

impl Drop for Mutation {
    fn drop(&mut self) {
        if let Ok(mut state) = self.state.lock()
            && let Some(entry) = state.entries.get_mut(&self.owner)
        {
            entry.in_flight -= 1;
            entry.uncertain |= !self.joined;
        }
    }
}

enum MutationTarget<'a> {
    ImagePull,
    Container(&'a str),
    ContainerCreate {
        scope: &'a str,
        native: &'a str,
        name: &'a str,
    },
    VolumeCreate {
        native: &'a str,
        name: &'a str,
    },
    Volume(&'a str),
}

impl Mutation {
    fn begin(state: Arc<Mutex<State>>, target: MutationTarget<'_>) -> Option<Self> {
        let owner = {
            let mut shared = state.lock().ok()?;
            let active = shared.active.clone()?;
            match target {
                MutationTarget::ImagePull => {}
                MutationTarget::Container(name) => {
                    if shared.owners.get(name) != Some(&active) {
                        return None;
                    }
                }
                MutationTarget::Volume(name) => {
                    if shared.volume_owners.get(name) != Some(&active) {
                        return None;
                    }
                }
                MutationTarget::ContainerCreate {
                    scope,
                    native,
                    name,
                } => {
                    if scope != active
                        || shared
                            .owners
                            .get(name)
                            .is_some_and(|owner| owner != &active)
                    {
                        return None;
                    }
                    let entry = shared.entries.get_mut(&active)?;
                    if entry
                        .native
                        .as_deref()
                        .is_some_and(|existing| existing != native)
                    {
                        return None;
                    }
                    entry.native.get_or_insert_with(|| native.to_owned());
                    shared.owners.insert(name.to_owned(), active.clone());
                }
                MutationTarget::VolumeCreate { native, name } => {
                    let entry = shared.entries.get(&active)?;
                    if entry.native.as_deref() != Some(native)
                        || shared
                            .volume_owners
                            .get(name)
                            .is_some_and(|owner| owner != &active)
                    {
                        return None;
                    }
                    shared.volume_owners.insert(name.to_owned(), active.clone());
                }
            }
            shared.entries.get_mut(&active)?.in_flight += 1;
            active
        };
        Some(Self {
            state,
            owner,
            joined: false,
        })
    }

    fn record_container(&self, id: &str) -> Option<()> {
        if !container_id(id) {
            return None;
        }
        let mut state = self.state.lock().ok()?;
        if state
            .owners
            .get(id)
            .is_some_and(|owner| owner != &self.owner)
        {
            return None;
        }
        state.owners.insert(id.to_owned(), self.owner.clone());
        state
            .entries
            .get_mut(&self.owner)?
            .containers
            .insert(id.to_owned());
        Some(())
    }
}

async fn relay(
    request: Request<Incoming>,
    state: Arc<Mutex<State>>,
    upstream: Arc<PathBuf>,
) -> Result<Response<Body>, Infallible> {
    Ok(relay_inner(request, state, upstream)
        .await
        .unwrap_or_else(|status| {
            Response::builder()
                .status(status)
                .body(Full::new(Bytes::new()).map_err(impossible).boxed_unsync())
                .unwrap()
        }))
}

async fn relay_inner(
    request: Request<Incoming>,
    state: Arc<Mutex<State>>,
    upstream: Arc<PathBuf>,
) -> Result<Response<Body>, StatusCode> {
    let (parts, body) = request.into_parts();
    let refused = if parts.method == Method::DELETE {
        StatusCode::NOT_FOUND
    } else {
        StatusCode::CONFLICT
    };
    let class = operation(&parts.method, parts.uri.path()).ok_or(refused)?;
    let mut created = false;
    let (body, mutation) = match class {
        Operation::Read => (Either::Left(body), None),
        Operation::Create | Operation::VolumeCreate => {
            let body = Limited::new(body, CREATE_BOUND)
                .collect()
                .await
                .map_err(|_| StatusCode::BAD_REQUEST)?
                .to_bytes();
            let input: Value =
                serde_json::from_slice(&body).map_err(|_| StatusCode::BAD_REQUEST)?;
            let labels = &input["Labels"];
            if labels["openshell.ai/managed-by"] != "openshell" {
                return Err(refused);
            }
            let native = labels["openshell.ai/sandbox-id"]
                .as_str()
                .filter(|name| docker_name(name))
                .ok_or(refused)?;
            let target = if matches!(class, Operation::Create) {
                let scope = labels["openshell.ai/sandbox-name"]
                    .as_str()
                    .ok_or(refused)?;
                if !matches!(
                    labels["openshell.ai/isolation-role"].as_str(),
                    Some("identity" | "staging" | "sandbox" | "supervisor")
                ) {
                    return Err(refused);
                }
                let name = parts
                    .uri
                    .query()
                    .and_then(|query| query.split('&').find_map(|part| part.strip_prefix("name=")))
                    .filter(|name| docker_name(name))
                    .ok_or(refused)?;
                created = true;
                MutationTarget::ContainerCreate {
                    scope,
                    native,
                    name,
                }
            } else {
                let name = input["Name"]
                    .as_str()
                    .filter(|name| docker_name(name))
                    .ok_or(refused)?;
                MutationTarget::VolumeCreate { native, name }
            };
            let mutation = Mutation::begin(state, target).ok_or(refused)?;
            (Either::Right(Full::new(body)), Some(mutation))
        }
        class => {
            let target = match class {
                Operation::Container(target) => MutationTarget::Container(target),
                Operation::Volume(target) => MutationTarget::Volume(target),
                _ => MutationTarget::ImagePull,
            };
            (
                Either::Left(body),
                Some(Mutation::begin(state, target).ok_or(refused)?),
            )
        }
    };
    let mut request = Request::from_parts(parts, body);
    // Only one message uses the upstream connection. Never tunnel an upgraded socket.
    request.headers_mut().remove(header::UPGRADE);
    request.headers_mut().remove(header::EXPECT);
    request.headers_mut().insert(
        header::CONNECTION,
        header::HeaderValue::from_static("close"),
    );
    let dispatch = async move {
        let socket = UnixStream::connect(upstream.as_path())
            .await
            .map_err(|_| StatusCode::BAD_GATEWAY)?;
        let (mut sender, connection) = http1::handshake(TokioIo::new(socket))
            .await
            .map_err(|_| StatusCode::BAD_GATEWAY)?;
        tokio::spawn(connection);
        let (mut parts, body) = sender
            .send_request(request)
            .await
            .map_err(|_| StatusCode::BAD_GATEWAY)?
            .into_parts();
        if let Some(mut mutation) = mutation {
            let body = Limited::new(body, RESPONSE_BOUND)
                .collect()
                .await
                .map_err(|_| StatusCode::BAD_GATEWAY)?
                .to_bytes();
            if created && parts.status == StatusCode::CREATED {
                let output: Value =
                    serde_json::from_slice(&body).map_err(|_| StatusCode::BAD_GATEWAY)?;
                mutation
                    .record_container(output["Id"].as_str().ok_or(StatusCode::BAD_GATEWAY)?)
                    .ok_or(StatusCode::BAD_GATEWAY)?;
            }
            mutation.joined = !parts.status.is_server_error();
            parts.headers.remove(header::TRANSFER_ENCODING);
            parts.headers.remove(header::CONTENT_LENGTH);
            Ok(Response::from_parts(
                parts,
                Full::new(body).map_err(impossible).boxed_unsync(),
            ))
        } else {
            Ok(Response::from_parts(
                parts,
                body.map_err(|error| -> BoxError { Box::new(error) })
                    .boxed_unsync(),
            ))
        }
    };
    // A locally cancelled Gateway response cannot cancel a forwarded mutation observation.
    tokio::spawn(async move { timeout(OBSERVATION_BOUND, dispatch).await })
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?
        .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
}

fn impossible(error: Infallible) -> BoxError {
    match error {}
}
