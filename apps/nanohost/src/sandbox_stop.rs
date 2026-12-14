//! Outside observations for exact same-Epoch Sandbox stop.

use std::{
    borrow::Cow,
    collections::{BTreeMap, BTreeSet},
    ffi::CString,
    fs, io,
    io::Read,
    os::{
        fd::OwnedFd,
        unix::{ffi::OsStrExt, fs::OpenOptionsExt},
    },
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use serde::Deserialize;
use sha2::{Digest, Sha256};

use crate::{
    credential_carrier::in_mount_namespace, docker_ingress::container_id,
    persistent_volume::StorageMount,
};

/// Fixed production systemd cgroup parent selected by the private daemon.
const CGROUP_ROOT: &str = "/sys/fs/cgroup/openkit.slice/openkit-nanohost.slice";

/// Scope of the source projection inside the Epoch's already-pinned daemon mount namespace.
/// `parent_gate` serializes only local kernel remount/mkdir/unmount syscalls on `root` so
/// concurrent disjoint Sandboxes never race the read-only mount parent invariant (C6).
#[derive(Clone)]
pub(crate) struct SourceProjection {
    namespace: Arc<OwnedFd>,
    root: PathBuf,
    parent_gate: Arc<Mutex<()>>,
}

impl SourceProjection {
    /// Establishes the source parent as a distinct read-only mount before Gateway ingress opens.
    pub(crate) fn start(namespace: Arc<OwnedFd>, root: PathBuf) -> Result<Self, &'static str> {
        in_mount_namespace(Some(&namespace), || {
            fs::create_dir(&root).map_err(|_| "Sandbox source parent unavailable")?;
            mount(Some(&root), &root, libc::MS_BIND)?;
            remount(&root, false)?;
            require_read_only(&root)
        })?;
        Ok(Self {
            namespace,
            root,
            parent_gate: Arc::new(Mutex::new(())),
        })
    }

    /// Mounts only NanoHost-owned sources at deterministic ordinal paths below the original name.
    pub(crate) fn prepare(
        &self,
        name: &str,
        mounts: &[StorageMount],
    ) -> Result<PathBuf, &'static str> {
        let parent = self.root.join(name);
        in_mount_namespace(Some(&self.namespace), || {
            self.with_writable_parent(|| {
                fs::create_dir(&parent).map_err(|_| "Sandbox source reservation unavailable")?;
                for (index, item) in mounts.iter().enumerate() {
                    let to = parent.join(index.to_string());
                    if let Some(credential) = &item.credential {
                        let source = credential.source()?;
                        fs::OpenOptions::new()
                            .create_new(true)
                            .write(true)
                            .open(&to)
                            .map_err(|_| "Sandbox carrier projection unavailable")?;
                        mount(Some(source), &to, libc::MS_BIND)?;
                        mount(
                            None,
                            &to,
                            libc::MS_BIND | libc::MS_REMOUNT | libc::MS_RDONLY,
                        )?;
                    } else {
                        fs::create_dir(&to).map_err(|_| "Sandbox Volume projection unavailable")?;
                        mount(Some(&item.source), &to, libc::MS_BIND)?;
                    }
                }
                Ok(())
            })
        })?;
        Ok(parent)
    }

    /// Strictly withdraws every original projection before cgroup kill.
    pub(crate) fn withdraw(&self, name: &str) -> Result<(), &'static str> {
        let parent = self.root.join(name);
        in_mount_namespace(Some(&self.namespace), || {
            self.with_writable_parent(|| {
                let entries = match fs::read_dir(&parent) {
                    Ok(entries) => entries,
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {
                        return require_no_mounts(&parent);
                    }
                    Err(_) => return Err("Sandbox source inventory unavailable"),
                };
                for entry in entries {
                    let entry = entry.map_err(|_| "Sandbox source inventory unavailable")?;
                    let path = entry.path();
                    if !entry
                        .file_name()
                        .to_str()
                        .is_some_and(|name| name.parse::<usize>().is_ok())
                    {
                        return Err("Sandbox source inventory conflicts with the projection");
                    }
                    if mount_present(&path)? {
                        unmount(&path)?;
                    }
                    let kind = fs::symlink_metadata(&path)
                        .map_err(|_| "Sandbox source unavailable")?
                        .file_type();
                    if kind.is_dir() {
                        fs::remove_dir(path)
                    } else if kind.is_file() {
                        fs::remove_file(path)
                    } else {
                        return Err("Sandbox source path conflicts with the projection");
                    }
                    .map_err(|_| "Sandbox source removal unavailable")?;
                }
                fs::remove_dir(&parent).map_err(|_| "Sandbox source removal unavailable")?;
                require_no_mounts(&parent)
            })
        })
    }

    /// Checks the final outside absence and the source parent's closed kernel gate.
    pub(crate) fn require_absent(&self, name: &str) -> Result<(), &'static str> {
        let _gate = self
            .parent_gate
            .lock()
            .map_err(|_| "Sandbox source gate unavailable")?;
        let parent = self.root.join(name);
        in_mount_namespace(Some(&self.namespace), || {
            require_read_only(&self.root)?;
            require_no_mounts(&parent)?;
            match fs::symlink_metadata(parent) {
                Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
                _ => Err("Sandbox source path remains"),
            }
        })
    }

    /// Checks the deterministically named carrier in the same retained daemon namespace.
    pub(crate) fn require_carrier_absent(
        &self,
        run_root: &Path,
        name: &str,
    ) -> Result<(), &'static str> {
        let path = run_root.join(format!("credentials-{:x}", Sha256::digest(name.as_bytes())));
        in_mount_namespace(Some(&self.namespace), || {
            require_no_mounts(&path)?;
            match fs::symlink_metadata(path) {
                Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
                _ => Err("Sandbox carrier path remains"),
            }
        })
    }

    /// Takes the kernel's view of every projected Volume and credential source.
    pub(crate) fn readiness_mounts(&self) -> Result<(PathBuf, BTreeSet<PathBuf>), &'static str> {
        let _gate = self
            .parent_gate
            .lock()
            .map_err(|_| "Sandbox source gate unavailable")?;
        let root = self.root.clone();
        in_mount_namespace(Some(&self.namespace), || {
            require_read_only(&root)?;
            let mut mounts = BTreeSet::new();
            for (path, _) in mount_rows()? {
                if path != root && path.starts_with(&root) && !mounts.insert(path) {
                    return Err("Sandbox mount has stacked source projections");
                }
            }
            Ok((root, mounts))
        })
    }

    /// Observes the kernel gate after any incomplete source operation.
    pub(crate) fn require_closed_gate(&self) -> Result<(), &'static str> {
        let _gate = self
            .parent_gate
            .lock()
            .map_err(|_| "Sandbox source gate unavailable")?;
        in_mount_namespace(Some(&self.namespace), || require_read_only(&self.root))
    }

    fn with_writable_parent<T>(
        &self,
        change: impl FnOnce() -> Result<T, &'static str>,
    ) -> Result<T, &'static str> {
        let _gate = self
            .parent_gate
            .lock()
            .map_err(|_| "Sandbox source gate unavailable")?;
        require_read_only(&self.root)?;
        remount(&self.root, true)?;
        let result = change();
        remount(&self.root, false)?;
        require_read_only(&self.root)?;
        result
    }
}

