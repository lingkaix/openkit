//! Source-projection mount owner and Docker readiness container census (Rank 4 `epoch_runtime`).

// Owner of source projection filesystem writes, locks, and clocks.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use super::credential_carrier::in_mount_namespace;
use super::docker_ingress::container_id;
use super::mount_ops::mount_rows;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io;
use std::os::fd::OwnedFd;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::Mutex;
use std::time::Duration;
use std::time::Instant;

use serde::Deserialize;
use sha2::{Digest, Sha256};

use super::credential_carrier::StorageMount;
use super::mount_ops::{
    mount, mount_present, remount, require_no_mounts, require_read_only, unmount,
};

pub(super) const CGROUP_ROOT: &str = "/sys/fs/cgroup/openkit.slice/openkit-nanohost.slice";

/// Scope of the source projection inside the Epoch's already-pinned daemon mount namespace.
/// `parent_gate` serializes only local kernel remount/mkdir/unmount syscalls on `root` so
/// concurrent disjoint Sandboxes never race the read-only mount parent invariant (C6).
#[derive(Clone)]
pub struct SourceProjection {
    namespace: Arc<OwnedFd>,
    root: PathBuf,
    parent_gate: Arc<Mutex<()>>,
}

impl SourceProjection {
    /// Establishes the source parent as a distinct read-only mount before Gateway ingress opens.
    pub fn start(namespace: Arc<OwnedFd>, root: PathBuf) -> Result<Self, &'static str> {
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
    pub fn prepare(&self, name: &str, mounts: &[StorageMount]) -> Result<PathBuf, &'static str> {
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
    pub fn withdraw(&self, name: &str) -> Result<(), &'static str> {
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
    pub fn require_absent(&self, name: &str) -> Result<(), &'static str> {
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
    pub fn require_carrier_absent(&self, run_root: &Path, name: &str) -> Result<(), &'static str> {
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
    pub(super) fn readiness_mounts(&self) -> Result<(PathBuf, BTreeSet<PathBuf>), &'static str> {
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
    pub fn require_closed_gate(&self) -> Result<(), &'static str> {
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
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
pub(super) struct Container {
    pub(super) id: String,
    pub(super) labels: Option<BTreeMap<String, String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
pub(super) struct ContainerInspect {
    pub(super) id: String,
    pub(super) state: ContainerState,
    pub(super) config: ContainerConfig,
    mounts: Option<serde_json::Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
pub(super) struct ContainerConfig {
    pub(super) labels: Option<BTreeMap<String, String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
pub(super) struct ContainerState {
    pub(super) pid: u32,
    status: String,
}

impl ContainerState {
    pub(super) fn inactive(&self) -> bool {
        self.pid == 0 && matches!(self.status.as_str(), "created" | "exited" | "dead")
    }

    pub(super) fn running_pid(&self) -> Option<u32> {
        (self.pid > 0 && matches!(self.status.as_str(), "running" | "paused" | "restarting"))
            .then_some(self.pid)
    }
}

/// Physical identity and mounts from a single private-daemon readback.
pub struct ReadinessContainer {
    pub name: String,
    pub native_id: String,
    pub workload: bool,
    pub ready: bool,
    pub mounts: serde_json::Value,
}

pub(super) fn daemon_client(socket: &Path) -> Result<reqwest::Client, &'static str> {
    reqwest::Client::builder()
        .no_proxy()
        .unix_socket(socket.to_path_buf())
        .build()
        .map_err(|_| "Sandbox Docker census unavailable")
}

pub(super) async fn daemon_inventory(
    client: &reqwest::Client,
) -> Result<Vec<Container>, &'static str> {
    let response = client
        .get("http://localhost/containers/json?all=1")
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|_| "Sandbox Docker census unavailable")?;
    let all: Vec<Container> = decode_census(response).await?;
    let mut seen = BTreeSet::new();
    if all
        .iter()
        .any(|item| !container_id(&item.id) || !seen.insert(item.id.clone()))
    {
        return Err("Sandbox Docker census contains invalid IDs");
    }
    Ok(all)
}

pub(super) async fn inspect_container(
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
pub async fn observe_readiness_containers(
    socket: &Path,
) -> Result<Vec<ReadinessContainer>, &'static str> {
    crate::exec_core::ExecDeadline::from_std_deadline(Instant::now() + Duration::from_secs(20))
        .run_cancellable(async {
            let client = daemon_client(socket)?;
            let listed = daemon_inventory(&client).await?;
            let mut census = Vec::with_capacity(listed.len());
            for item in listed {
                let observed = inspect_container(&client, &item.id)
                    .await?
                    .ok_or("Sandbox Docker census changed during observation")?;
                let labels = observed
                    .config
                    .labels
                    .as_ref()
                    .filter(|labels| Some(*labels) == item.labels.as_ref())
                    .ok_or("Sandbox Docker census cannot attribute a container")?;
                let text = |key: &str| labels.get(key).map(String::as_str);
                let role = text("openshell.ai/isolation-role");
                if text("openshell.ai/managed-by") != Some("openshell")
                    || text("openshell.ai/sandbox-namespace")
                        != Some(crate::contract::Contract::GATEWAY_WORKSPACE)
                    || !matches!(
                        role,
                        Some("identity" | "staging" | "sandbox" | "supervisor")
                    )
                {
                    return Err("Sandbox Docker census cannot attribute a container");
                }
                let mounts = observed
                    .mounts
                    .filter(serde_json::Value::is_array)
                    .ok_or("Sandbox Docker mount inventory unavailable")?;
                census.push(ReadinessContainer {
                    name: text("openshell.ai/sandbox-name")
                        .ok_or("Sandbox Docker name unavailable")?
                        .to_owned(),
                    native_id: text("openshell.ai/sandbox-id")
                        .ok_or("Sandbox Docker original unavailable")?
                        .to_owned(),
                    workload: role == Some("sandbox"),
                    ready: observed.state.status == "running" && observed.state.pid > 0,
                    mounts,
                });
            }
            Ok(census)
        })
        .await
        .map_err(|_| "Sandbox Docker readiness census timed out")?
}

/// One complete Docker census and the original cgroups proved for its stop operation.
pub(super) async fn decode_census<T: serde::de::DeserializeOwned>(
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
