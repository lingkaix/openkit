//! Outside observations for exact same-Epoch Sandbox stop.

// Owner of cgroup freeze/kill writes and stop verification clocks.
#![allow(clippy::disallowed_methods)]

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

use super::docker_ingress::container_id;
use super::credential_carrier::in_mount_namespace;
use super::source_projection::{CGROUP_ROOT, ContainerState, daemon_client, daemon_inventory, inspect_container};

/// Single process-wide `StopVerifierMintKey` owned exclusively by `epoch_runtime::stop_verifier`
/// (U3 / U10 R5: `stop_verifier` is named ONLY by `epoch_runtime/mod.rs`).
fn stop_verifier_key() -> &'static crate::exec_core::StopVerifierMintKey {
    static KEY: std::sync::OnceLock<crate::exec_core::StopVerifierMintKey> =
        std::sync::OnceLock::new();
    KEY.get_or_init(crate::exec_core::init_stop_verifier_key)
}

/// Fixed production systemd cgroup parent selected by the private daemon.
pub struct StopContainers {
    client: reqwest::Client,
    ids: BTreeSet<String>,
    groups: BTreeSet<PathBuf>,
    name: String,
    native_id: Option<String>,
    cgroup_root: PathBuf,
}

impl StopContainers {
    /// Mints a verified `ExactStopProof` after exact physical absence and writer detachment (U3 / U10 R5).
    ///
    /// Decides once inside the `stop_verifier` inner ring: refuses cross-Epoch requests,
    /// non-detached/attached writers, missing or mismatched `attachmentGeneration`,
    /// mismatched `storageRef`/`scopeDigest`/`layoutDigest`, and unexpected observation keys.
    pub fn mint_exact_stop_proof(
        spec: &crate::contract::HostSandboxObjectSpec,
        observing_physical_epoch: &str,
        writer_observation: serde_json::Value,
        resource_summary: Option<serde_json::Value>,
    ) -> Result<crate::exec_core::ExactStopProof, &'static str> {
        if spec.origin_physical_epoch != observing_physical_epoch {
            return Err("cross_epoch_exact_stop_refused");
        }
        let Some(obs) = writer_observation.as_object() else {
            return Err("exact_stop_writer_observation_invalid");
        };
        const ALLOWED_WRITER_KEYS: [&str; 5] = [
            "state",
            "storageRef",
            "scopeDigest",
            "attachmentGeneration",
            "layoutDigest",
        ];
        if obs
            .keys()
            .any(|key| !ALLOWED_WRITER_KEYS.contains(&key.as_str()))
        {
            return Err("exact_stop_writer_observation_unexpected_key");
        }
        if obs.get("state").and_then(serde_json::Value::as_str) != Some("detached") {
            return Err("exact_stop_writer_not_detached");
        }
        if obs.get("storageRef").and_then(serde_json::Value::as_str)
            != Some(spec.storage.storage_ref.as_str())
        {
            return Err("exact_stop_storage_ref_mismatch");
        }
        if obs.get("scopeDigest").and_then(serde_json::Value::as_str)
            != Some(spec.storage.scope_digest.as_str())
        {
            return Err("exact_stop_scope_digest_mismatch");
        }
        if obs.get("attachmentGeneration").and_then(serde_json::Value::as_u64)
            != Some(spec.storage.attachment_generation)
        {
            return Err("exact_stop_attachment_generation_missing_or_mismatch");
        }
        if let Some(layout) = obs.get("layoutDigest")
            && layout.as_str() != Some(spec.storage.layout_digest.as_str())
        {
            return Err("exact_stop_layout_digest_mismatch");
        }
        let proof = crate::contract::HostObjectAbsenceProof::ExactStop {
            incarnation_id: spec.incarnation_id.clone(),
            sandbox_id: spec.sandbox_id.clone(),
            origin_physical_epoch: spec.origin_physical_epoch.clone(),
            observing_physical_epoch: observing_physical_epoch.to_owned(),
            writer_observation,
            resource_summary,
        };
        crate::exec_core::ExactStopProof::mint(stop_verifier_key(), proof)
    }

    /// Unions the private daemon census with IDs observed at the ingress before it closed.
    pub async fn observe(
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
                    && super::fault::read_process_cgroup(&process).as_ref()
                        == Some(&membership)
                {
                    return Ok(Some(group));
                }
            }
            if attempt < 2 {
                crate::exec_core::sleep_async_step(Duration::from_millis(20)).await;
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

    /// Freezes every extant original group and observes frozen state before source withdrawal,
    /// checking `ExecCtx` before each cgroup control write and during wait (D5, A3).
    pub fn freeze_with_ctx(&self, ctx: &crate::exec_core::ExecCtx) -> Result<(), &'static str> {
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
    pub fn kill_join_with_ctx(
        &self,
        ctx: &crate::exec_core::ExecCtx,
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
    #[cfg(test)]
    pub(crate) async fn remove_and_prove(
        &self,
        deadline: Instant,
    ) -> Result<(), Cow<'static, str>> {
        let bound = crate::exec_core::ExecDeadline::from_std_deadline(deadline);
        self.remove_and_prove_bound(&bound).await
    }

    /// Removes exact stopped daemon records and proves absence under an attempt `ExecCtx`.
    #[allow(dead_code)]
    pub async fn remove_and_prove_with_ctx(
        &self,
        ctx: &crate::exec_core::ExecCtx,
    ) -> Result<(), Cow<'static, str>> {
        self.remove_and_prove_bound(ctx.as_deadline()).await
    }

    async fn remove_and_prove_bound(
        &self,
        deadline: &crate::exec_core::ExecDeadline,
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
        deadline: &crate::exec_core::ExecDeadline,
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
        deadline: &crate::exec_core::ExecDeadline,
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
    pub async fn prove_absent(&self) -> Result<(), &'static str> {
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

fn observe_pid_group(root: &Path, pid: u32, id: &str) -> Option<(fs::File, Vec<u8>, PathBuf)> {
    let process = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(format!("/proc/{pid}"))
        .ok()?;
    let membership = super::fault::read_process_cgroup(&process)?;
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

fn wait_state_with_ctx(
    group: &Path,
    root: &Path,
    ctx: &crate::exec_core::ExecCtx,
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
        crate::exec_core::sleep_blocking_step(wait);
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
        let observed = super::super::source_projection::observe_readiness_containers(&path).await;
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