fn remount(path: &Path, writable: bool) -> Result<(), &'static str> {
    let mut flags = libc::MS_BIND | libc::MS_REMOUNT;
    if !writable {
        flags |= libc::MS_RDONLY;
    }
    mount(None, path, flags)
}

fn mount(source: Option<&Path>, target: &Path, flags: libc::c_ulong) -> Result<(), &'static str> {
    let source = source.map(c_path).transpose()?;
    let target = c_path(target)?;
    // SAFETY: fixed mount flags and paths beneath the Epoch-owned mount or verified backing paths.
    if unsafe {
        libc::mount(
            source
                .as_ref()
                .map_or(std::ptr::null(), |path| path.as_ptr()),
            target.as_ptr(),
            std::ptr::null(),
            flags,
            std::ptr::null(),
        )
    } != 0
    {
        return Err("Sandbox source mount operation unproved");
    }
    Ok(())
}

pub(crate) fn unmount(path: &Path) -> Result<(), &'static str> {
    let path = c_path(path)?;
    // SAFETY: the caller has pinned the mount namespace and supplied its exact owned path.
    if unsafe { libc::umount2(path.as_ptr(), 0) } != 0 {
        return Err("Sandbox source remains mounted");
    }
    Ok(())
}

fn c_path(path: &Path) -> Result<CString, &'static str> {
    CString::new(path.as_os_str().as_bytes()).map_err(|_| "Sandbox mount path invalid")
}

fn mount_rows() -> Result<Vec<(PathBuf, bool)>, &'static str> {
    let table = fs::read_to_string("/proc/thread-self/mountinfo")
        .map_err(|_| "Sandbox mount inventory unreadable")?;
    table
        .lines()
        .map(|row| {
            let mut fields = row.split_whitespace().skip(4);
            let path = fields.next().ok_or("Sandbox mount inventory invalid")?;
            let mode = fields.next().ok_or("Sandbox mount inventory invalid")?;
            Ok((
                PathBuf::from(path),
                mode.split(',').any(|flag| flag == "ro"),
            ))
        })
        .collect()
}

/// Checks the start namespace before any former Epoch root can be removed or placed in custody.
pub(crate) fn require_prior_mounts_absent(root: &Path) -> Result<(), &'static str> {
    if mount_rows()?
        .iter()
        .any(|(mount, _)| mount != root && mount.starts_with(root))
    {
        return Err("NanoHost prior Epoch still has descendant mounts");
    }
    Ok(())
}

pub(crate) fn mount_present(path: &Path) -> Result<bool, &'static str> {
    Ok(mount_rows()?.iter().any(|(mount, _)| mount == path))
}

pub(crate) fn require_no_mounts(path: &Path) -> Result<(), &'static str> {
    if mount_rows()?
        .iter()
        .any(|(mount, _)| mount.starts_with(path))
    {
        return Err("Sandbox effect-capable mounts remain");
    }
    Ok(())
}

