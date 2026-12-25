//! The private Gateway socket serializes Sandbox admission with Docker mutations.

// Owner of Docker ingress UNIX socket bind/connect and reservation table lock.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use std::{
    collections::{BTreeMap, BTreeSet},
    convert::Infallible,
    io,
    os::unix::{fs::PermissionsExt, net::UnixListener},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use bytes::Bytes;
use http::{Method, Request, Response, StatusCode, header};
use http_body_util::{BodyExt, Either, Full, Limited, combinators::UnsyncBoxBody};
use hyper::{body::Incoming, client::conn::http1, service::service_fn};
use hyper_util::rt::TokioIo;
use serde_json::Value;
use tokio::{net::UnixStream, task::JoinHandle};

#[cfg(test)]
use crate::exec_core::OwnerBudget;
use crate::exec_core::{Clock, EpochCancelToken, ExecCtx, ExecDeadline};
const STARTUP_OWNER: &str = "gateway-bootstrap";
const OBSERVATION_BOUND: Duration = Duration::from_secs(100);
const CREATE_BOUND: usize = 2 * 1024 * 1024;
const RESPONSE_BOUND: usize = 16 * 1024 * 1024;
type BoxError = Box<dyn std::error::Error + Send + Sync>;
type Body = UnsyncBoxBody<Bytes, BoxError>;

/// Per-name reservation state owned by individual request tokens (R8 / B4).
/// A pre-forward refusal removes ONLY its own token and never erases a committed or
/// sibling-pending reservation.
#[derive(Default)]
struct NameReservation {
    owner: String,
    committed: bool,
    uncertain: bool,
    pending: BTreeSet<u64>,
}

struct State {
    next_token: u64,
    active: BTreeSet<String>,
    entries: BTreeMap<String, Incarnation>,
    owners: BTreeMap<String, NameReservation>,
    volume_owners: BTreeMap<String, NameReservation>,
    clock: Arc<dyn Clock>,
    epoch: EpochCancelToken,
    startup_ctx: Option<ExecCtx>,
}

impl State {
    fn new(clock: Arc<dyn Clock>, epoch: EpochCancelToken, startup_ctx: Option<ExecCtx>) -> Self {
        Self {
            next_token: 1,
            active: BTreeSet::from([STARTUP_OWNER.to_owned()]),
            entries: BTreeMap::from([(
                STARTUP_OWNER.to_owned(),
                Incarnation {
                    exec_ctx: startup_ctx.clone(),
                    ..Incarnation::default()
                },
            )]),
            owners: BTreeMap::new(),
            volume_owners: BTreeMap::new(),
            clock,
            epoch,
            startup_ctx,
        }
    }

    fn observation_deadline(&self, owner: Option<&str>) -> ExecDeadline {
        if let Some(owner) = owner
            && let Some(ctx) = self
                .entries
                .get(owner)
                .and_then(|entry| entry.exec_ctx.as_ref())
        {
            return ctx.as_deadline().clone();
        }
        if owner == Some(STARTUP_OWNER)
            && let Some(ctx) = self.startup_ctx.as_ref()
        {
            return ctx.as_deadline().clone();
        }
        ExecDeadline::from_ms(
            OBSERVATION_BOUND.as_millis() as u64,
            Arc::clone(&self.clock),
            self.epoch.clone(),
        )
    }
}

#[derive(Default)]
struct Incarnation {
    in_flight: usize,
    uncertain: bool,
    native: Option<String>,
    native_committed: bool,
    native_uncertain: bool,
    native_pending: BTreeSet<u64>,
    containers: BTreeSet<String>,
    exec_ctx: Option<ExecCtx>,
}

struct MarkListenerDead(Arc<AtomicBool>);

impl Drop for MarkListenerDead {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

/// Closed Docker admission state for one Sandbox name after all in-flight mutations joined.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct ClosedIngress {
    pub containers: BTreeSet<String>,
    pub native_id: Option<String>,
}

/// Cloneable lock-free handle to the Epoch's Docker admission state (C6).
#[derive(Clone)]
pub struct DockerIngressHandle {
    state: Arc<Mutex<State>>,
    live: Arc<AtomicBool>,
}

impl DockerIngressHandle {
    /// Reports whether the fixed Gateway listener task is still live.
    pub fn is_live(&self) -> bool {
        self.live.load(Ordering::Acquire)
    }

