//! Recovery fault injection through the production startup and loopback session owners.

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::epoch_coordinator::{EpochCoordinator, EpochPlan};
use crate::epoch_evidence::RebuildMarker;
use crate::epoch_evidence::{self, EpochEvidenceWriter, EpochInvalidationTrigger};
use crate::tests::loopback_session_inputs;

static NEXT_ROOT: AtomicU64 = AtomicU64::new(0);

struct FixtureRoot(PathBuf);

impl FixtureRoot {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!(
            "nanohost-rebuild-{}-{}",
            std::process::id(),
            NEXT_ROOT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&root).unwrap();
        Self(root)
    }
}

impl Drop for FixtureRoot {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// Starts the real four-member runtime with all writable state under the fixture root.
pub(crate) fn start_runtime(root: &std::path::Path) -> EpochCoordinator {
    let plan = EpochPlan::fresh(
        &root.join("state"),
        &root.join("run"),
        std::path::Path::new("/usr/lib/openkit/openshell-gateway"),
        &["1.1.1.1".parse().unwrap()],
    )
    .unwrap();
    fs::create_dir_all(root.join("state")).unwrap();
    fs::create_dir_all(root.join("run")).unwrap();
    let mut images = Some(
        crate::image_store::ImageStore::open(root.join("images"), plan.epoch_root(), &[]).unwrap(),
    );
    let mut docker = Some(crate::epoch_coordinator::DockerImageBackend::new(
        plan.docker_socket().to_path_buf(),
    ));
    let mut volumes = Some(crate::persistent_volume::tests::test_store(
        &root.join("volumes"),
    ));
    EpochCoordinator::start(
        &plan,
        crate::openshell_client::NanoHostOpenShellClient::new(
            plan.gateway_endpoint(),
            plan.gateway_auth_path().to_path_buf(),
        ),
        EpochEvidenceWriter::new(root.join("reports")).unwrap(),
        std::sync::Arc::new(RebuildMarker::new(
            root.join("state/.rebuild-fence-started"),
        )),
        &mut images,
        &mut docker,
        &mut volumes,
        tokio::time::Instant::now() + Duration::from_secs(60),
    )
    .unwrap_or_else(|fault| {
        let readiness: Vec<_> = fs::read_dir(root.join("reports"))
            .unwrap()
            .map(|entry| {
                let report: serde_json::Value =
                    serde_json::from_slice(&fs::read(entry.unwrap().path()).unwrap()).unwrap();
                report["fields"]["readiness"].clone()
            })
            .collect();
        panic!("real runtime start failed: {fault:?}; readiness stages={readiness:?}")
    })
}

/// Samples two real readiness exchanges, then drops the session owner to stop its runtime.
async fn sample_runtime_readiness(root: &std::path::Path, coordinator: EpochCoordinator) -> String {
    let epoch = coordinator.physical_epoch().to_owned();
    let uuid =
        uuid::Uuid::parse_str(epoch.strip_prefix("hepoch_").expect("typed Host epoch")).unwrap();
    assert_eq!(uuid.get_version_num(), 7);
    assert_eq!(uuid.get_variant(), uuid::Variant::RFC4122);
    for _ in 0..3 {
        assert_eq!(coordinator.physical_epoch(), epoch);
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let inputs =
        loopback_session_inputs(root, &format!("http://{}", listener.local_addr().unwrap()));
    let identity = inputs.selection_context.identity_id.clone();
    let host = crate::run_sessions(
        inputs,
        coordinator,
        None,
        tokio::time::Instant::now() + Duration::from_secs(60),
    );
    tokio::pin!(host);
    for generation in 1..=2 {
        let (socket, _) = tokio::select! {
            result = &mut host => panic!("Host ended before admission: {}", result.unwrap_err()),
            socket = tokio::time::timeout(Duration::from_secs(5), listener.accept()) => socket.unwrap().unwrap(),
        };
        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
        let peer = tokio::spawn(ready_peer(socket, ready_tx, generation, identity.clone()));
        let ready = tokio::select! {
            result = &mut host => panic!("Host ended before readiness: {}", result.unwrap_err()),
            ready = tokio::time::timeout(Duration::from_secs(5), ready_rx) => ready.unwrap().unwrap(),
        };
        assert_eq!(ready, serde_json::json!({"physicalEpoch": epoch}));
        peer.abort();
        assert!(peer.await.unwrap_err().is_cancelled());
    }
    epoch
}

/// Joins two admitted Core generations to the original operator's same-run pairing check.
async fn sample_public_pairing(
    root: &std::path::Path,
    coordinator: EpochCoordinator,
    unit: &std::path::Path,
    properties: &str,
) {
    use crate::credential_slots::{
        CredentialSelectionContext, CredentialSlot, SlotPairPaths, SlotWriteMaterial,
        write_credential_slot,
    };
    use crate::nanocore_session::{TlsTrustMaterial, prepare_verified_session_transport};
    let epoch = coordinator.physical_epoch().to_owned();
    let id = uuid::Uuid::parse_str(epoch.strip_prefix("hepoch_").expect("typed Host epoch"))
        .expect("canonical Host UUIDv7");
    assert_eq!(id.get_version_num(), 7);
    assert_eq!(id.get_variant(), uuid::Variant::RFC4122);
    for _ in 0..3 {
        assert!(coordinator.physical_epoch() == epoch);
    }
    let cli = std::env::current_exe()
        .unwrap()
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .join("nanohost");
    assert!(
        cli.is_file(),
        "build the same-SHA nanohost CLI before the real runtime witness"
    );
    let expected = crate::live_inspection::test_support::pairing_reference(
        &coordinator
            .inspection_state()
            .expect("real start owns inspection state"),
        unit,
        properties,
        &cli,
    );
    let core = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../nanocore");
    let core_root = root.join("pair-core");
    fs::create_dir(&core_root).unwrap();
    let mut peer = crate::app_replacement_tests::AppPeer::start_pair(&core, &core_root);
    let address = peer
        .observation("pairing Core setup")
        .await;
    let url = format!("http://127.0.0.1:{}", address["port"].as_u64().unwrap());
    let slots = SlotPairPaths {
        slot_a_secret: root.join("pair-A"),
        slot_a_companion: root.join("pair-A-meta"),
        slot_b_secret: root.join("pair-B"),
        slot_b_companion: root.join("pair-B-meta"),
    };
    let binding = CredentialSelectionContext {
        identity_id: address["identityId"].as_str().unwrap().to_owned(),
        deployment_id: address["deploymentId"].as_str().unwrap().to_owned(),
    };
    write_credential_slot(
        &slots,
        CredentialSlot::A,
        &SlotWriteMaterial {
            token_id: address["tokenId"].as_str().unwrap().to_owned(),
            issuance_generation: 1,
            identity_id: binding.identity_id.clone(),
            deployment_id: binding.deployment_id.clone(),
            secret: address["secret"].as_str().unwrap().to_owned(),
        },
    )
    .unwrap();
    let inputs = crate::NanoHostSessionInputs {
        rebuild_marker: root.join("fence-started"),
        transport: prepare_verified_session_transport(&url, &TlsTrustMaterial::Platform).unwrap(),
        rendezvous_url: url,
        slot_paths: slots,
        selection_context: binding,
    };
    {
        let host = crate::run_sessions(
            inputs,
            coordinator,
            None,
            tokio::time::Instant::now() + Duration::from_secs(60),
        );
        tokio::pin!(host);
        for generation in 1..=2 {
            let ready = tokio::select! {
                result = &mut host => panic!("runtime ended before paired readiness: {}", result.unwrap_err()),
                ready = peer.observation("actual post-readiness poll") => ready,
            };
            assert_eq!(ready["runtimePairReady"], true);
            assert_eq!(ready["generation"], generation);
            assert!(
                ready["epoch"].as_str() == Some(epoch.as_str()),
                "Core stored epoch must equal this start's epoch"
            );
            if generation == 1 {
                peer.command(&format!(
                    "pair {}",
                    serde_json::json!({"cli":cli,"expected":expected})
                ))
                .await;
                let paired = tokio::select! {
                    result = &mut host => panic!("runtime ended during public/inspection pairing: {}", result.unwrap_err()),
                    paired = peer.observation("same-run original operator check") => paired,
                };
                assert_eq!(
                    paired,
                    serde_json::json!({"runtimePair":true,"inspectionEpochOnlyRefused":true,"restored":true})
                );
                eprintln!(
                    "A2.1 same-run public/inspect/public pairing PASS; inspection-epoch-only counterproof REFUSED; original sample RESTORED"
                );
                peer.command("reconnect").await;
            }
        }
    }
    peer.stop().await;
}

/// A2.1 samples identity repeatedly from a real start, not the collection fixture.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "CARRIED(p1-a11): requires live OpenShell/systemd real runtime unavailable in container CI"]
async fn a2_1_real_runtime_issues_one_typed_epoch() {
    let root = FixtureRoot::new();
    let before = crate::epoch_coordinator::runtime_start_counts();
    let unit = root.0.join("pairing-unit");
    fs::write(
        &unit,
        b"[Service]\nType=simple\n# A2 actual coordinator test unit\n",
    )
    .unwrap();
    let properties = crate::live_inspection_tests::unit_properties(std::process::id());
    let observed = properties.clone();
    let sources = crate::live_inspection::test_support::bind_coordinator_unit(
        unit.clone(),
        std::sync::Arc::new(move || Ok(observed.clone())),
    );
    let coordinator = start_runtime(&root.0);
    drop(sources);
    sample_public_pairing(&root.0, coordinator, &unit, &properties).await;
    let after = crate::epoch_coordinator::runtime_start_counts();
    assert_eq!((after.0 - before.0, after.1 - before.1), (1, 1));
    eprintln!(
        "A2.1 actual runtime starts={} epoch issuances={}",
        after.0 - before.0,
        after.1 - before.1
    );
}

/// A2.3 actual stop and restart with the same configuration creates a new runtime identity.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "CARRIED(p1-a11): requires live OpenShell/systemd real runtime unavailable in container CI"]
async fn a2_3_real_restart_issues_distinct_epoch() {
    let root = FixtureRoot::new();
    let before = crate::epoch_coordinator::runtime_start_counts();
    let first = start_runtime(&root.0);
    let first_epoch = first.physical_epoch().to_owned();
    assert_eq!(sample_runtime_readiness(&root.0, first).await, first_epoch);
    let second = start_runtime(&root.0);
    let second_epoch = second.physical_epoch().to_owned();
    assert_eq!(
        sample_runtime_readiness(&root.0, second).await,
        second_epoch
    );
    assert_ne!(
        first_epoch, second_epoch,
        "new runtime must have a different epoch"
    );
    for epoch in [&first_epoch, &second_epoch] {
        let id =
            uuid::Uuid::parse_str(epoch.strip_prefix("hepoch_").expect("typed epoch")).unwrap();
        assert_eq!(id.get_version_num(), 7);
        assert_eq!(id.get_variant(), uuid::Variant::RFC4122);
    }
    let after = crate::epoch_coordinator::runtime_start_counts();
    assert_eq!((after.0 - before.0, after.1 - before.1), (2, 2));
    eprintln!(
        "A2.3 actual runtime starts={} epoch issuances={}",
        after.0 - before.0,
        after.1 - before.1
    );
}

/// Uses the real admission/readiness wire and reports only the first post-readiness poll.
async fn ready_peer(
    socket: tokio::net::TcpStream,
    ready: tokio::sync::oneshot::Sender<serde_json::Value>,
    generation: u64,
    identity_id: String,
) {
    let mut connection = h2::server::handshake(socket).await.unwrap();
    let mut readiness = None;
    let mut ready = Some(ready);
    let mut admitted = false;
    while let Some(request) = connection.accept().await {
        let (request, mut respond) = request.unwrap();
        let path = request.uri().path().to_owned();
        let bytes = crate::tests::read_session_fixture_body(&mut connection, request.into_body()).await;
        if path == "/api/nanohost/transport/session/admit" {
            assert!(!admitted);
            assert_eq!(bytes, b"{}");
            admitted = true;
            let mut response = respond
                .send_response(
                    http::Response::builder()
                        .status(200)
                        .header(
                            crate::nanocore_session::NANOHOST_TRANSPORT_REVISION_HEADER,
                            crate::nanocore_session::NANOHOST_TRANSPORT_REVISION.trim(),
                        )
                        .body(())
                        .unwrap(),
                    false,
                )
                .unwrap();
            response
                .send_data(
                    bytes::Bytes::from(
                        serde_json::to_vec(&serde_json::json!({
                            "connectionGeneration": generation, "deploymentId": "deployment-main",
                            "identityId": identity_id, "mayCarryWork": true,
                            "role": "authoritative"
                        }))
                        .unwrap(),
                    ),
                    true,
                )
                .unwrap();
        } else {
            assert!(admitted);
            if path == "/api/nanohost/transport/session/readiness" {
                assert!(readiness.is_none());
                readiness = Some(serde_json::from_slice::<serde_json::Value>(&bytes).unwrap());
            } else {
                assert!(path.starts_with("/api/nanohost/transport/effects/"));
                assert!(!path.ends_with("/result"));
                if let Some(ready) = ready.take() {
                    ready
                        .send(readiness.clone().expect("readiness before polling"))
                        .unwrap();
                }
            }
            respond
                .send_response(
                    http::Response::builder().status(204).body(()).unwrap(),
                    true,
                )
                .unwrap();
        }
    }
}

/// An expired cross-process interval preserves both roots and evidence, then admits a fresh Epoch.
#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn expired_rebuild_custodies_prior_roots_and_acknowledges_fresh_readiness() {
    let root = FixtureRoot::new();
    let state = root.0.join("state");
    let run = root.0.join("run");
    let marker = root.0.join("fence-started");
    let marker_owner = RebuildMarker::new(marker.clone());
    let prior = "epoch-prior";
    fs::create_dir_all(state.join(prior)).unwrap();
    fs::create_dir_all(run.join(prior)).unwrap();
    fs::write(
        state.join(prior).join("gateway.db"),
        b"prior gateway evidence",
    )
    .unwrap();
    fs::write(
        run.join(prior).join("runtime-proof"),
        b"prior runtime evidence",
    )
    .unwrap();
    let retained = root.0.join("retained-worker");
    fs::write(&retained, b"retained worker bytes").unwrap();
    let started = SystemTime::now() - Duration::from_secs(301);
    marker_owner.record_observed_start_at(started).unwrap();
    let old_marker = fs::read(&marker).unwrap();
    let reports = root.0.join("reports");
    let mut evidence = EpochEvidenceWriter::new(reports.clone()).unwrap();
    let old_report = evidence
        .export_invalidation(EpochInvalidationTrigger::MemberExit, &[], Instant::now())
        .unwrap();
    let old_report_bytes = fs::read(&old_report.path).unwrap();
    let now = SystemTime::now();
    let (fence_started, deadline) =
        crate::prepare_epoch_rebuild(&state, &run, &marker_owner, &mut evidence, now)
            .expect("expired interval must permit a new process attempt");
    assert_eq!(fence_started, Some(now));
    assert_eq!(
        epoch_evidence::observe_recovery_at(&state, &marker_owner)
            .unwrap()
            .fence_started,
        Some(now)
    );
    assert!(!state.join(prior).exists());
    assert!(!run.join(prior).exists());
    let custody_name = format!(
        "rebuild-{}",
        started.duration_since(UNIX_EPOCH).unwrap().as_nanos()
    );
    let custody = root.0.join("state-recovery").join(&custody_name);
    assert_eq!(
        fs::read(custody.join(prior).join("gateway.db")).unwrap(),
        b"prior gateway evidence"
    );
    assert_eq!(
        fs::read(custody.join(".rebuild-fence-started")).unwrap(),
        old_marker
    );
    assert_eq!(
        fs::read(
            root.0
                .join("run-recovery")
                .join(&custody_name)
                .join(prior)
                .join("runtime-proof")
        )
        .unwrap(),
        b"prior runtime evidence"
    );
    assert_eq!(fs::read(&old_report.path).unwrap(), old_report_bytes);
    assert_eq!(fs::read(&retained).unwrap(), b"retained worker bytes");
    let notes: Vec<serde_json::Value> = fs::read_dir(&reports)
        .unwrap()
        .map(|entry| serde_json::from_slice(&fs::read(entry.unwrap().path()).unwrap()).unwrap())
        .filter(|value: &serde_json::Value| value["kind"] == "prior-epoch-disposition")
        .collect();
    assert_eq!(notes.len(), 1);
    assert!(
        notes[0]["fields"]["fence"]
            .as_str()
            .unwrap()
            .contains("rebuild_hard_bound_exceeded=true")
    );
    let plan = EpochPlan::fresh(
        &state,
        &run,
        &root.0.join("unused-gateway"),
        &["1.1.1.1".parse().unwrap()],
    )
    .unwrap();
    assert!(!plan.epoch_root().ends_with(prior));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let inputs = loopback_session_inputs(
        &root.0,
        &format!("http://{}", listener.local_addr().unwrap()),
    );
    let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
    coordinator.fixture_invalidation_reports(&root.0);
    let physical_epoch = coordinator.physical_epoch().to_owned();
    let gateway = crate::tests::bind_session_fixture_provider(&mut coordinator).await;
    let provider = coordinator.provider_readiness(deadline).unwrap();
    let mut expected_readiness = serde_json::to_value(provider).unwrap();
    expected_readiness["physicalEpoch"] = physical_epoch.into();
    let identity = inputs.selection_context.identity_id.clone();
    let host = crate::run_sessions(inputs, coordinator, fence_started, deadline);
    tokio::pin!(host);
    let (socket, _) = tokio::select! {
        result = &mut host => panic!("Host ended before admission: {}", result.unwrap_err()),
        socket = listener.accept() => socket.unwrap(),
    };
    let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
    let peer = tokio::spawn(ready_peer(socket, ready_tx, 1, identity));
    let ready = tokio::select! {
        result = &mut host => panic!("Host ended before readiness: {}", result.unwrap_err()),
        ready = tokio::time::timeout(Duration::from_secs(5), ready_rx) => ready.unwrap().unwrap(),
    };
    assert_eq!(ready, expected_readiness);
    gateway.peer.abort();
    assert!(
        !marker.exists(),
        "only acknowledged readiness consumes the replacement marker"
    );
    peer.abort();
    let _ = peer.await;
}

/// A future timestamp cannot prove elapsed recovery time or authorize removal of prior roots.
#[tokio::test]
async fn invalid_rebuild_clock_keeps_prior_roots_and_marker() {
    let root = FixtureRoot::new();
    let state = root.0.join("state");
    let run = root.0.join("run");
    let marker = root.0.join("fence-started");
    let marker_owner = RebuildMarker::new(marker.clone());
    fs::create_dir_all(state.join("epoch-prior")).unwrap();
    fs::create_dir_all(run.join("epoch-prior")).unwrap();
    let now = SystemTime::now();
    marker_owner
        .record_observed_start_at(now + Duration::from_secs(301))
        .unwrap();
    let before = fs::read(&marker).unwrap();
    let mut evidence = EpochEvidenceWriter::new(root.0.join("reports")).unwrap();
    assert!(crate::prepare_epoch_rebuild(&state, &run, &marker_owner, &mut evidence, now).is_err());
    assert!(state.join("epoch-prior").is_dir());
    assert!(run.join("epoch-prior").is_dir());
    assert_eq!(fs::read(&marker).unwrap(), before);
}

/// A 400-second Core outage spans three bounded process attempts without a permanent refusal.
#[test]
fn startup_core_outage_across_three_processes_recovers_after_400_seconds() {
    use crate::openshell_client::tests::ProviderTlsFixture;

    let outage_clock = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let (_root, marker, gateway, mut host, listener, identity, expected_readiness, deadline) =
        outage_clock.block_on(async {
            let root = FixtureRoot::new();
            let state = root.0.join("state");
            let run = root.0.join("run");
            let marker = root.0.join("fence-started");
            let marker_owner = RebuildMarker::new(marker.clone());
            fs::create_dir_all(state.join("epoch-initial")).unwrap();
            fs::create_dir_all(&run).unwrap();
            let mut evidence = EpochEvidenceWriter::new(root.0.join("reports")).unwrap();
            let reserved = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = reserved.local_addr().unwrap();
            drop(reserved);
            assert!(tokio::net::TcpStream::connect(address).await.is_err());
            // SystemTime is explicit at the recovery boundary; Tokio time controls actual
            // TCP retries and deadlines. Keep the final synthetic wall time in the past
            // so the unmodified real readiness measurement still sees a valid interval.
            let (mut recovered, _) = EpochCoordinator::collection_fixture(&root.0.join("process-2"));
            let tls = ProviderTlsFixture::new();
            let gateway = tls.receiver("provider-readiness", None).await;
            let workspace = "default";
            let mut provider = tls.provider(workspace);
            tls.connect(&mut provider, &gateway).await.unwrap();
            recovered.fixture_bound_gateway(provider);
            // Check the full wire object against the fixture identities, not the wire encoder.
            let expected_readiness = serde_json::json!({
                "physicalEpoch": recovered.physical_epoch(),
                "providerGatewayRef": tls.gateway_ref,
                "providerWorkspace": workspace,
                "providerMappingVersion": 1,
                "createPrincipalRef": tls.principal_ref,
            });
            let mut recovered = Some(recovered);
            let wall_start = SystemTime::now() - Duration::from_secs(400);
            tokio::time::pause();
            let outage_started = tokio::time::Instant::now();
            for (attempt, at) in [0_u64, 150, 310].into_iter().enumerate() {
                let until_start = (outage_started + Duration::from_secs(at))
                    .saturating_duration_since(tokio::time::Instant::now());
                tokio::time::advance(until_start).await;
                let (fence, deadline) = crate::prepare_epoch_rebuild(
                    &state,
                    &run,
                    &marker_owner,
                    &mut evidence,
                    wall_start + Duration::from_secs(at),
                )
                .expect("each process start must retain a supported recovery path");
                fs::create_dir(state.join(format!("epoch-process-{attempt}"))).unwrap();
                let inputs = loopback_session_inputs(&root.0, &format!("http://{address}"));
                let mut coordinator = if attempt == 2 {
                    recovered.take().unwrap()
                } else {
                    EpochCoordinator::collection_fixture(&root.0.join(format!("process-{attempt}"))).0
                };
                coordinator.fixture_invalidation_reports(&root.0);
                let identity = inputs.selection_context.identity_id.clone();
                let mut host = Box::pin(crate::run_sessions(inputs, coordinator, fence, deadline));
                if attempt < 2 {
                    let started = tokio::time::Instant::now();
                    let failure = host.await.unwrap_err();
                    assert!(
                        matches!(failure, crate::NanoHostRunFailure::OuterSession(ref failure)
                        if failure.reason() == "outer-session startup hard bound exceeded")
                    );
                    let elapsed = tokio::time::Instant::now() - started;
                    assert!(elapsed >= crate::STARTUP_READINESS_HARD_LIMIT);
                    assert!(elapsed <= crate::STARTUP_READINESS_HARD_LIMIT + Duration::from_millis(1));
                    assert!(marker.is_file());
                    continue;
                }
                for _ in 0..100 {
                    tokio::select! {
                        biased;
                        result = &mut host => panic!("Host ended during recoverable startup outage: {}", result.unwrap_err()),
                        () = tokio::task::yield_now() => {}
                    }
                }
                tokio::time::advance(Duration::from_secs(90)).await;
                assert_eq!(
                    tokio::time::Instant::now() - outage_started,
                    Duration::from_secs(400)
                );
                tokio::time::resume();
                let listener = tokio::net::TcpListener::bind(address).await.unwrap();
                let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                return (
                    root,
                    marker,
                    gateway,
                    host,
                    listener,
                    identity,
                    expected_readiness,
                    std::time::Instant::now() + remaining,
                );
            }
            unreachable!("the third attempt remains live");
        });

    // The third attempt owns sockets and timers on the now-resumed outage clock. Keep
    // that runtime driving them while the same non-Send Host future enters the
    // production multithread scheduler for its blocking provider health proof.
    std::thread::scope(|threads| {
        let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
        threads.spawn(move || {
            outage_clock.block_on(async {
                let _ = stopped.await;
            });
        });
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let (socket, _) = tokio::select! {
                    result = &mut host => panic!("Host ended before Core returned: {}", result.unwrap_err()),
                    socket = tokio::time::timeout(Duration::from_secs(5), listener.accept()) => socket.unwrap().unwrap(),
                };
                let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
                let peer = tokio::spawn(ready_peer(socket, ready_tx, 1, identity));
                let ready = tokio::select! {
                    result = &mut host => panic!("Host ended before fresh readiness: {}", result.unwrap_err()),
                    ready = tokio::time::timeout(Duration::from_secs(5), ready_rx) => ready.unwrap().unwrap(),
                };
                assert_eq!(ready, expected_readiness);
                assert!(std::time::Instant::now() <= deadline);
                assert!(!marker.exists());
                peer.abort();
                let _ = peer.await;
            });
        gateway.peer.abort();
        drop(stop);
    });
}