fn require_read_only(path: &Path) -> Result<(), &'static str> {
    let rows = mount_rows()?;
    let mut matching = rows.iter().filter(|(mount, _)| mount == path);
    if matching.next().is_none_or(|(_, read_only)| !read_only) || matching.next().is_some() {
        return Err("Sandbox source parent is not proved read-only");
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Container {
    id: String,
    labels: Option<BTreeMap<String, String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ContainerInspect {
    id: String,
    state: ContainerState,
    config: ContainerConfig,
    mounts: Option<serde_json::Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ContainerConfig {
    labels: Option<BTreeMap<String, String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ContainerState {
    pid: u32,
    status: String,
}

impl ContainerState {
    fn inactive(&self) -> bool {
        self.pid == 0 && matches!(self.status.as_str(), "created" | "exited" | "dead")
    }

    fn running_pid(&self) -> Option<u32> {
        (self.pid > 0 && matches!(self.status.as_str(), "running" | "paused" | "restarting"))
            .then_some(self.pid)
    }
}

/// Physical identity and mounts from a single private-daemon readback.
pub(crate) struct ReadinessContainer {
    pub name: String,
    pub native_id: String,
    pub workload: bool,
    pub ready: bool,
    pub mounts: serde_json::Value,
}

fn daemon_client(socket: &Path) -> Result<reqwest::Client, &'static str> {
    reqwest::Client::builder()
        .no_proxy()
        .unix_socket(socket.to_path_buf())
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|_| "Sandbox Docker census unavailable")
}

async fn daemon_inventory(client: &reqwest::Client) -> Result<Vec<Container>, &'static str> {
    let response = client
        .get("http://localhost/containers/json?all=1")
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|_| "Sandbox Docker census unavailable")?;
    let all: Vec<Container> = decode_census(response).await?;
    let mut seen = BTreeSet::new();
    if all.iter().any(|item| !container_id(&item.id) || !seen.insert(item.id.clone())) {
        return Err("Sandbox Docker census contains invalid IDs");
    }
    Ok(all)
}

async fn inspect_container(
    client: &reqwest::Client,
    id: &str,
) -> Result<Option<ContainerInspect>, &'static str> {
    if !container_id(id) {
        return Err("Sandbox Docker census contains invalid IDs");
    }
    let response = client
        .get(format!("http://localhost/containers/{id}/json"))
        .send()
        .await
        .map_err(|_| "Sandbox Docker member inspect unavailable")?;
    if response.status() == http::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    let response = response
        .error_for_status()
        .map_err(|_| "Sandbox Docker member inspect unavailable")?;
    let observed: ContainerInspect = decode_census(response).await?;
    if observed.id != id {
        return Err("Sandbox Docker inspect conflicts with the original");
    }
    Ok(Some(observed))
}

/// Enumerates every state on the private daemon; no labels are used to hide unknown footprints.
pub(crate) async fn observe_readiness_containers(
    socket: &Path,
) -> Result<Vec<ReadinessContainer>, &'static str> {
    crate::exec_ctx::ExecDeadline::from_std_deadline(Instant::now() + Duration::from_secs(20))
        .run_cancellable(async {
        let client = daemon_client(socket)?;
        let listed = daemon_inventory(&client).await?;
        let mut census = Vec::with_capacity(listed.len());
        for item in listed {
            let observed = inspect_container(&client, &item.id)
                .await?
                .ok_or("Sandbox Docker census changed during observation")?;
            let labels = observed.config.labels.as_ref()
                .filter(|labels| Some(*labels) == item.labels.as_ref())
                .ok_or("Sandbox Docker census cannot attribute a container")?;
            let text = |key: &str| labels.get(key).map(String::as_str);
            let role = text("openshell.ai/isolation-role");
            if text("openshell.ai/managed-by") != Some("openshell")
                || text("openshell.ai/sandbox-namespace") != Some(crate::openshell_address::GATEWAY_WORKSPACE)
                || !matches!(role, Some("identity" | "staging" | "sandbox" | "supervisor"))
            {
                return Err("Sandbox Docker census cannot attribute a container");
            }
            let mounts = observed.mounts.filter(serde_json::Value::is_array)
                .ok_or("Sandbox Docker mount inventory unavailable")?;
            census.push(ReadinessContainer {
                name: text("openshell.ai/sandbox-name")
                    .ok_or("Sandbox Docker name unavailable")?.to_owned(),
                native_id: text("openshell.ai/sandbox-id")
                    .ok_or("Sandbox Docker original unavailable")?.to_owned(),
                workload: role == Some("sandbox"),
                ready: observed.state.status == "running" && observed.state.pid > 0,
                mounts,
            });
        }
        Ok(census)
    }).await.map_err(|_| "Sandbox Docker readiness census timed out")?
}

/// One complete Docker census and the original cgroups proved for its stop operation.
pub(crate) struct StopContainers {
    client: reqwest::Client,
    ids: BTreeSet<String>,
    groups: BTreeSet<PathBuf>,
    name: String,
    native_id: Option<String>,
    cgroup_root: PathBuf,
}

