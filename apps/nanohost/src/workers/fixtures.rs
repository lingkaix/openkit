//! Test-only fixtures for `workers` boundary tests.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use std::time::Instant;

use crate::durable_store::{WorkspaceCollectDelivery, store_directory, validate_collect_value};

pub(crate) fn execute_collect(
    coordinator: &crate::epoch_runtime::EpochCoordinator,
    request_id: &str,
    input: &serde_json::Value,
) -> WorkspaceCollectDelivery {
    let started = Instant::now();
    let mut command = match validate_collect_value(input) {
        Ok(command) if command.request_id == request_id => command,
        _ => return super::workspace_collect::effect_failed(request_id, "fixture refusal"),
    };
    let Ok(name) = crate::contract::sandbox_name(&command.sandbox_id) else {
        return super::workspace_collect::effect_failed(request_id, "fixture refusal");
    };
    command.sandbox_id = name;
    let resolved = match coordinator.resolve_collection(&command) {
        Ok(resolved) => resolved,
        Err(_) => return super::workspace_collect::effect_failed(request_id, "fixture refusal"),
    };
    command.native_provider_values = match coordinator.provider_capture_check_values(&command) {
        Ok(values) => values,
        Err(_) => return super::workspace_collect::effect_failed(request_id, "fixture refusal"),
    };
    let git_bin = match super::workspace_collect::pinned_git() {
        Ok(path) => path,
        Err(()) => return super::workspace_collect::effect_failed(request_id, "fixture refusal"),
    };
    let store = store_directory(
        coordinator.collection_scan_root(),
        &command.storage_ref,
        &resolved.volume_ref,
        &command.work_slot,
    );
    let mut collector = match super::workspace_collect::WorkspaceCollector::open_with_fd_started_ctx(
        &git_bin,
        &store,
        resolved.worktree,
        started,
        None,
    ) {
        Ok(collector) => collector,
        Err(()) => return super::workspace_collect::effect_failed(request_id, "fixture refusal"),
    };
    collector.started = started;
    collector.collect(&command)
}

#[cfg(target_os = "linux")]
pub(crate) async fn session_registry(
    delay: std::time::Duration,
    entered: tokio::sync::oneshot::Sender<()>,
    release: tokio::sync::oneshot::Receiver<()>,
) -> (String, impl Drop, impl Drop) {
    super::image_acquisition::RegistryAcquisition::session_registry(delay, entered, release).await
}

/// Test-only helper for external boundary tests constructing `SandboxWorkerDeps` from a fixture
/// `EpochCoordinator` (H10: production code extracts narrow ports in root `main.rs`).
pub(crate) fn build_sandbox_worker_deps(
    coordinator: &crate::epoch_runtime::EpochCoordinator,
    receipts: crate::exec_core::SharedReceiptStore,
    owner: super::sandbox_worker::OwnerControlBridge,
    vault: crate::epoch_runtime::StandingResourceVault,
) -> super::sandbox_worker::SandboxWorkerDeps {
    vault.attach_epoch_fence(coordinator);
    super::sandbox_worker::SandboxWorkerDeps {
        physical_epoch: coordinator.physical_epoch().to_owned(),
        client: coordinator.openshell_client_handle(),
        persistent_volumes: coordinator.persistent_volumes_handle(),
        docker_socket: coordinator.docker_socket_path().to_path_buf(),
        run_root: coordinator.run_root().to_path_buf(),
        mount_namespace: coordinator.mount_namespace(),
        docker_ingress: coordinator.docker_ingress_handle(),
        source_projection: coordinator.source_projection(),
        route_projection: coordinator.outer_route_projection(),
        receipts,
        owner,
        vault,
        startup_context: coordinator.startup_context().clone(),
        fixture_stop_cgroup_root: coordinator.fixture_stop_cgroup_root(),
        fixture_storage_layout: coordinator.fixture_storage_layout(),
        fixture_storage_failure: coordinator.fixture_storage_failure(),
        has_s0_docker: coordinator.has_s0_docker(),
    }
}
