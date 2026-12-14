//! Test-only fixtures for `workers` boundary tests.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use std::time::Instant;

use crate::durable_store::{
    WorkspaceCollectDelivery, store_directory, validate_collect_value,
};

pub(crate) fn execute_collect(
    coordinator: &crate::epoch_runtime::EpochCoordinator,
    request_id: &str,
    input: &serde_json::Value,
) -> WorkspaceCollectDelivery {
    let started = Instant::now();
    let mut command = match validate_collect_value(input) {
        Ok(command) if command.request_id == request_id => command,
        _ => return super::workspace_collect::effect_failed(request_id),
    };
    let Ok(name) = crate::contract::sandbox_name(&command.sandbox_id) else {
        return super::workspace_collect::effect_failed(request_id);
    };
    command.sandbox_id = name;
    let resolved = match coordinator.resolve_collection(&command) {
        Ok(resolved) => resolved,
        Err(_) => return super::workspace_collect::effect_failed(request_id),
    };
    command.native_provider_values = match coordinator.provider_capture_check_values(&command) {
        Ok(values) => values,
        Err(_) => return super::workspace_collect::effect_failed(request_id),
    };
    let git_bin = match super::workspace_collect::pinned_git() {
        Ok(path) => path,
        Err(()) => return super::workspace_collect::effect_failed(request_id),
    };
    let store = store_directory(
        coordinator.collection_scan_root(),
        &command.storage_ref,
        &resolved.volume_ref,
        &command.work_slot,
    );
    let mut collector =
        match super::workspace_collect::WorkspaceCollector::open_with_fd_started_ctx(
            &git_bin,
            &store,
            resolved.worktree,
            started,
            None,
        ) {
        Ok(collector) => collector,
        Err(()) => return super::workspace_collect::effect_failed(request_id),
    };
    collector.started = started;
    collector.collect(&command)
}

#[cfg(target_os = "linux")]
pub(crate) async fn session_registry(
    delay: std::time::Duration,
    entered: tokio::sync::oneshot::Sender<()>,
) -> (String, impl Drop, impl Drop) {
    super::image_acquisition::RegistryAcquisition::session_registry(delay, entered).await
}