impl StopContainers {
    /// Unions the private daemon census with IDs observed at the ingress before it closed.
    pub(crate) async fn observe(
        socket: &Path,
        name: &str,
        native_id: Option<&str>,
        admitted: BTreeSet<String>,
        #[cfg(test)] fixture_cgroup_root: Option<&Path>,
    ) -> Result<Self, &'static str> {
        let client = daemon_client(socket)?;
        let mut this = Self {
            client,
            ids: admitted,
            groups: BTreeSet::new(),
            name: name.to_owned(),
            native_id: native_id.map(str::to_owned),
            #[cfg(not(test))]
            cgroup_root: PathBuf::from(CGROUP_ROOT),
            #[cfg(test)]
            cgroup_root: fixture_cgroup_root
                .unwrap_or(Path::new(CGROUP_ROOT))
                .to_path_buf(),
        };
        let observed = this.inventory().await?;
        this.ids.extend(observed);
        for id in &this.ids {
            if let Some(group) = this.observe_member_group(id).await? {
                this.groups.insert(group);
            }
        }
        this.groups.extend(this.residual_groups()?);
        Ok(this)
    }

    fn owns(&self, labels: Option<&BTreeMap<String, String>>) -> bool {
        labels.is_some_and(|labels| {
            labels.get("openshell.ai/sandbox-name") == Some(&self.name)
                && self.native_id.as_ref().is_some_and(|native_id| {
                    labels.get("openshell.ai/sandbox-id") == Some(native_id)
                })
                && labels
                    .get("openshell.ai/managed-by")
                    .is_some_and(|value| value == "openshell")
                && labels
                    .get("openshell.ai/isolation-role")
                    .is_some_and(|value| {
                        matches!(
                            value.as_str(),
                            "identity" | "staging" | "sandbox" | "supervisor"
                        )
                    })
        })
    }

    async fn inventory(&self) -> Result<BTreeSet<String>, &'static str> {
        let mut original = BTreeSet::new();
        for item in daemon_inventory(&self.client).await? {
            if self.owns(item.labels.as_ref()) {
                original.insert(item.id);
            } else if self.ids.contains(&item.id)
                || item.labels.as_ref().is_some_and(|labels| {
                    labels.get("openshell.ai/sandbox-name") == Some(&self.name)
                })
            {
                return Err("Sandbox Docker census conflicts with the original");
            }
        }
        Ok(original)
    }

    async fn inspect(&self, id: &str) -> Result<Option<ContainerState>, &'static str> {
        let Some(observed) = inspect_container(&self.client, id).await? else {
            return Ok(None);
        };
        if !self.owns(observed.config.labels.as_ref()) {
            return Err("Sandbox Docker inspect conflicts with the original");
        }
        Ok(Some(observed.state))
    }

    /// Resolves a live member by its inspected PID and rechecks the same process and identity.
    async fn observe_member_group(&self, id: &str) -> Result<Option<PathBuf>, &'static str> {
        // A helper can exit between the list, inspect, and procfs reads. Take a short
        // fresh sample within the caller's existing Stop deadline before holding.
        for attempt in 0..3 {
            let Some(member) = self.inspect(id).await? else {
                return Ok(None);
            };
            if member.inactive() {
                return Ok(None);
            }
            if let Some(pid) = member.running_pid() {
                let observation = observe_pid_group(&self.cgroup_root, pid, id);
                let Some(current) = self.inspect(id).await? else {
                    return Ok(None);
                };
                if current.inactive() {
                    return Ok(None);
                }
                if current.running_pid() == Some(pid)
                    && let Some((process, membership, group)) = observation
                    && crate::epoch_coordinator::read_process_cgroup(&process).as_ref()
                        == Some(&membership)
                {
                    return Ok(Some(group));
                }
            }
            if attempt < 2 {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }
        Err("Live Sandbox container has no proved cgroup")
    }

    /// Checks extant groups for already exited or absent members using the same exact IDs.
    fn residual_groups(&self) -> Result<BTreeSet<PathBuf>, &'static str> {
        let mut found = BTreeSet::new();
        let mut pending = vec![self.cgroup_root.clone()];
        let mut directories = 0;
        while let Some(path) = pending.pop() {
            let entries = match fs::read_dir(&path) {
                Ok(entries) => entries,
                Err(error)
                    if error.kind() == io::ErrorKind::NotFound
                        && path != self.cgroup_root
                        && self.cgroup_root.is_dir() =>
                {
                    continue;
                }
                Err(_) => return Err("Sandbox cgroup census unavailable"),
            };
            for entry in entries {
                let entry = entry.map_err(|_| "Sandbox cgroup census incomplete")?;
                let kind = entry
                    .file_type()
                    .map_err(|_| "Sandbox cgroup census incomplete")?;
                if kind.is_symlink() {
                    return Err("Sandbox cgroup census conflicts with the Epoch");
                }
                if !kind.is_dir() {
                    continue;
                }
                directories += 1;
                if directories > 4096 {
                    return Err("Sandbox cgroup census exceeded its bound");
                }
                let name = entry.file_name();
                if group_container_id(&name).is_some_and(|id| self.ids.contains(id)) {
                    found.insert(entry.path());
                } else {
                    pending.push(entry.path());
                }
            }
        }
        Ok(found)
    }

    // L4-DELETE: superseded by `freeze_with_ctx(&ExecCtx)`
    /// Freezes every extant original group and observes frozen state before source withdrawal,
    /// checking `ExecutionContext` before writing any cgroup control file and during wait (C7, A3).
    pub(crate) fn freeze_before(
        &self,
        ctx: &crate::epoch_coordinator::ExecutionContext,
    ) -> Result<(), &'static str> {
        for group in &self.groups {
            ctx.check_gate()
                .map_err(|_| "Sandbox cgroup freeze aborted before control write")?;
            if cgroup_state(group, &self.cgroup_root)?.is_some() {
                ctx.check_gate()
                    .map_err(|_| "Sandbox cgroup freeze aborted before control write")?;
                write_control(group, &self.cgroup_root, "cgroup.freeze", b"1")?;
                wait_state_cancellable(group, &self.cgroup_root, ctx, |(_, frozen)| frozen)?;
            }
        }
        Ok(())
    }

    // L4-DELETE: superseded by `kill_join_with_ctx(&ExecCtx)`
    /// Joins the original tasks and clears the freezer, checking `ExecutionContext` before each control write (C7, A3).
    pub(crate) fn kill_join_before(
        &self,
        ctx: &crate::epoch_coordinator::ExecutionContext,
    ) -> Result<(), &'static str> {
        for group in &self.groups {
            ctx.check_gate()
                .map_err(|_| "Sandbox cgroup kill aborted before control write")?;
            if let Some((populated, frozen)) = cgroup_state(group, &self.cgroup_root)? {
                if populated && !frozen {
                    return Err("Sandbox cgroup is no longer frozen");
                }
                if populated {
                    ctx.check_gate()
                        .map_err(|_| "Sandbox cgroup kill aborted before control write")?;
                    write_control(group, &self.cgroup_root, "cgroup.kill", b"1")?;
                    wait_state_cancellable(group, &self.cgroup_root, ctx, |(populated, _)| {
                        !populated
                    })?;
                }
                if cgroup_state(group, &self.cgroup_root)?.is_some() {
                    ctx.check_gate()
                        .map_err(|_| "Sandbox cgroup unfreeze aborted before control write")?;
                    write_control(group, &self.cgroup_root, "cgroup.freeze", b"0")?;
                    wait_state_cancellable(
                        group,
                        &self.cgroup_root,
                        ctx,
                        |(populated, frozen)| !populated && !frozen,
                    )?;
                }
            }
        }
        Ok(())
    }

    /// Freezes every extant original group and observes frozen state before source withdrawal,
    /// checking `ExecCtx` before each cgroup control write and during wait (D5, A3).
    #[allow(dead_code)]
    pub(crate) fn freeze_with_ctx(&self, ctx: &crate::exec_ctx::ExecCtx) -> Result<(), &'static str> {
        for group in &self.groups {
            ctx.check()
                .map_err(|_| "Sandbox cgroup freeze aborted before control write")?;
            if cgroup_state(group, &self.cgroup_root)?.is_some() {
                ctx.check()
                    .map_err(|_| "Sandbox cgroup freeze aborted before control write")?;
                write_control(group, &self.cgroup_root, "cgroup.freeze", b"1")?;
                wait_state_with_ctx(group, &self.cgroup_root, ctx, |(_, frozen)| frozen)?;
            }
        }
        Ok(())
    }

    /// Joins the original tasks and clears the freezer, checking `ExecCtx` before each control write (D5, A3).
    #[allow(dead_code)]
    pub(crate) fn kill_join_with_ctx(
        &self,
        ctx: &crate::exec_ctx::ExecCtx,
    ) -> Result<(), &'static str> {
        for group in &self.groups {
            ctx.check()
                .map_err(|_| "Sandbox cgroup kill aborted before control write")?;
            if let Some((populated, frozen)) = cgroup_state(group, &self.cgroup_root)? {
                if populated && !frozen {
                    return Err("Sandbox cgroup is no longer frozen");
                }
                if populated {
                    ctx.check()
                        .map_err(|_| "Sandbox cgroup kill aborted before control write")?;
                    write_control(group, &self.cgroup_root, "cgroup.kill", b"1")?;
                    wait_state_with_ctx(group, &self.cgroup_root, ctx, |(populated, _)| {
                        !populated
                    })?;
                }
                if cgroup_state(group, &self.cgroup_root)?.is_some() {
                    ctx.check()
                        .map_err(|_| "Sandbox cgroup unfreeze aborted before control write")?;
                    write_control(group, &self.cgroup_root, "cgroup.freeze", b"0")?;
                    wait_state_with_ctx(
                        group,
                        &self.cgroup_root,
                        ctx,
                        |(populated, frozen)| !populated && !frozen,
                    )?;
                }
            }
        }
        Ok(())
    }

    /// Freezes every extant original group and observes frozen state before source withdrawal.
    #[cfg(test)]
    pub(crate) fn freeze(&self, deadline: Instant) -> Result<(), &'static str> {
        for group in &self.groups {
            if cgroup_state(group, &self.cgroup_root)?.is_some() {
                write_control(group, &self.cgroup_root, "cgroup.freeze", b"1")?;
                wait_state(group, &self.cgroup_root, deadline, |(_, frozen)| frozen)?;
            }
        }
        Ok(())
    }

    /// Joins the original tasks, then clears the freezer before container removal.
    #[cfg(test)]
    pub(crate) fn kill_join(&self, deadline: Instant) -> Result<(), &'static str> {
        for group in &self.groups {
            if let Some((populated, frozen)) = cgroup_state(group, &self.cgroup_root)? {
                if populated && !frozen {
                    return Err("Sandbox cgroup is no longer frozen");
                }
                if populated {
                    write_control(group, &self.cgroup_root, "cgroup.kill", b"1")?;
                    wait_state(group, &self.cgroup_root, deadline, |(populated, _)| {
                        !populated
                    })?;
                }
                if cgroup_state(group, &self.cgroup_root)?.is_some() {
                    write_control(group, &self.cgroup_root, "cgroup.freeze", b"0")?;
                    wait_state(group, &self.cgroup_root, deadline, |(populated, frozen)| {
                        !populated && !frozen
                    })?;
                }
            }
        }
        Ok(())
    }

    /// Removes exact stopped daemon records and checks that no original appeared again.
    pub(crate) async fn remove_and_prove(
        &self,
        deadline: Instant,
    ) -> Result<(), Cow<'static, str>> {
        let bound = crate::exec_ctx::ExecDeadline::from_std_deadline(deadline);
        self.remove_and_prove_bound(&bound).await
    }

    /// Removes exact stopped daemon records and proves absence under an attempt `ExecCtx`.
    #[allow(dead_code)]
    pub(crate) async fn remove_and_prove_with_ctx(
        &self,
        ctx: &crate::exec_ctx::ExecCtx,
    ) -> Result<(), Cow<'static, str>> {
        self.remove_and_prove_bound(ctx.as_deadline()).await
    }

    async fn remove_and_prove_bound(
        &self,
        deadline: &crate::exec_ctx::ExecDeadline,
    ) -> Result<(), Cow<'static, str>> {
        let live = deadline
            .run_cancellable(self.inventory())
            .await
            .map_err(|_| "Sandbox Docker census exceeded the original Stop allowance")??;
        if !live.is_subset(&self.ids) {
            return Err("New Sandbox containers appeared after ingress closed".into());
        }
        self.require_inactive_groups()?;
        for id in live {
            let mut status = self.remove_record(&id, deadline).await?;
            if status == http::StatusCode::CONFLICT {
                // The cgroup can be empty before Docker observes the process exit.
                // Recheck exact identity and state; never force removal or mutate a live group.
                match self.observe_exit_after_conflict(&id, deadline).await {
                    Ok(false) => continue,
                    Ok(true) => {
                        self.require_inactive_groups()?;
                        status = self.remove_record(&id, deadline).await?;
                    }
                    Err(reason) => {
                        return Err(format!(
                            "Sandbox Docker removal unproved: HTTP {status}: {reason}; retry the original Sandbox Stop"
                        )
                        .into());
                    }
                }
            }
            if status != http::StatusCode::NO_CONTENT && status != http::StatusCode::NOT_FOUND {
                return Err(format!(
                    "Sandbox Docker removal unproved: HTTP {status}; retry the original Sandbox Stop"
                )
                .into());
            }
        }
        deadline
            .run_cancellable(self.prove_absent())
            .await
            .map_err(|_| "Sandbox Docker absence proof exceeded the original Stop allowance")?
            .map_err(Cow::from)
    }

    /// Preserves the private daemon status or transport error, without its response body.
    async fn remove_record(
        &self,
        id: &str,
        deadline: &crate::exec_ctx::ExecDeadline,
    ) -> Result<http::StatusCode, Cow<'static, str>> {
        const DELETION_EXPIRED: &str = "Sandbox Docker removal unproved: DELETE exceeded the original Stop allowance; retry the original Sandbox Stop";
        if deadline.check().is_err() {
            return Err(DELETION_EXPIRED.into());
        }
        deadline
            .run_cancellable(
                self.client
                    .delete(format!("http://localhost/containers/{id}?force=false"))
                    .send(),
            )
            .await
            .map_err(|_| DELETION_EXPIRED)?
            .map(|response| response.status())
            .map_err(|error| {
                format!(
                    "Sandbox Docker removal unproved: DELETE transport: {}; retry the original Sandbox Stop",
                    error.without_url()
                )
                .into()
            })
    }

    /// Observes the original after a conflict, within the original Stop allowance.
    /// Returns false when the exact record is already absent.
    async fn observe_exit_after_conflict(
        &self,
        id: &str,
        deadline: &crate::exec_ctx::ExecDeadline,
    ) -> Result<bool, &'static str> {
        deadline
            .run_cancellable(async {
                loop {
                    match self.inspect(id).await? {
                        None => return Ok(false),
                        Some(state) if state.inactive() => return Ok(true),
                        Some(_) => {
                            if deadline.sleep_bounded(Duration::from_millis(100)).await.is_err() {
                                return Err("exact Docker exit not observed by the original Stop allowance");
                            }
                        }
                    }
                }
            })
            .await
            .map_err(|_| "exact Docker exit not observed by the original Stop allowance")?
    }

    /// Rechecks independently observable facts without mutating a stopped or foreign resident.
    pub(crate) async fn prove_absent(&self) -> Result<(), &'static str> {
        if !self.inventory().await?.is_empty() {
            return Err("Sandbox containers remain");
        }
        self.require_inactive_groups()
    }

    fn require_inactive_groups(&self) -> Result<(), &'static str> {
        for group in self.groups.union(&self.residual_groups()?) {
            if cgroup_state(group, &self.cgroup_root)?
                .is_some_and(|(populated, frozen)| populated || frozen)
            {
                return Err("Sandbox cgroup remains populated or frozen");
            }
        }
        Ok(())
    }
}