/// A custody failure cannot renew the interval or destroy the prior persistent root.
#[tokio::test]
async fn expired_rebuild_with_unproved_runtime_root_stays_held() {
    use std::os::unix::fs::symlink;
    let root = FixtureRoot::new();
    let state = root.0.join("state");
    let run = root.0.join("run");
    let marker = root.0.join("fence-started");
    let marker_owner = RebuildMarker::new(marker.clone());
    fs::create_dir_all(state.join("epoch-prior")).unwrap();
    fs::create_dir_all(&run).unwrap();
    let unrelated = root.0.join("unrelated");
    fs::create_dir(&unrelated).unwrap();
    fs::write(unrelated.join("bytes"), b"keep").unwrap();
    symlink(&unrelated, run.join("epoch-prior")).unwrap();
    let now = SystemTime::now();
    marker_owner
        .record_observed_start_at(now - Duration::from_secs(301))
        .unwrap();
    let before = fs::read(&marker).unwrap();
    let mut evidence = EpochEvidenceWriter::new(root.0.join("reports")).unwrap();
    assert!(crate::prepare_epoch_rebuild(&state, &run, &marker_owner, &mut evidence, now).is_err());
    assert_eq!(fs::read(&marker).unwrap(), before);
    assert!(state.join("epoch-prior").is_dir());
    assert_eq!(fs::read(unrelated.join("bytes")).unwrap(), b"keep");
}

