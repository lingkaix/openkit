//! Test-only fixtures for `epoch_runtime::epoch_coordinator`.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Child;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;

use openshell_sdk::SandboxSpec;
use openshell_sdk::raw::proto::SandboxPolicy;
use tokio::runtime::Handle;

use crate::contract::StorageAttachmentRequest;
use crate::durable_store::{ImageStore, PersistentVolumeStore};

use super::{
    DockerImageBackend, EpochCoordinator, EpochFault, EpochIncarnationBindings, EpochMemberMonitor,
    FenceCompletionLatch, LifecycleEffectError, LifecycleEffectKind, LifecycleEffectOutput,
    LifecycleEffectRequest, MemberFailureSignal, NanoHostOpenShellClient, OpenSandboxBridge,
    OuterRouteProjection, ReservedCreate, StopIncarnationError, StorageMount,
    WorkerBootstrapMonitor, WorkerBootstrapRequest, observe_fresh_writer_renewal,
    openshell_create_gateway_fixture_for,
};

impl EpochCoordinator {
    pub const COLLECTION_FIXTURE_ID: &str = "sbxi_00000000-0000-7000-8000-000000000001";
    pub const COLLECTION_FIXTURE_NAME: &str = "nh-asjzlhxwhcrey2dr";

    pub(crate) fn fixture_incarnation_names(&self) -> BTreeMap<String, String> {
        self.incarnation_bindings()
            .map(|bindings| {
                bindings
                    .admitted_slots
                    .values()
                    .filter_map(|entry| {
                        crate::contract::sandbox_name(&entry.id)
                            .ok()
                            .map(|name| (name, entry.id.clone()))
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    pub(crate) fn fixture_stop_cgroup_root(&self) -> Option<PathBuf> {
        self.fixture_stop_cgroup_root.clone()
    }

    pub(crate) fn fixture_storage_layout(
        &self,
    ) -> Option<crate::durable_store::ImageStorageLayout> {
        self.fixture_storage_layout.clone()
    }

    pub(crate) fn fixture_storage_failure(&self) -> Option<&'static str> {
        self.fixture_storage_failure
    }

    pub(crate) fn release_renewed_writers(&mut self) -> Result<(), &'static str> {
        self.release_renewed_writers_inner()
    }

    pub(crate) fn reserve_incarnation(
        &mut self,
        id: &str,
        request: &LifecycleEffectRequest,
        storage: &StorageAttachmentRequest,
    ) -> Result<(), crate::contract::AddressError> {
        self.reserve_incarnation_inner(id, request, storage)
    }

    pub(crate) fn create_reserved_incarnation(
        &mut self,
        request: &LifecycleEffectRequest,
        spec: SandboxSpec,
        policy: SandboxPolicy,
        mounts: &[StorageMount],
    ) -> Result<ReservedCreate, &'static str> {
        tokio::task::block_in_place(|| {
            self.create_reserved_incarnation_inner(request, spec, policy, mounts)
        })
    }

    pub(crate) fn stop_incarnation(
        &mut self,
        id: &str,
        origin: &str,
        name: &str,
    ) -> Result<LifecycleEffectOutput, StopIncarnationError> {
        tokio::task::block_in_place(|| self.stop_incarnation_inner(id, origin, name))
    }

    /// Builds admitted metadata and a ready identity projection without a deployed Sandbox.
    pub(crate) fn collection_fixture(root: &Path) -> (Self, PathBuf) {
        Self::collection_fixture_for(root, "sandbox-one")
    }

    /// Seeds the exact writer name used by the scripted provider.
    pub(crate) fn collection_fixture_for(root: &Path, sandbox: &str) -> (Self, PathBuf) {
        let persistent_volumes = crate::durable_store::tests::test_store(&root.join("volumes"));
        let (_, volume) = crate::durable_store::tests::stored_association(
            &persistent_volumes,
            "storage-one",
            sandbox,
            1,
        );
        let worktree = volume.join("worktrees/slotA");
        fs::create_dir_all(&worktree).unwrap();
        let (fence, _) = mpsc::sync_channel(1);
        let (_, member_failure) = mpsc::sync_channel(1);
        (
            Self {
                monitor: EpochMemberMonitor {
                    mount_namespace: None,
                    fence,
                    member_failure,
                    worker: None,
                    harness_tasks: Arc::new(Mutex::new(None)),
                    inspection: None,
                    member_failure_signal: MemberFailureSignal::new(),
                    fence_completed_signal: FenceCompletionLatch::new(),
                },
                inspection_server: None,
                runtime: Handle::current(),
                client: NanoHostOpenShellClient::new(
                    "http://127.0.0.1:1".into(),
                    root.join("missing-auth"),
                ),
                image_store: ImageStore::open(root.join("images"), root.join("epoch"), &[])
                    .unwrap(),
                image_backend: DockerImageBackend::new(root.join("missing-docker")),
                persistent_volumes,
                enable_state: super::EpochEnableState::Done,
                credential_carrier: None,
                static_provider_bindings: Vec::new(),
                physical_epoch: "hepoch_019af584-0000-7abc-8123-456789abcdef".into(),
                startup_context: opentelemetry::trace::SpanContext::empty_context(),
                run_root: root.join("epoch"),
                epoch_root: root.to_path_buf(),
                file_staging_root: root.join("file-transfer"),
                bridge: None,
                route_projection: OuterRouteProjection::new(),
                current_sandbox: None,
                live_sandboxes: BTreeMap::new(),
                host_sequence: 0,
                docker_ingress: None,
                source_projection: None,
                fixture_incarnation_bindings: EpochIncarnationBindings::default(),
                fixture_stop_cgroup_root: None,
                fixture_stop_daemon: None,
                worker_bootstrap_monitor: None,
                collection_scan_root: root.join("scans"),
                collection_test_sandbox: Some(sandbox.into()),
                fixture_settle_named_sandbox: false,
                fixture_storage_failure: None,
                fixture_storage_layout: None,
            },
            worktree,
        )
    }

    /// Seeds an original writer and lets collection reprove its native identity on every use.
    pub(crate) async fn admitted_collection_fixture(root: &Path) -> (Self, PathBuf) {
        use crate::contract::StorageTargetBinding;
        use crate::durable_store::tests::stored_layout;

        let id = Self::COLLECTION_FIXTURE_ID;
        let name = Self::COLLECTION_FIXTURE_NAME;
        assert_eq!(crate::contract::sandbox_name(id).as_deref(), Ok(name));
        let (mut coordinator, worktree) = Self::collection_fixture_for(root, name);
        let request_id = "ab".repeat(32);
        coordinator
            .reserve_incarnation(
                id,
                &LifecycleEffectRequest::new(
                    &request_id,
                    "collection-fixture",
                    name,
                    LifecycleEffectKind::CreateSandbox,
                ),
                &StorageAttachmentRequest {
                    storage_ref: "storage-one".into(),
                    scope_digest: format!("sha256:{}", "b".repeat(64)),
                    attachment_generation: 1,
                    layout_digest: stored_layout().layout_digest(),
                    targets: vec![StorageTargetBinding {
                        target: "/workspace".into(),
                        volume_ref: "storage-one-volume".into(),
                    }],
                },
            )
            .unwrap();
        let (client, _) = openshell_create_gateway_fixture_for(
            "ready-collection",
            name,
            Some((id, "hepoch_019af584-0000-7abc-8123-456789abcdef")),
        )
        .await;
        let sandbox = client.workspace("default").get_sandbox(name).await.unwrap();
        coordinator.fixture_gateway(client);
        coordinator
            .fixture_incarnation_bindings
            .admitted_slots
            .get_mut(id)
            .unwrap()
            .native_id = Some(sandbox.id.clone());
        // Legacy fixtures below mutate current_sandbox to exercise the observation guard.
        coordinator.collection_test_sandbox = None;
        coordinator.current_sandbox = Some(sandbox);
        (coordinator, worktree)
    }

    /// Keep the original writer when the empty daemon takes over the fixture ledger.
    #[cfg(target_os = "linux")]
    pub(crate) fn fixture_sibling_stop(
        &mut self,
        root: &Path,
    ) -> Arc<std::sync::atomic::AtomicUsize> {
        let reads = self.fixture_empty_stop_daemon(root);
        let ingress = self.docker_ingress.as_mut().unwrap();
        ingress.incarnation_bindings = std::mem::take(&mut self.fixture_incarnation_bindings);
        ingress.admit(Self::COLLECTION_FIXTURE_NAME).unwrap();
        reads
    }

    /// Connects the real stop and projection owners to the S0 lab's private daemon.
    pub(crate) fn fixture_s0_docker(
        &mut self,
        socket: &Path,
        gate: super::DockerIngress,
        cgroup_root: &Path,
        daemon_namespace: Option<(u32, PathBuf)>,
    ) -> PathBuf {
        let namespace_path = if let Some((pid, run_root)) = daemon_namespace {
            self.run_root = run_root;
            format!("/proc/{pid}/ns/mnt")
        } else {
            "/proc/self/ns/mnt".to_owned()
        };
        let mount_namespace = Arc::new(
            std::fs::File::open(namespace_path)
                .expect("S0 private mount namespace")
                .into(),
        );
        fs::create_dir_all(&self.run_root).expect("S0 private Epoch runtime root");
        let sources = self.run_root.join("sources");
        self.source_projection = Some(
            super::SourceProjection::start(mount_namespace, sources.clone())
                .expect("S0 stock read-only source parent"),
        );
        self.docker_ingress = Some(gate);
        self.image_backend = DockerImageBackend::new(socket.to_owned());
        self.persistent_volumes = PersistentVolumeStore::open_fixed(socket.to_owned())
            .expect("S0 private retained Volume root");
        self.fixture_stop_cgroup_root = Some(cgroup_root.to_owned());
        sources
    }

    pub(crate) fn has_s0_docker(&self) -> bool {
        self.fixture_stop_cgroup_root.is_some() && self.source_projection.is_some()
    }

    /// Substitutes the image backend command in an isolated fixture.
    pub(crate) fn fixture_image_probe(&mut self, program: PathBuf) {
        self.image_backend.program = program;
    }

    /// Substitutes only the Gateway endpoint; all create and cleanup owners remain real.
    pub(crate) fn fixture_gateway(&mut self, client: openshell_sdk::OpenShellClient) {
        self.client.fixture_client(client);
    }

    /// Serves an empty private daemon census for the unmounted receipt fixture.
    pub(crate) fn fixture_empty_stop_daemon(
        &mut self,
        root: &Path,
    ) -> Arc<std::sync::atomic::AtomicUsize> {
        let daemon_socket = root.join("d.sock");
        let cgroups = root.join("cgroups");
        fs::create_dir(&cgroups).unwrap();
        let daemon = tokio::net::UnixListener::bind(&daemon_socket).unwrap();
        let ingress = super::DockerIngress::start(&root.join("g.sock"), &daemon_socket)
            .expect("fixture private Docker ingress");
        ingress.finish_startup().unwrap();
        self.docker_ingress = Some(ingress);
        self.image_backend = DockerImageBackend::new(daemon_socket);
        self.fixture_stop_cgroup_root = Some(cgroups);
        let reads = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let observed = Arc::clone(&reads);
        self.fixture_stop_daemon = Some(crate::exec_core::spawn_epoch_standing_task(
            "fixture-stop-daemon",
            async move {
                while let Ok((socket, _)) = daemon.accept().await {
                    let service = hyper::service::service_fn(
                        |request: http::Request<hyper::body::Incoming>| {
                            let body: &[u8] = match (request.method(), request.uri().path()) {
                                (&http::Method::HEAD, "/_ping") => b"",
                                (&http::Method::GET, path)
                                    if path.ends_with("/containers/json") =>
                                {
                                    observed.fetch_add(1, Ordering::Relaxed);
                                    b"[]"
                                }
                                (method, path) => {
                                    panic!("unexpected fixture Docker request: {method} {path}")
                                }
                            };
                            async move {
                                Ok::<_, std::convert::Infallible>(
                                    http::Response::builder()
                                        .header("api-version", "1.44")
                                        .body(http_body_util::Full::new(bytes::Bytes::from_static(
                                            body,
                                        )))
                                        .unwrap(),
                                )
                            }
                        },
                    );
                    let _ = hyper::server::conn::http1::Builder::new()
                        .keep_alive(false)
                        .serve_connection(hyper_util::rt::TokioIo::new(socket), service)
                        .await;
                }
            },
        ));
        reads
    }

    /// Stops the fixture at the real provider's admitted Create reply, before readiness.
    pub(crate) async fn fixture_begin_pending_s0_create(
        &mut self,
        request: &LifecycleEffectRequest,
        spec: SandboxSpec,
        policy: SandboxPolicy,
        mounts: &[StorageMount],
    ) {
        use crate::contract::BoundAddress;
        let name = request.sandbox_id();
        let sources = self.source_projection.as_ref().expect("S0 source owner");
        let projection = sources.prepare(name, mounts).expect("S0 original sources");
        self.docker_ingress
            .as_ref()
            .expect("S0 Docker admission")
            .admit(name)
            .expect("S0 original Docker gate");
        let id = self
            .incarnation_id_for_name(name)
            .expect("S0 Create reservation")
            .to_owned();
        let native = {
            let original = self
                .incarnation_bindings()
                .and_then(|bindings| bindings.admitted_slots.get(&id))
                .expect("S0 Create reservation");
            let scope = self.incarnation_scope();
            let mut rows = [self.incarnation_row(original)];
            let bound = BoundAddress::from_rows(scope, &mut rows, &original.id).unwrap();
            self.client
                .fixture_dispatch_pending_create(
                    &bound,
                    request.request_id(),
                    spec,
                    policy,
                    mounts,
                    &projection,
                )
                .await
                .expect("stock Create is admitted before the Docker hold releases")
        };
        self.incarnation_bindings_mut()
            .and_then(|bindings| bindings.admitted_slots.get_mut(&id))
            .expect("S0 Create reservation")
            .native_id = Some(native);
    }

    /// Transfers only the unchanged physical Epoch owners to an empty simulated stop worker.
    pub(crate) fn fixture_move_s0_epoch_to(&mut self, replacement: &mut Self) {
        replacement.docker_ingress = self.docker_ingress.take();
        replacement.live_sandboxes = std::mem::take(&mut self.live_sandboxes);
        replacement.source_projection = self.source_projection.take();
        replacement.fixture_stop_cgroup_root = self.fixture_stop_cgroup_root.take();
        replacement.run_root = self.run_root.clone();
        replacement.physical_epoch = self.physical_epoch.clone();
        std::mem::swap(
            &mut replacement.persistent_volumes,
            &mut self.persistent_volumes,
        );
        std::mem::swap(&mut replacement.image_backend, &mut self.image_backend);
    }

    /// Counts calls at the real stock Gateway client boundary in S0.
    pub(crate) fn fixture_track_create_dispatch(
        &mut self,
    ) -> tokio::sync::mpsc::UnboundedReceiver<String> {
        self.client.fixture_track_create_dispatch()
    }

    /// Uses the production invalidation monitor with only fixture-owned report and marker paths.
    pub(crate) fn fixture_invalidation_reports(&mut self, root: &Path) {
        self.fixture_invalidation_reports_with_members(root, root.join("fence-started"), Vec::new())
    }

    /// Transfers real S0 child handles to the shipping Epoch monitor.
    pub(crate) fn fixture_invalidation_reports_with_members(
        &mut self,
        _root: &Path,
        fence_marker: PathBuf,
        members: Vec<Child>,
    ) {
        self.monitor = EpochMemberMonitor::start_with_namespaces(
            members,
            None,
            fence_marker,
            self.monitor.inspection.clone(),
        );
    }

    /// Transfers a real monitored child and live `InspectionState` directly to the shipping Epoch
    /// monitor without dropping an older monitor holding the same `InspectionState`.
    #[allow(dead_code)]
    pub(crate) fn fixture_invalidation_reports_with_inspection(
        &mut self,
        marker: PathBuf,
        child: Child,
        inspection: Arc<crate::observe::InspectionState>,
    ) {
        self.monitor =
            EpochMemberMonitor::start_with_namespaces(vec![child], None, marker, Some(inspection));
    }

    /// Installs an InspectionState so a transport-only fixture can report live Sandboxes across reconnect.
    pub(crate) fn fixture_attach_inspection_state(
        &mut self,
        state: Arc<crate::observe::InspectionState>,
    ) {
        self.monitor.inspection = Some(state);
    }

    /// Installs the accepted Harness bridge and its matching liveness monitor for App replacement.
    pub(crate) fn fixture_accept_harness_bridge(
        &mut self,
        bridge: OpenSandboxBridge,
        bootstrap: WorkerBootstrapMonitor,
    ) -> Result<(), EpochFault> {
        self.monitor.watch_harness(&bootstrap)?;
        self.bridge = Some(bridge);
        self.worker_bootstrap_monitor = Some(bootstrap);
        Ok(())
    }

    /// Injects a fault through the real monitor's report-before-fence path.
    pub(crate) fn fixture_invalidation_requester(&self) -> mpsc::SyncSender<Option<EpochFault>> {
        self.monitor.fence.clone()
    }

    /// A cold coordinator behind the fixture's replacement barrier, never a live owner.
    pub(crate) fn fixture_successor_epoch(&mut self) {
        self.physical_epoch = "hepoch_019af584-0000-7abc-8123-456789abcdee".into();
    }

    pub(crate) fn resolve_collection(
        &self,
        command: &crate::durable_store::CollectCommand,
    ) -> Result<crate::durable_store::CollectionWorktree, &'static str> {
        tokio::task::block_in_place(|| self.resolve_collection_inner(command))
    }

    pub(crate) fn provider_capture_check_values(
        &self,
        command: &crate::durable_store::CollectCommand,
    ) -> Result<Vec<String>, &'static str> {
        self.provider_capture_check_values_inner(command)
    }