async fn decode_census<T: serde::de::DeserializeOwned>(
    mut response: reqwest::Response,
) -> Result<T, &'static str> {
    let mut data = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Sandbox Docker census incomplete")?
    {
        if data.len() + chunk.len() > 4 * 1024 * 1024 {
            return Err("Sandbox Docker census exceeded its bound");
        }
        data.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&data).map_err(|_| "Sandbox Docker census invalid")
}

/// Pins procfs to this process while checking the kernel's actual cgroup membership.
fn observe_pid_group(root: &Path, pid: u32, id: &str) -> Option<(fs::File, Vec<u8>, PathBuf)> {
    let process = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(format!("/proc/{pid}"))
        .ok()?;
    let membership = crate::epoch_coordinator::read_process_cgroup(&process)?;
    let (leaf, group) = member_group(root, &membership, id)?;
    let mut tasks = String::new();
    fs::File::open(leaf.join("cgroup.procs"))
        .ok()?
        .take(1_048_577)
        .read_to_string(&mut tasks)
        .ok()?;
    if tasks.len() > 1_048_576 || !tasks.lines().any(|task| task.parse::<u32>() == Ok(pid)) {
        return None;
    }
    cgroup_state(&group, root).ok().flatten()?;
    Some((process, membership, group))
}

/// Resolves a kernel-reported leaf and its exact Container ancestor within the private Epoch.
fn member_group(root: &Path, membership: &[u8], id: &str) -> Option<(PathBuf, PathBuf)> {
    let mut rows = std::str::from_utf8(membership).ok()?.lines();
    let relative = Path::new(rows.next()?.strip_prefix("0::/")?);
    if rows.next().is_some()
        || !relative
            .components()
            .all(|part| matches!(part, std::path::Component::Normal(_)))
    {
        return None;
    }
    let leaf = Path::new("/sys/fs/cgroup").join(relative);
    let within_epoch = leaf.strip_prefix(root).ok()?;
    let mut current = root.to_path_buf();
    let mut original = None;
    for part in within_epoch {
        current.push(part);
        if group_container_id(part) == Some(id) {
            if original.is_some() {
                return None;
            }
            original = Some(current.clone());
        }
    }
    Some((leaf, original?))
}

