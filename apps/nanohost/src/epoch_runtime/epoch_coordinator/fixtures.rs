//! Test-only fixtures for `epoch_runtime::epoch_coordinator`.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Child;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex, mpsc};

use tokio::runtime::Handle;

use crate::contract::StorageAttachmentRequest;
use crate::durable_store::{ImageStore, PersistentVolumeStore};

use super::{
    DockerImageBackend, EpochCoordinator, EpochFault, EpochIncarnationBindings, EpochMemberMonitor,
    FenceCompletionLatch, MemberFailureSignal, NanoHostOpenShellClient, OuterRouteProjection,
    SandboxIncarnation, observe_fresh_writer_renewal, openshell_create_gateway_fixture_for,
};

pub(crate) struct FixtureDockerDaemon {
    pub(crate) ingress_socket: PathBuf,
    pub(crate) containers: Arc<Mutex<BTreeMap<String, BTreeMap<String, String>>>>,
    pub(crate) create_calls: Arc<std::sync::atomic::AtomicUsize>,
    pub(crate) delete_calls: Arc<std::sync::atomic::AtomicUsize>,
    pub(crate) request_order: Arc<Mutex<Vec<String>>>,
}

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
                    inspection: None,
                    member_failure_signal: MemberFailureSignal::new(),
                    fence_completed_signal: FenceCompletionLatch::new(),
                    observed_fault: Arc::new(std::sync::OnceLock::new()),
                    gateway_health: super::GatewayHealthSignals::new(),
                    health_watch_stop: None,
                    health_watch_task: None,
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
                physical_epoch: "hepoch_019af584-0000-7abc-8123-456789abcdef".into(),
                startup_context: opentelemetry::trace::SpanContext::empty_context(),
                run_root: root.join("epoch"),
                epoch_root: root.to_path_buf(),
                file_staging_root: root.join("file-transfer"),
                route_projection: OuterRouteProjection::new(),
                host_sequence: 0,
                docker_ingress: None,
                source_projection: None,
                fixture_incarnation_bindings: EpochIncarnationBindings::default(),
                fixture_stop_cgroup_root: None,
                fixture_stop_daemon: None,
                collection_scan_root: root.join("scans"),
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
            .insert(
                id.to_owned(),
                SandboxIncarnation {
                    id: id.to_owned(),
                    original_request: request_id,
                    attempt: "collection-fixture".into(),
                    storage: StorageAttachmentRequest {
                        storage_ref: "storage-one".into(),
                        scope_digest: format!("sha256:{}", "b".repeat(64)),
                        attachment_generation: 1,
                        layout_digest: stored_layout().layout_digest(),
                        targets: vec![StorageTargetBinding {
                            target: "/workspace".into(),
                            volume_ref: "storage-one-volume".into(),
                        }],
                    },
                    native_id: Some(sandbox.id),
                    stop_deadline: None,
                },
            );
        (coordinator, worktree)
    }

    /// Decides readiness as after a connection loss, with one mounted source for each name in
    /// `mounted` and one container for each name and native ID in `containers`. Returns the volumes
    /// in use and the number of Sandboxes that are offered as live.
    pub(crate) fn fixture_footprint(
        &self,
        control: &crate::exec_core::HostControl,
        mounted: &[&str],
        containers: &[(&str, &str)],
    ) -> Result<(Vec<String>, usize), &'static str> {
        let root = self.run_root.join("sources");
        let containers: Vec<_> = containers
            .iter()
            .map(
                |(name, native_id)| super::super::source_projection::ReadinessContainer {
                    name: (*name).into(),
                    native_id: (*native_id).into(),
                    workload: true,
                    ready: true,
                    mounts: serde_json::json!([]),
                },
            )
            .collect();
        super::attribute_footprint(
            &super::known_sandboxes(control),
            &containers,
            &root,
            &mounted
                .iter()
                .map(|name| root.join(name).join("0"))
                .collect(),
            &self.persistent_volumes,
            &super::super::standing_vault::StandingResourceVault::new(),
        )
        .map(|(volumes, live, _)| (volumes.into_iter().collect(), live.len()))
        .map_err(|(reason, _)| reason)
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

    /// Serves a stateful private Docker daemon behind `DockerIngress` (`g.sock` -> `d.sock`)
    /// so boundary tests can exercise real container create, inspect, list, remove, and 500 faults.
    pub(crate) fn fixture_stateful_stop_daemon(
        &mut self,
        root: &Path,
        fail_creates_with_500: bool,
    ) -> FixtureDockerDaemon {
        let daemon_socket = root.join("d.sock");
        let ingress_socket = root.join("g.sock");
        let cgroups = root.join("cgroups");
        fs::create_dir(&cgroups).unwrap();
        let daemon = tokio::net::UnixListener::bind(&daemon_socket).unwrap();
        let ingress = super::DockerIngress::start(&ingress_socket, &daemon_socket)
            .expect("fixture private Docker ingress");
        ingress.finish_startup().unwrap();
        self.docker_ingress = Some(ingress);
        self.image_backend = DockerImageBackend::new(daemon_socket);
        self.fixture_stop_cgroup_root = Some(cgroups);
        let containers = Arc::new(Mutex::new(
            BTreeMap::<String, BTreeMap<String, String>>::new(),
        ));
        let create_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let delete_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let request_order = Arc::new(Mutex::new(Vec::<String>::new()));
        let containers_srv = Arc::clone(&containers);
        let creates_srv = Arc::clone(&create_calls);
        let deletes_srv = Arc::clone(&delete_calls);
        let order_srv = Arc::clone(&request_order);
        let next_id = Arc::new(std::sync::atomic::AtomicUsize::new(1));
        self.fixture_stop_daemon = Some(crate::exec_core::spawn_epoch_standing_task(
            "fixture-stateful-stop-daemon",
            async move {
                use http_body_util::BodyExt;
                while let Ok((socket, _)) = daemon.accept().await {
                    let containers_c = Arc::clone(&containers_srv);
                    let creates_c = Arc::clone(&creates_srv);
                    let deletes_c = Arc::clone(&deletes_srv);
                    let order_c = Arc::clone(&order_srv);
                    let next_c = Arc::clone(&next_id);
                    let service = hyper::service::service_fn(
                        move |request: http::Request<hyper::body::Incoming>| {
                            let containers_r = Arc::clone(&containers_c);
                            let creates_r = Arc::clone(&creates_c);
                            let deletes_r = Arc::clone(&deletes_c);
                            let order_r = Arc::clone(&order_c);
                            let next_r = Arc::clone(&next_c);
                            async move {
                                let method = request.method().clone();
                                let path = request.uri().path().to_owned();
                                let query = request.uri().query().unwrap_or("").to_owned();
                                let is_docker_cli = request
                                    .headers()
                                    .get(http::header::USER_AGENT)
                                    .and_then(|v| v.to_str().ok())
                                    .is_some_and(|ua| ua.contains("Docker-Client"));
                                let (status, body): (http::StatusCode, Vec<u8>) = match (
                                    &method,
                                    path.as_str(),
                                ) {
                                    (&http::Method::HEAD | &http::Method::GET, "/_ping") => {
                                        (http::StatusCode::OK, b"OK".to_vec())
                                    }
                                    (&http::Method::POST, p)
                                        if p.ends_with("/containers/create") =>
                                    {
                                        creates_r.fetch_add(1, Ordering::SeqCst);
                                        let raw = request
                                            .into_body()
                                            .collect()
                                            .await
                                            .map(|c| c.to_bytes())
                                            .unwrap_or_default();
                                        if fail_creates_with_500 {
                                            (
                                                http::StatusCode::INTERNAL_SERVER_ERROR,
                                                b"{}".to_vec(),
                                            )
                                        } else {
                                            let parsed: serde_json::Value =
                                                serde_json::from_slice(&raw).unwrap_or_default();
                                            let mut labels = BTreeMap::new();
                                            if let Some(map) = parsed["Labels"].as_object() {
                                                for (k, v) in map {
                                                    if let Some(s) = v.as_str() {
                                                        labels.insert(k.clone(), s.to_owned());
                                                    }
                                                }
                                            }
                                            let seq = next_r.fetch_add(1, Ordering::SeqCst);
                                            let cid = format!("{seq:064x}");
                                            containers_r
                                                .lock()
                                                .unwrap()
                                                .insert(cid.clone(), labels);
                                            let out = serde_json::json!({ "Id": cid });
                                            (
                                                http::StatusCode::CREATED,
                                                serde_json::to_vec(&out).unwrap(),
                                            )
                                        }
                                    }
                                    (&http::Method::GET, p) if p.ends_with("/containers/json") => {
                                        if is_docker_cli || query.contains("filters=") {
                                            order_r.lock().unwrap().push("docker-ls".into());
                                        }
                                        let rows: Vec<serde_json::Value> = containers_r
                                            .lock()
                                            .unwrap()
                                            .iter()
                                            .map(|(id, labels)| {
                                                serde_json::json!({
                                                    "Id": id,
                                                    "Labels": labels,
                                                    "State": "exited",
                                                })
                                            })
                                            .collect();
                                        (http::StatusCode::OK, serde_json::to_vec(&rows).unwrap())
                                    }
                                    (&http::Method::GET, p)
                                        if p.contains("/containers/") && p.ends_with("/json") =>
                                    {
                                        if is_docker_cli || p.starts_with("/v") {
                                            order_r.lock().unwrap().push("docker-inspect".into());
                                        }
                                        let id = p
                                            .rsplit("/containers/")
                                            .next()
                                            .and_then(|rest| rest.strip_suffix("/json"))
                                            .unwrap_or("");
                                        if let Some(labels) =
                                            containers_r.lock().unwrap().get(id).cloned()
                                        {
                                            let out = serde_json::json!({
                                                "Id": id,
                                                "Config": { "Labels": labels },
                                                "State": { "Status": "exited", "Running": false, "OOMKilled": false, "Pid": 0 },
                                            });
                                            (
                                                http::StatusCode::OK,
                                                serde_json::to_vec(&out).unwrap(),
                                            )
                                        } else {
                                            (http::StatusCode::NOT_FOUND, b"{}".to_vec())
                                        }
                                    }
                                    (&http::Method::DELETE, p) if p.contains("/containers/") => {
                                        let id = p.rsplit("/containers/").next().unwrap_or("");
                                        deletes_r.fetch_add(1, Ordering::SeqCst);
                                        order_r.lock().unwrap().push("delete".into());
                                        if containers_r.lock().unwrap().remove(id).is_some() {
                                            (http::StatusCode::NO_CONTENT, Vec::new())
                                        } else {
                                            (http::StatusCode::NOT_FOUND, b"{}".to_vec())
                                        }
                                    }
                                    (m, p) => {
                                        panic!(
                                            "unexpected stateful fixture Docker request: {m} {p}"
                                        )
                                    }
                                };
                                Ok::<_, std::convert::Infallible>(
                                    http::Response::builder()
                                        .status(status)
                                        .header("api-version", "1.44")
                                        .body(http_body_util::Full::new(bytes::Bytes::from(body)))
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
        FixtureDockerDaemon {
            ingress_socket,
            containers,
            create_calls,
            delete_calls,
            request_order,
        }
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

    /// Injects a fault through the real monitor's report-before-fence path.
    pub(crate) fn fixture_invalidation_requester(&self) -> mpsc::SyncSender<Option<EpochFault>> {
        self.monitor.fence.clone()
    }

    /// Starts the real fresh-connection Gateway health watch against a fixture HTTP/2 endpoint.
    pub(crate) fn fixture_start_gateway_health_watch(
        &mut self,
        endpoint: String,
        config: super::GatewayHealthWatchConfig,
        clock: Arc<dyn crate::exec_core::Clock>,
    ) -> tokio::task::AbortHandle {
        let target =
            super::super::openshell_client::GatewayHealthTarget::loopback_fixture(endpoint);
        self.monitor
            .start_gateway_health_watch(&self.runtime, target, config, clock);
        self.monitor
            .health_watch_task
            .as_ref()
            .expect("gateway health watch task")
            .abort_handle()
    }

    pub(crate) fn inspect_storage(
        &self,
        storage_ref: &str,
        attachment_generation: u64,
    ) -> serde_json::Value {
        self.persistent_volumes
            .inspect(storage_ref, attachment_generation)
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

    pub(crate) fn fixture_set_startup_context(
        &mut self,
        context: opentelemetry::trace::SpanContext,
    ) {
        self.startup_context = context;
    }
}