    pub(crate) fn prepare_storage(
        &mut self,
        sandbox_id: &str,
        image_digest: &str,
        request: &StorageAttachmentRequest,
    ) -> Result<Vec<StorageMount>, &'static str> {
        self.prepare_storage_inner(sandbox_id, image_digest, request)
    }

    pub(crate) fn inspect_storage(
        &self,
        storage_ref: &str,
        attachment_generation: u64,
    ) -> serde_json::Value {
        self.inspect_storage_inner(storage_ref, attachment_generation)
    }

    pub(crate) fn has_live_bridge(&self) -> bool {
        self.has_live_bridge_inner()
    }

    pub(crate) fn delete_sandbox(
        &mut self,
        name: &str,
        deletion_timeout: Duration,
    ) -> Result<(), EpochFault> {
        tokio::task::block_in_place(|| self.delete_sandbox_inner(name, deletion_timeout))
    }

    pub(crate) fn execute_lifecycle_effect(
        &mut self,
        request: &LifecycleEffectRequest,
        create_spec: Option<SandboxSpec>,
        create_policy: Option<SandboxPolicy>,
        storage_mounts: Vec<StorageMount>,
        worker_bootstrap: Option<WorkerBootstrapRequest>,
    ) -> Result<LifecycleEffectOutput, LifecycleEffectError> {
        tokio::task::block_in_place(|| {
            self.execute_lifecycle_effect_inner(
                request,
                create_spec,
                create_policy,
                storage_mounts,
                worker_bootstrap,
            )
        })
    }

    // Boundary-test fixture helpers for the six Epoch scenarios in boundary_tests/epoch_scenario_tests.rs.

    pub(crate) fn fixture_create_ready_timeout(&mut self, timeout: Duration) {
        self.client.fixture_create_ready_timeout(timeout);
    }

    pub(crate) fn fixture_set_volumes(&mut self, volumes: PersistentVolumeStore) {
        self.persistent_volumes = volumes;
    }

    pub(crate) fn fixture_observe_writer_renewal(
        &mut self,
        deadline: tokio::time::Instant,
        install: bool,
    ) -> Result<(), EpochFault> {
        let proof = observe_fresh_writer_renewal(
            &self.runtime,
            &self.client,
            &self.image_backend,
            deadline,
        )?;
        if install {
            self.enable_state = super::EpochEnableState::Pending(proof);
        }
        Ok(())
    }

    pub(crate) fn fixture_static_bindings(
        &mut self,
    ) -> &mut Vec<crate::contract::StaticProviderBinding> {
        &mut self.static_provider_bindings
    }

    pub(crate) fn fixture_collection_scan_root(&self) -> &Path {
        &self.collection_scan_root
    }

    pub(crate) fn fixture_set_client(&mut self, client: NanoHostOpenShellClient) {
        self.client = client;
    }

    pub(crate) fn fixture_remove_credentials_after_absence(&mut self) -> Result<(), EpochFault> {
        tokio::task::block_in_place(|| self.remove_credentials_after_absence())
    }

    pub(crate) fn fixture_clear_current_sandbox(&mut self) {
        self.current_sandbox = None;
    }

    pub(crate) fn fixture_set_startup_context(
        &mut self,
        context: opentelemetry::trace::SpanContext,
    ) {
        self.startup_context = context;
    }

    pub(crate) fn fixture_set_current_sandbox_name(&mut self, name: String) {
        self.current_sandbox.as_mut().unwrap().name = name;
    }
}