fn group_container_id(name: &std::ffi::OsStr) -> Option<&str> {
    let name = name.to_str()?;
    let id = name
        .strip_prefix("docker-")
        .and_then(|body| body.strip_suffix(".scope"))
        .unwrap_or(name);
    container_id(id).then_some(id)
}

fn cgroup_state(group: &Path, root: &Path) -> Result<Option<(bool, bool)>, &'static str> {
    let events = match fs::read_to_string(group.join("cgroup.events")) {
        Ok(events) => events,
        Err(error)
            if error.kind() == io::ErrorKind::NotFound
                && group != root
                && group.starts_with(root)
                && root.is_dir()
                && matches!(fs::symlink_metadata(group), Err(error) if error.kind() == io::ErrorKind::NotFound) =>
        {
            return Ok(None);
        }
        Err(_) => return Err("Sandbox cgroup event evidence unavailable"),
    };
    let field = |name| {
        let mut matches = events.lines().filter_map(|line| {
            let (key, value) = line.split_once(' ')?;
            (key == name).then_some(value)
        });
        let state = match matches.next() {
            Some("0") => false,
            Some("1") => true,
            _ => return Err("Sandbox cgroup event evidence invalid"),
        };
        if matches.next().is_some() {
            return Err("Sandbox cgroup event evidence conflicts");
        }
        Ok(state)
    };
    Ok(Some((field("populated")?, field("frozen")?)))
}