/// An interrupted pair of filesystem-local renames resumes the same custody set.
#[tokio::test]
async fn expired_rebuild_resumes_partial_custody_and_bounds_completed_sets() {
    let root = FixtureRoot::new();
    let state = root.0.join("state");
    let run = root.0.join("run");
    let marker = root.0.join("fence-started");
    let marker_owner = RebuildMarker::new(marker.clone());
    let now = SystemTime::now();
    let started = now - Duration::from_secs(301);
    let set = format!(
        "rebuild-{}",
        started.duration_since(UNIX_EPOCH).unwrap().as_nanos()
    );
    let state_custody = root.0.join("state-recovery");
    let run_custody = root.0.join("run-recovery");
    fs::create_dir_all(state.join("epoch-prior")).unwrap();
    fs::write(
        state.join("epoch-prior").join("persistent"),
        b"persistent proof",
    )
    .unwrap();
    fs::create_dir_all(&run).unwrap();
    // Simulate interruption after the runtime root moved but before the state root moved.
    fs::create_dir_all(run_custody.join(&set).join("epoch-prior")).unwrap();
    fs::write(
        run_custody.join(&set).join("epoch-prior").join("volatile"),
        b"volatile proof",
    )
    .unwrap();
    for custody in [&state_custody, &run_custody] {
        fs::create_dir_all(custody.join("rebuild-1").join("epoch-older")).unwrap();
        fs::write(custody.join("unrelated"), b"keep unrelated").unwrap();
    }
    marker_owner.record_observed_start_at(started).unwrap();
    let mut evidence = EpochEvidenceWriter::new(root.0.join("reports")).unwrap();
    let (fence, _) =
        crate::prepare_epoch_rebuild(&state, &run, &marker_owner, &mut evidence, now).unwrap();
    assert_eq!(fence, Some(now));
    assert_eq!(
        fs::read(
            state_custody
                .join(&set)
                .join("epoch-prior")
                .join("persistent")
        )
        .unwrap(),
        b"persistent proof"
    );
    assert_eq!(
        fs::read(run_custody.join(&set).join("epoch-prior").join("volatile")).unwrap(),
        b"volatile proof"
    );
    for custody in [&state_custody, &run_custody] {
        assert!(!custody.join("rebuild-1").exists());
        assert_eq!(
            fs::read(custody.join("unrelated")).unwrap(),
            b"keep unrelated"
        );
    }
}