    /// Admits one new name bound to the attempt's `ExecCtx` (D5).
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn admit_with_ctx(&self, name: &str, ctx: &ExecCtx) -> Result<(), &'static str> {
        ctx.check()
            .map_err(|_| "Docker admission context aborted")?;
        let mut state = self
            .state
            .lock()
            .map_err(|_| "Docker admission unavailable")?;
        if !self.is_live()
            || state.active.contains(STARTUP_OWNER)
            || state.entries.contains_key(name)
        {
            return Err("Docker admission conflicts with the original");
        }
        state.entries.insert(
            name.to_owned(),
            Incarnation {
                exec_ctx: Some(ctx.clone()),
                ..Incarnation::default()
            },
        );
        state.active.insert(name.to_owned());
        Ok(())
    }

    /// Closes ingress before reporting whether every admitted mutation is joined.
    ///
    /// A name never admitted in this Epoch is sealed empty only when the single Epoch listener is
    /// still live and startup bootstrap closed cleanly; otherwise closure fails closed as unknown.
    pub fn close(&self, name: &str) -> Result<Option<ClosedIngress>, &'static str> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| "Docker admission unavailable")?;
        if !self.is_live() {
            return Err("Docker admission listener unavailable");
        }
        DockerIngress::close_locked(&mut state, name)
    }

    /// Reads the original closed gate without changing any live admission.
    pub fn closed_mutations(&self, name: &str) -> Result<Option<ClosedIngress>, &'static str> {
        let state = self
            .state
            .lock()
            .map_err(|_| "Docker admission unavailable")?;
        if !self.is_live() || state.active.contains(name) {
            return Err("original Docker admission closure unproved");
        }
        DockerIngress::joined_mutations(&state, name)
    }
}

/// A sealed listener and the admission state of its one physical Epoch.
pub struct DockerIngress {
    state: Arc<Mutex<State>>,
    live: Arc<AtomicBool>,
    listener: JoinHandle<()>,
    /// Lifecycle bindings owned by the Epoch. Gateway socket tasks only update `state`.
    pub incarnation_bindings: super::fault::EpochIncarnationBindings,
}