fn write_control(group: &Path, root: &Path, name: &str, value: &[u8]) -> Result<(), &'static str> {
    fs::write(group.join(name), value).or_else(|_| {
        if cgroup_state(group, root)?.is_none() {
            Ok(())
        } else {
            Err("Sandbox cgroup control unproved")
        }
    })
}

// L4-DELETE: superseded by `wait_state_with_ctx`
fn wait_state_cancellable(
    group: &Path,
    root: &Path,
    ctx: &crate::epoch_coordinator::ExecutionContext,
    predicate: impl Fn((bool, bool)) -> bool,
) -> Result<(), &'static str> {
    loop {
        if cgroup_state(group, root)?.is_none_or(&predicate) {
            return Ok(());
        }
        ctx.check_gate()
            .map_err(|_| "Sandbox cgroup transition aborted before completion")?;
        let wait = Duration::from_millis(20).min(ctx.remaining());
        if wait.is_zero() {
            return Err("Sandbox cgroup transition unproved at deadline");
        }
        std::thread::sleep(wait);
    }
}

#[allow(dead_code)]
fn wait_state_with_ctx(
    group: &Path,
    root: &Path,
    ctx: &crate::exec_ctx::ExecCtx,
    predicate: impl Fn((bool, bool)) -> bool,
) -> Result<(), &'static str> {
    loop {
        if cgroup_state(group, root)?.is_none_or(&predicate) {
            return Ok(());
        }
        ctx.check()
            .map_err(|_| "Sandbox cgroup transition aborted before completion")?;
        let wait = Duration::from_millis(20).min(ctx.remaining());
        if wait.is_zero() {
            return Err("Sandbox cgroup transition unproved at deadline");
        }
        std::thread::sleep(wait);
    }
}