/// A reboot may remove all volatile parents while persistent recovery state remains.
#[tokio::test]
async fn expired_rebuild_with_absent_runtime_parent_still_custodies_persistent_root() {
    let root = FixtureRoot::new();
    let state = root.0.join("state");
    let run = root.0.join("absent-volatile-parent/run");
    let marker = root.0.join("fence-started");
    let marker_owner = RebuildMarker::new(marker.clone());
    fs::create_dir_all(state.join("epoch-prior")).unwrap();
    fs::write(
        state.join("epoch-prior").join("proof"),
        b"keep after reboot",
    )
    .unwrap();
    let now = SystemTime::now();
    let started = now - Duration::from_secs(301);
    marker_owner.record_observed_start_at(started).unwrap();
    let mut evidence = EpochEvidenceWriter::new(root.0.join("reports")).unwrap();
    let (fence, _) =
        crate::prepare_epoch_rebuild(&state, &run, &marker_owner, &mut evidence, now).unwrap();
    assert_eq!(fence, Some(now));
    let set = format!(
        "rebuild-{}",
        started.duration_since(UNIX_EPOCH).unwrap().as_nanos()
    );
    assert_eq!(
        fs::read(
            root.0
                .join("state-recovery")
                .join(set)
                .join("epoch-prior/proof")
        )
        .unwrap(),
        b"keep after reboot"
    );
    assert!(!run.exists());
}