impl DockerIngress {
    /// Binds the Gateway-only socket bound to the Epoch's `Clock`, `EpochCancelToken`, and optional startup `ExecCtx` (D5).
    pub fn start_with_ctx(
        path: &Path,
        upstream: &Path,
        clock: Arc<dyn Clock>,
        epoch: EpochCancelToken,
        startup_ctx: Option<ExecCtx>,
    ) -> io::Result<Self> {
        let listener = UnixListener::bind(path)?;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
        listener.set_nonblocking(true)?;
        let state = Arc::new(Mutex::new(State::new(clock, epoch, startup_ctx)));
        let live = Arc::new(AtomicBool::new(true));
        let listener_live = Arc::clone(&live);
        let serve_state = state.clone();
        let upstream = Arc::new(upstream.to_path_buf());
        let listener = tokio::net::UnixListener::from_std(listener)?;
        let job = crate::exec_core::AttemptRuntime::spawn_epoch_standing_task(
            "docker_ingress_listener",
            async move {
                let _mark_dead = MarkListenerDead(listener_live);
                let mut jobs = tokio::task::JoinSet::new();
                loop {
                    tokio::select! {
                        peer = listener.accept(), if jobs.len() < 128 => {
                            let Ok((peer, _)) = peer else { break };
                            let state = serve_state.clone();
                            let upstream = upstream.clone();
                            crate::exec_core::AttemptRuntime::spawn_in_join_set(&mut jobs, async move {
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
            },
        );
        Ok(Self {
            state,
            live,
            listener: job,
            incarnation_bindings: Default::default(),
        })
    }

    /// Returns a cloneable admission handle for off-lock executors (C6).
    pub fn handle(&self) -> DockerIngressHandle {
        DockerIngressHandle {
            state: Arc::clone(&self.state),
            live: Arc::clone(&self.live),
        }
    }

    /// Revokes stock bootstrap authority as soon as the Gateway proves healthy.
    pub fn finish_startup(&self) -> Result<(), &'static str> {
        self.close(STARTUP_OWNER)?
            .ok_or("Docker bootstrap mutations remain unproved")?;
        Ok(())
    }

    /// Closes ingress before reporting whether every admitted mutation is joined.
    pub fn close(&self, name: &str) -> Result<Option<ClosedIngress>, &'static str> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| "Docker admission unavailable")?;
        if self.listener.is_finished() || !self.live.load(Ordering::Acquire) {
            return Err("Docker admission listener unavailable");
        }
        Self::close_locked(&mut state, name)
    }

    fn close_locked(state: &mut State, name: &str) -> Result<Option<ClosedIngress>, &'static str> {
        state.active.remove(name);
        if !state.entries.contains_key(name) {
            let startup_closed_cleanly = name != STARTUP_OWNER
                && !state.active.contains(STARTUP_OWNER)
                && state
                    .entries
                    .get(STARTUP_OWNER)
                    .is_some_and(|entry| entry.in_flight == 0 && !entry.uncertain)
                && !state.owners.values().any(|res| res.owner == name);
            if !startup_closed_cleanly {
                return Err("Docker admission startup unproved");
            }
            state
                .entries
                .insert(name.to_owned(), Incarnation::default());
        }
        Self::joined_mutations(state, name)
    }

    fn joined_mutations(state: &State, name: &str) -> Result<Option<ClosedIngress>, &'static str> {
        let entry = state
            .entries
            .get(name)
            .ok_or("Docker admission original unavailable")?;
        Ok(
            (entry.in_flight == 0 && !entry.uncertain).then(|| ClosedIngress {
                containers: entry.containers.clone(),
                native_id: entry.native.clone(),
            }),
        )
    }
}

impl Drop for DockerIngress {
    fn drop(&mut self) {
        self.live.store(false, Ordering::Release);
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
                (&Method::GET | &Method::HEAD, Some("json" | "archive" | "logs"))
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

pub(super) fn container_id(value: &str) -> bool {
    crate::contract::Contract::hex_id(value)
}

/// A forwarded mutation without a complete daemon observation leaves a sticky uncertainty.
/// H-P4 / B9: refusals or failures BEFORE the forward boundary (`dispatched == false`) roll
/// back only this reservation and NEVER set `entry.uncertain` or clear other unknowns.
struct Mutation {
    state: Arc<Mutex<State>>,
    owner: String,
    token: u64,
    reserved_owner_name: Option<String>,
    reserved_native: bool,
    reserved_volume_name: Option<String>,
    dispatched: bool,
    joined: bool,
}

impl Drop for Mutation {
    fn drop(&mut self) {
        if let Ok(mut state) = self.state.lock() {
            let committed = self.dispatched && self.joined;
            if !self.dispatched && !self.joined {
                // R8 / B4 / U5: pre-forward refusal removes ONLY this request's token and NEVER
                // erases a committed, uncertain, or sibling-pending reservation.
                if let Some(name) = self.reserved_owner_name.take()
                    && let Some(res) = state.owners.get_mut(&name)
                {
                    res.pending.remove(&self.token);
                    if !res.committed && !res.uncertain && res.pending.is_empty() {
                        state.owners.remove(&name);
                    }
                }
                if let Some(name) = self.reserved_volume_name.take()
                    && let Some(res) = state.volume_owners.get_mut(&name)
                {
                    res.pending.remove(&self.token);
                    if !res.committed && !res.uncertain && res.pending.is_empty() {
                        state.volume_owners.remove(&name);
                    }
                }
                if let Some(entry) = state.entries.get_mut(&self.owner) {
                    entry.in_flight = entry.in_flight.saturating_sub(1);
                    if self.reserved_native {
                        entry.native_pending.remove(&self.token);
                        if !entry.native_committed
                            && !entry.native_uncertain
                            && entry.native_pending.is_empty()
                            && entry.containers.is_empty()
                        {
                            entry.native = None;
                        }
                    }
                }
            } else {
                if let Some(name) = self.reserved_owner_name.take()
                    && let Some(res) = state.owners.get_mut(&name)
                {
                    res.pending.remove(&self.token);
                    res.committed |= committed;
                    res.uncertain |= !self.joined;
                }
                if let Some(name) = self.reserved_volume_name.take()
                    && let Some(res) = state.volume_owners.get_mut(&name)
                {
                    res.pending.remove(&self.token);
                    res.committed |= committed;
                    res.uncertain |= !self.joined;
                }
                if let Some(entry) = state.entries.get_mut(&self.owner) {
                    entry.in_flight = entry.in_flight.saturating_sub(1);
                    if self.reserved_native {
                        entry.native_pending.remove(&self.token);
                        entry.native_committed |= committed;
                        entry.native_uncertain |= !self.joined;
                    }
                    entry.uncertain |= !self.joined;
                }
            }
        }
    }
}

enum MutationTarget<'a> {
    ImagePull {
        pinned: bool,
    },
    StartupExtractor(&'a str),
    Container {
        name: &'a str,
        removal: bool,
    },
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
        let (owner, token, reserved_owner_name, reserved_native, reserved_volume_name) = {
            let mut shared = state.lock().ok()?;
            let token = shared.next_token;
            shared.next_token = shared.next_token.checked_add(1)?;
            let mut reserved_owner_name = None;
            let mut reserved_native = false;
            let mut reserved_volume_name = None;
            let owner = match target {
                MutationTarget::ImagePull { pinned } => {
                    // The Docker pull request carries no Sandbox identity.
                    let only = shared.active.first()?;
                    if shared.active.len() != 1 || (only == STARTUP_OWNER && !pinned) {
                        return None;
                    }
                    only.clone()
                }
                MutationTarget::StartupExtractor(name) => {
                    if !shared.active.contains(STARTUP_OWNER) || shared.owners.contains_key(name) {
                        return None;
                    }
                    if shared
                        .observation_deadline(Some(STARTUP_OWNER))
                        .check()
                        .is_err()
                    {
                        return None;
                    }
                    shared.owners.insert(
                        name.to_owned(),
                        NameReservation {
                            owner: STARTUP_OWNER.to_owned(),
                            committed: false,
                            uncertain: false,
                            pending: BTreeSet::from([token]),
                        },
                    );
                    reserved_owner_name = Some(name.to_owned());
                    STARTUP_OWNER.to_owned()
                }
                MutationTarget::Container { name, removal } => {
                    let owner = &shared.owners.get(name)?.owner;
                    if owner == STARTUP_OWNER && !removal {
                        return None;
                    }
                    owner.clone()
                }
                MutationTarget::Volume(name) => shared.volume_owners.get(name)?.owner.clone(),
                MutationTarget::ContainerCreate {
                    scope,
                    native,
                    name,
                } => {
                    if !shared.active.contains(scope)
                        || scope == STARTUP_OWNER
                        || shared
                            .owners
                            .get(name)
                            .is_some_and(|res| res.owner != scope)
                        || shared.entries.iter().any(|(owner, entry)| {
                            owner != scope && entry.native.as_deref() == Some(native)
                        })
                    {
                        return None;
                    }
                    if shared.observation_deadline(Some(scope)).check().is_err() {
                        return None;
                    }
                    let entry = shared.entries.get_mut(scope)?;
                    if entry
                        .native
                        .as_deref()
                        .is_some_and(|existing| existing != native)
                    {
                        return None;
                    }
                    if entry.native.is_none() {
                        entry.native = Some(native.to_owned());
                    }
                    entry.native_pending.insert(token);
                    reserved_native = true;
                    shared
                        .owners
                        .entry(name.to_owned())
                        .or_insert_with(|| NameReservation {
                            owner: scope.to_owned(),
                            committed: false,
                            uncertain: false,
                            pending: BTreeSet::new(),
                        })
                        .pending
                        .insert(token);
                    reserved_owner_name = Some(name.to_owned());
                    scope.to_owned()
                }
                MutationTarget::VolumeCreate { native, name } => {
                    let owner = shared
                        .active
                        .iter()
                        .find(|scope| shared.entries[*scope].native.as_deref() == Some(native))?
                        .clone();
                    if shared.observation_deadline(Some(&owner)).check().is_err() {
                        return None;
                    }
                    if shared
                        .volume_owners
                        .get(name)
                        .is_some_and(|prior| prior.owner != owner)
                    {
                        return None;
                    }
                    shared
                        .volume_owners
                        .entry(name.to_owned())
                        .or_insert_with(|| NameReservation {
                            owner: owner.clone(),
                            committed: false,
                            uncertain: false,
                            pending: BTreeSet::new(),
                        })
                        .pending
                        .insert(token);
                    reserved_volume_name = Some(name.to_owned());
                    owner
                }
            };
            if !shared.active.contains(&owner)
                || shared.observation_deadline(Some(&owner)).check().is_err()
            {
                if let Some(name) = reserved_owner_name
                    && let Some(res) = shared.owners.get_mut(&name)
                {
                    res.pending.remove(&token);
                    if !res.committed && !res.uncertain && res.pending.is_empty() {
                        shared.owners.remove(&name);
                    }
                }
                if let Some(name) = reserved_volume_name
                    && let Some(res) = shared.volume_owners.get_mut(&name)
                {
                    res.pending.remove(&token);
                    if !res.committed && !res.uncertain && res.pending.is_empty() {
                        shared.volume_owners.remove(&name);
                    }
                }
                if reserved_native && let Some(entry) = shared.entries.get_mut(&owner) {
                    entry.native_pending.remove(&token);
                    if !entry.native_committed
                        && !entry.native_uncertain
                        && entry.native_pending.is_empty()
                        && entry.containers.is_empty()
                    {
                        entry.native = None;
                    }
                }
                return None;
            }
            shared.entries.get_mut(&owner)?.in_flight += 1;
            (
                owner,
                token,
                reserved_owner_name,
                reserved_native,
                reserved_volume_name,
            )
        };
        Some(Self {
            state,
            owner,
            token,
            reserved_owner_name,
            reserved_native,
            reserved_volume_name,
            dispatched: false,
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
            .is_some_and(|res| res.owner != self.owner)
        {
            return None;
        }
        let res = state
            .owners
            .entry(id.to_owned())
            .or_insert_with(|| NameReservation {
                owner: self.owner.clone(),
                committed: true,
                uncertain: false,
                pending: BTreeSet::new(),
            });
        res.committed = true;
        let entry = state.entries.get_mut(&self.owner)?;
        entry.containers.insert(id.to_owned());
        if entry.native.is_some() {
            entry.native_committed = true;
        }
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
            let name = parts
                .uri
                .query()
                .and_then(|query| query.split('&').find_map(|part| part.strip_prefix("name=")))
                .filter(|name| docker_name(name));
            let target = if matches!(class, Operation::Create) {
                let name = name.ok_or(refused)?;
                created = true;
                if startup_extractor(name, &input) {
                    MutationTarget::StartupExtractor(name)
                } else {
                    let native = labeled_native(&input).ok_or(refused)?;
                    let labels = &input["Labels"];
                    let scope = labels["openshell.ai/sandbox-name"]
                        .as_str()
                        .ok_or(refused)?;
                    if !matches!(
                        labels["openshell.ai/isolation-role"].as_str(),
                        Some("identity" | "staging" | "sandbox" | "supervisor")
                    ) {
                        return Err(refused);
                    }
                    MutationTarget::ContainerCreate {
                        scope,
                        native,
                        name,
                    }
                }
            } else {
                let native = labeled_native(&input).ok_or(refused)?;
                let name = input["Name"]
                    .as_str()
                    .filter(|name| docker_name(name))
                    .ok_or(refused)?;
                MutationTarget::VolumeCreate { native, name }
            };
            let mutation = Mutation::begin(state.clone(), target).ok_or(refused)?;
            (Either::Right(Full::new(body)), Some(mutation))
        }
        class => {
            let target = match class {
                Operation::Container(name) => MutationTarget::Container {
                    name,
                    removal: parts.method == Method::DELETE,
                },
                Operation::Volume(target) => MutationTarget::Volume(target),
                _ => MutationTarget::ImagePull {
                    pinned: parts.uri.query().is_some_and(pinned_startup_pull),
                },
            };
            (
                Either::Left(body),
                Some(Mutation::begin(state.clone(), target).ok_or(refused)?),
            )
        }
    };
    let observation_deadline = {
        let guard = state.lock().map_err(|_| StatusCode::BAD_GATEWAY)?;
        guard.observation_deadline(mutation.as_ref().map(|m| m.owner.as_str()))
    };
    if observation_deadline.check().is_err() {
        return Err(StatusCode::GATEWAY_TIMEOUT);
    }
    let mut request = Request::from_parts(parts, body);
    // Only one message uses the upstream connection. Never tunnel an upgraded socket.
    request.headers_mut().remove(header::UPGRADE);
    request.headers_mut().remove(header::EXPECT);
    request.headers_mut().insert(
        header::CONNECTION,
        header::HeaderValue::from_static("close"),
    );
    let mut mutation = mutation;
    let deadline_for_dispatch = observation_deadline.clone();
    let dispatch = async move {
        #[cfg(test)]
        crate::exec_core::test_points::hit_ingress_before_connect_async().await;
        let socket = UnixStream::connect(upstream.as_path())
            .await
            .map_err(|_| StatusCode::BAD_GATEWAY)?;
        let (mut sender, connection) = http1::handshake(TokioIo::new(socket))
            .await
            .map_err(|_| StatusCode::BAD_GATEWAY)?;
        crate::exec_core::AttemptRuntime::spawn_epoch_standing_task(
            "docker_ingress_http1",
            connection,
        );
        // H-P4: forward boundary is the first possible send; recheck immediately before send_request.
        if deadline_for_dispatch.check().is_err() {
            return Err(StatusCode::GATEWAY_TIMEOUT);
        }
        if let Some(m) = mutation.as_mut() {
            m.dispatched = true;
        }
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
    // A locally cancelled Gateway response cannot cancel a forwarded mutation observation;
    // termination follows only the bound `ExecCtx` / Epoch deadline.
    crate::exec_core::AttemptRuntime::spawn_epoch_standing_task(
        "docker_ingress_dispatch",
        async move { observation_deadline.run_cancellable(dispatch).await },
    )
    .await
    .map_err(|_| StatusCode::BAD_GATEWAY)?
    .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
}

fn labeled_native(input: &Value) -> Option<&str> {
    let labels = &input["Labels"];
    if labels["openshell.ai/managed-by"] != "openshell" {
        return None;
    }
    labels["openshell.ai/sandbox-id"]
        .as_str()
        .filter(|name| docker_name(name))
}

/// The pinned Gateway extracts one binary from a stopped, unmounted temporary container.
fn startup_extractor(name: &str, input: &Value) -> bool {
    name.strip_prefix("openshell-supervisor-extract-")
        .and_then(|suffix| suffix.split_once('-'))
        .is_some_and(|(pid, sequence)| {
            pid.parse::<u32>().is_ok_and(|pid| pid > 0) && sequence.parse::<u64>().is_ok()
        })
        && input.as_object().is_some_and(|object| object.len() == 3)
        && input["Image"]
            .as_str()
            .and_then(|image| image.strip_prefix("sha256:"))
            .is_some_and(container_id)
        && input["Entrypoint"] == serde_json::json!(["/openshell-sandbox"])
        && input["Cmd"] == serde_json::json!([])
}

fn pinned_startup_pull(query: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(&format!("http://localhost/?{query}")) else {
        return false;
    };
    let mut image = None;
    for (key, value) in url.query_pairs() {
        if key == "fromImage" && image.is_none() {
            image = Some(value);
        } else if key == "fromImage" || !value.is_empty() {
            return false;
        }
    }
    let pins = [
        crate::contract::Contract::supervisor_image(),
        crate::contract::Contract::sandbox_runtime_image(),
    ];
    image.is_some_and(|name| pins.iter().flatten().any(|pin| pin == &name))
}

fn impossible(error: Infallible) -> BoxError {
    match error {}
}

#[cfg(test)]
mod fixtures;

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn two_live_sandboxes_join_only_their_own_mutations() {
        let path =
            std::env::temp_dir().join(format!("openkit-ingress-{}.sock", std::process::id()));
        let gate = DockerIngress::start(&path, &path.with_extension("daemon")).unwrap();
        std::fs::remove_file(path).unwrap();
        gate.finish_startup().unwrap();
        let begin = |target| Mutation::begin(gate.state.clone(), target);
        let create = |scope, native, name| {
            begin(MutationTarget::ContainerCreate {
                scope,
                native,
                name,
            })
        };
        gate.admit("nh-a").unwrap();
        let mut first = create("nh-a", "id-a", "a").unwrap();
        let id = "a".repeat(64);
        first.record_container(&id).unwrap();
        first.joined = true;
        drop(first);

        gate.admit("nh-b").unwrap();
        assert!(gate.admit("nh-a").is_err());
        assert!(create("nh-b", "id-a", "other").is_none());
        assert!(create("nh-b", "id-b", "a").is_none());
        let mut second = create("nh-b", "id-b", "b").unwrap();
        let volume = |native, name| begin(MutationTarget::VolumeCreate { native, name });
        let mut writer = volume("id-a", "volume-a").unwrap();
        assert!(volume("id-b", "volume-a").is_none());
        assert!(begin(MutationTarget::ImagePull { pinned: false }).is_none());

        assert_eq!(gate.close("nh-a").unwrap(), None);
        writer.joined = true;
        drop(writer);
        assert_eq!(
            gate.closed_mutations("nh-a").unwrap(),
            Some(ClosedIngress {
                containers: BTreeSet::from([id]),
                native_id: Some("id-a".to_owned()),
            })
        );
        assert!(begin(MutationTarget::Volume("volume-a")).is_none());
        assert!(create("nh-a", "id-a", "late").is_none());
        assert!(gate.admit("nh-a").is_err());
        assert!(gate.closed_mutations("nh-b").is_err());
        let container = |name| {
            begin(MutationTarget::Container {
                name,
                removal: false,
            })
        };
        assert!(container("a").is_none());
        let mut live = container("b").unwrap();
        live.joined = true;
        drop(live);
        assert_eq!(gate.close("nh-b").unwrap(), None);
        second.joined = true;
        drop(second);
        assert_eq!(
            gate.closed_mutations("nh-b").unwrap(),
            Some(ClosedIngress {
                containers: BTreeSet::new(),
                native_id: Some("id-b".to_owned()),
            })
        );
    }

    #[tokio::test]
    async fn close_never_admitted_fails_closed_before_startup_finishes_or_when_listener_dead() {
        let suffix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "openkit-ingress-never-{}-{suffix}.sock",
            std::process::id()
        ));
        let gate = DockerIngress::start(&path, &path.with_extension("daemon")).unwrap();
        let _ = std::fs::remove_file(&path);
        let handle = gate.handle();

        // Point 2: while startup bootstrap is still active, a never-admitted name is unknown, not empty.
        assert_eq!(
            handle.close("nh-before-startup"),
            Err("Docker admission startup unproved")
        );

        gate.finish_startup().unwrap();
        // Once startup closed cleanly and the listener is live, closing seals the name empty permanently.
        assert_eq!(
            handle.close("nh-never-admitted"),
            Ok(Some(ClosedIngress::default()))
        );
        assert_eq!(
            handle.closed_mutations("nh-never-admitted"),
            Ok(Some(ClosedIngress::default()))
        );
        assert!(gate.admit("nh-never-admitted").is_err());
        assert!(
            Mutation::begin(
                gate.state.clone(),
                MutationTarget::ContainerCreate {
                    scope: "nh-never-admitted",
                    native: "late-id",
                    name: "late-ctr",
                }
            )
            .is_none()
        );

        // If bootstrap carried uncertainty, sealing a never-admitted name stays fail-closed.
        gate.state
            .lock()
            .unwrap()
            .entries
            .get_mut(STARTUP_OWNER)
            .unwrap()
            .uncertain = true;
        assert_eq!(
            handle.close("nh-uncertain-startup"),
            Err("Docker admission startup unproved")
        );
        gate.state
            .lock()
            .unwrap()
            .entries
            .get_mut(STARTUP_OWNER)
            .unwrap()
            .uncertain = false;

        // Point 2: once the single Epoch listener ends, closing any name fails closed as unknown.
        drop(gate);
        assert!(!handle.is_live());
        assert_eq!(
            handle.close("nh-after-listener-dead"),
            Err("Docker admission listener unavailable")
        );
    }