#[cfg(test)]
fn wait_state(
    group: &Path,
    root: &Path,
    deadline: Instant,
    predicate: impl Fn((bool, bool)) -> bool,
) -> Result<(), &'static str> {
    loop {
        if cgroup_state(group, root)?.is_none_or(&predicate) {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err("Sandbox cgroup transition unproved at deadline");
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    const CONTAINER: &str = "86fae80086fae80086fae80086fae80086fae80086fae80086fae80086fae800";

    #[test]
    fn member_group_uses_the_observed_nested_path_within_the_epoch() {
        let root = Path::new("/sys/fs/cgroup/openkit/epoch");
        let membership = format!("0::/openkit/epoch/nested/docker-{CONTAINER}.scope/workload\n");
        let (leaf, group) = member_group(root, membership.as_bytes(), CONTAINER).unwrap();
        assert_eq!(group, root.join(format!("nested/docker-{CONTAINER}.scope")));
        assert_eq!(leaf, group.join("workload"));
        assert!(
            member_group(
                root,
                format!("0::/foreign/{CONTAINER}\n").as_bytes(),
                CONTAINER
            )
            .is_none()
        );
        assert!(
            member_group(
                root,
                format!("0::/openkit/epoch/../{CONTAINER}\n").as_bytes(),
                CONTAINER
            )
            .is_none()
        );
    }

    #[tokio::test]
    async fn removal_conflict_rechecks_exact_exit_before_retry() {
        let root =
            std::env::temp_dir().join(format!("openkit-stop-removal-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let socket = root.join("docker.sock");
        let listener = tokio::net::UnixListener::bind(&socket).unwrap();
        let labels = serde_json::json!({
            "openshell.ai/managed-by": "openshell",
            "openshell.ai/sandbox-name": "original",
            "openshell.ai/sandbox-id": "native",
            "openshell.ai/isolation-role": "supervisor"
        });
        let census = serde_json::json!([{"Id": CONTAINER, "Labels": labels}]);
        let inspection = |status, pid| {
            serde_json::json!({
                "Id": CONTAINER, "State": {"Pid": pid, "Status": status}, "Config": {"Labels": labels}
            })
        };
        let remove = format!("DELETE /containers/{CONTAINER}?force=false");
        let inspect = format!("GET /containers/{CONTAINER}/json");
        let script = [
            (
                "GET /containers/json?all=1".into(),
                "200 OK",
                census.to_string(),
            ),
            (remove.clone(), "409 Conflict", String::new()),
            (
                inspect.clone(),
                "200 OK",
                inspection("running", 123).to_string(),
            ),
            (inspect, "200 OK", inspection("exited", 0).to_string()),
            (remove, "204 No Content", String::new()),
            ("GET /containers/json?all=1".into(), "200 OK", "[]".into()),
        ];
        let peer = tokio::spawn(async move {
            for (request_line, status, body) in script {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                while !request.ends_with(b"\r\n\r\n") && request.len() < 4096 {
                    request.push(stream.read_u8().await.unwrap());
                }
                assert!(request.starts_with(format!("{request_line} HTTP/1.1\r\n").as_bytes()));
                stream.write_all(format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                ).as_bytes()).await.unwrap();
            }
        });
        let stopped = StopContainers {
            client: reqwest::Client::builder()
                .no_proxy()
                .unix_socket(socket.clone())
                .build()
                .unwrap(),
            ids: BTreeSet::from([CONTAINER.into()]),
            groups: BTreeSet::new(),
            name: "original".into(),
            native_id: Some("native".into()),
            cgroup_root: root.clone(),
        };
        let result = tokio::time::timeout(Duration::from_secs(3), async {
            stopped
                .remove_and_prove(Instant::now() + Duration::from_secs(2))
                .await?;
            peer.await.unwrap();
            Ok::<(), Cow<'static, str>>(())
        })
        .await;
        fs::remove_file(socket).unwrap();
        fs::remove_dir(root).unwrap();
        result
            .expect("bounded removal")
            .expect("exact exit permits the non-forced retry");
    }

    #[tokio::test]
    async fn h2_does_not_hide_a_container_without_a_sandbox_owner() {
        let root = std::env::temp_dir().join(format!("openkit-h2-census-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let path = root.join("docker.sock");
        let listener = tokio::net::UnixListener::bind(&path).unwrap();
        let peer = tokio::spawn(async move {
            let listing = serde_json::json!([{"Id": CONTAINER, "Labels": {}}]);
            let inspect = serde_json::json!({
                "Id": CONTAINER, "Config": {"Labels": {}}, "Mounts": [],
                "State": {"Pid": 0, "Status": "exited"}
            });
            let inspect_path = format!("/containers/{CONTAINER}/json");
            for (route, body) in [("/containers/json?all=1", listing), (&inspect_path, inspect)] {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                while !request.ends_with(b"\r\n\r\n") && request.len() < 4096 {
                    request.push(stream.read_u8().await.unwrap());
                }
                assert!(request.starts_with(format!("GET {route} HTTP/1.1\r\n").as_bytes()));
                let bytes = body.to_string();
                let headers = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    bytes.len()
                );
                stream.write_all(headers.as_bytes()).await.unwrap();
                stream.write_all(bytes.as_bytes()).await.unwrap();
            }
        });
        let observed = observe_readiness_containers(&path).await;
        peer.await.unwrap();
        fs::remove_file(path).unwrap();
        fs::remove_dir(root).unwrap();
        assert_eq!(observed.err(), Some("Sandbox Docker census cannot attribute a container"));
    }

    #[tokio::test]
    async fn exact_inspect_can_settle_a_stale_running_census_row() {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let root = std::env::temp_dir().join(format!(
            "openkit-stop-census-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&root).unwrap();
        let socket = root.join("docker.sock");
        let listener = tokio::net::UnixListener::bind(&socket).unwrap();
        let labels = serde_json::json!({
            "openshell.ai/managed-by": "openshell",
            "openshell.ai/sandbox-name": "original",
            "openshell.ai/sandbox-id": "native",
            "openshell.ai/isolation-role": "supervisor"
        });
        let census = serde_json::json!([{"Id": CONTAINER, "State": "running", "Labels": labels}]);
        let inspect = serde_json::json!({
            "Id": CONTAINER, "State": {"Pid": 0, "Status": "exited"}, "Config": {"Labels": labels}
        });
        let peer = tokio::spawn(async move {
            for (route, body) in [
                ("/containers/json?all=1".to_owned(), census),
                (format!("/containers/{CONTAINER}/json"), inspect),
            ] {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                while !request.ends_with(b"\r\n\r\n") && request.len() < 4096 {
                    request.push(socket.read_u8().await.unwrap());
                }
                assert!(request.starts_with(format!("GET {route} HTTP/1.1\r\n").as_bytes()));
                let body = body.to_string();
                socket.write_all(format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                ).as_bytes()).await.unwrap();
            }
        });
        let stopped = StopContainers::observe(
            &socket,
            "original",
            Some("native"),
            BTreeSet::from([CONTAINER.to_owned()]),
            Some(&root),
        )
        .await;
        peer.abort();
        let _ = peer.await;
        fs::remove_file(socket).unwrap();
        fs::remove_dir(root).unwrap();

        let stopped = stopped.expect("exact exited inspect settles stale Docker census");
        assert!(stopped.groups.is_empty());
    }
}