    #[tokio::test]
    async fn stock_bootstrap_joins_and_closes_before_sandbox_admission() {
        let suffix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "openkit-ingress-bootstrap-{}-{suffix}",
            std::process::id()
        ));
        std::fs::create_dir(&root).unwrap();
        struct Scratch(PathBuf);
        impl Drop for Scratch {
            fn drop(&mut self) {
                std::fs::remove_dir_all(&self.0).unwrap();
            }
        }
        let root = Scratch(root);
        let daemon_path = root.0.join("daemon");
        let gate_path = root.0.join("gate");
        let daemon = tokio::net::UnixListener::bind(&daemon_path).unwrap();
        let ingress = DockerIngress::start(&gate_path, &daemon_path).unwrap();
        let name = "openshell-supervisor-extract-42-0";
        let input = serde_json::json!({
            "Image": format!("sha256:{}", "a".repeat(64)),
            "Entrypoint": ["/openshell-sandbox"],
            "Cmd": [],
        });
        let fake_daemon = tokio::spawn(async move {
            for (method, path, status, response) in [
                (
                    Method::POST,
                    "/images/create".to_owned(),
                    StatusCode::OK,
                    "{}".to_owned(),
                ),
                (
                    Method::POST,
                    "/containers/create".to_owned(),
                    StatusCode::CREATED,
                    serde_json::json!({"Id": "b".repeat(64)}).to_string(),
                ),
                (
                    Method::DELETE,
                    format!("/containers/{name}"),
                    StatusCode::NO_CONTENT,
                    String::new(),
                ),
            ] {
                let (socket, _) = daemon.accept().await.unwrap();
                hyper::server::conn::http1::Builder::new()
                    .keep_alive(false)
                    .serve_connection(
                        TokioIo::new(socket),
                        service_fn(|request: Request<Incoming>| {
                            let method = method.clone();
                            let path = path.clone();
                            let response = response.clone();
                            async move {
                                assert_eq!(request.method(), method);
                                assert_eq!(request.uri().path(), path);
                                request.into_body().collect().await.unwrap();
                                Ok::<_, Infallible>(
                                    Response::builder()
                                        .status(status)
                                        .body(Full::new(Bytes::from(response)))
                                        .unwrap(),
                                )
                            }
                        }),
                    )
                    .await
                    .unwrap();
            }
        });
        let client = reqwest::Client::builder()
            .no_proxy()
            .unix_socket(gate_path)
            .timeout(Duration::from_secs(3))
            .build()
            .unwrap();
        let pin = crate::contract::sandbox_runtime_image().unwrap();
        let pull =
            reqwest::Url::parse_with_params("http://localhost/images/create", [("fromImage", pin)])
                .unwrap();
        assert!(ingress.admit("nh-target").is_err());
        let unknown = client
            .post("http://localhost/images/create?fromImage=unrelated")
            .send()
            .await
            .unwrap();
        assert_eq!(unknown.status(), StatusCode::CONFLICT);
        assert_eq!(
            client.post(pull).send().await.unwrap().status(),
            StatusCode::OK
        );
        let create = format!("http://localhost/containers/create?name={name}");
        let mut mounted = input.clone();
        mounted["HostConfig"] = serde_json::json!({"Binds": ["/var:/tmp"]});
        assert_eq!(
            client
                .post(&create)
                .body(mounted.to_string())
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::CONFLICT
        );
        assert_eq!(
            client
                .post(&create)
                .body(input.to_string())
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::CREATED
        );
        let container = format!("http://localhost/containers/{name}");
        assert_eq!(
            client
                .post(format!("{container}/start"))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::CONFLICT
        );
        assert_eq!(
            client.delete(container).send().await.unwrap().status(),
            StatusCode::NO_CONTENT
        );
        fake_daemon.await.unwrap();
        ingress.finish_startup().unwrap();
        ingress.admit("nh-target").unwrap();
        assert_eq!(
            client
                .post("http://localhost/containers/create?name=openshell-supervisor-extract-42-1")
                .body(input.to_string())
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::CONFLICT
        );
    }

    #[tokio::test]
    async fn l2_docker_ingress_exec_ctx_aborts_on_deadline_and_epoch_invalidation() {
        use crate::exec_core::AttemptId;
        use crate::exec_core::{AttemptCancelHandle, ManualClock};

        let suffix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "openkit-ingress-l2-{}-{suffix}",
            std::process::id()
        ));
        std::fs::create_dir(&root).unwrap();
        struct Scratch(PathBuf);
        impl Drop for Scratch {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let root = Scratch(root);
        let daemon_path = root.0.join("daemon");
        let gate_path = root.0.join("gate");
        let daemon = tokio::net::UnixListener::bind(&daemon_path).unwrap();
        // Fake daemon accepts connections and stalls forever without replying.
        let stalled_daemon = tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((socket, _)) = daemon.accept().await {
                held.push(socket);
            }
        });

        let clock = Arc::new(ManualClock::new(10_000));
        let epoch = EpochCancelToken::new();
        let ingress = DockerIngress::start_with_ctx(
            &gate_path,
            &daemon_path,
            clock.clone(),
            epoch.clone(),
            None,
        )
        .unwrap();
        ingress.finish_startup().unwrap();
        let handle = ingress.handle();

        // Case 1: Admitted sandbox mutation aborts promptly on ManualClock deadline expiry
        // (far below the old 100s OBSERVATION_BOUND) and marks mutation uncertain.
        let cancel = AttemptCancelHandle::new();
        let ctx = ExecCtx::bind(
            AttemptId::for_test(301),
            OwnerBudget::new(250, None, None),
            clock.now(),
            clock.clone(),
            cancel,
            epoch.clone(),
        );
        handle.admit_with_ctx("nh-l2-deadline", &ctx).unwrap();

        let client = reqwest::Client::builder()
            .unix_socket(gate_path.clone())
            .build()
            .unwrap();
        let create_body = serde_json::json!({
            "Image": format!("sha256:{}", "a".repeat(64)),
            "Labels": {
                "openshell.ai/managed-by": "openshell",
                "openshell.ai/sandbox-id": "native-l2",
                "openshell.ai/sandbox-name": "nh-l2-deadline",
                "openshell.ai/isolation-role": "sandbox",
            },
        });
        let clock_adv = clock.clone();
        let adv = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(30)).await;
            clock_adv.advance_ms(250);
        });
        let started = std::time::Instant::now();
        let resp = client
            .post("http://localhost/containers/create?name=sbx-l2-1")
            .body(create_body.to_string())
            .send()
            .await
            .unwrap();
        adv.await.unwrap();
        assert_eq!(resp.status(), StatusCode::GATEWAY_TIMEOUT);
        assert!(started.elapsed() < Duration::from_secs(5));
        assert_eq!(handle.close("nh-l2-deadline").unwrap(), None);

        // Case 2: Epoch invalidation aborts an in-flight read immediately.
        let epoch_inv = epoch.clone();
        let inv = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(30)).await;
            epoch_inv.invalidate("epoch failed");
        });
        let started_read = std::time::Instant::now();
        let resp_read = client.get("http://localhost/_ping").send().await.unwrap();
        inv.await.unwrap();
        assert_eq!(resp_read.status(), StatusCode::GATEWAY_TIMEOUT);
        assert!(started_read.elapsed() < Duration::from_secs(5));

        stalled_daemon.abort();
    }
}
