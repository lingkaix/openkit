//! C7.2. Inject mismatched completions at the last identity-bearing seam.
//! Check what the *next* operation can observe, never the return code of
//! the injected apply. Only the fixture touches the live resource map.
use super::super::{
    CreatePlan, EpochCoordinator, LifecycleEffectKind, LifecycleEffectRequest, StopPlan,
};
use crate::openshell_client::tests::{CreateGatewayFixture, create_gateway_fixture_for};
use crate::session_test_peer::FixtureRoot;
use std::time::{Duration, Instant};

const ID: &str = EpochCoordinator::COLLECTION_FIXTURE_ID;
const NAME: &str = EpochCoordinator::COLLECTION_FIXTURE_NAME;

impl EpochCoordinator {
    // Retain the real daemon task outside the coordinator to exercise the production readiness path.
    pub(crate) fn r5_keep_census_peer(&mut self) -> tokio::task::JoinHandle<()> {
        self.fixture_stop_daemon.take().unwrap()
    }
    pub(crate) fn r5_install_bridge(&mut self) {
        let route = tokio::spawn(std::future::pending());
        let bridge = crate::sandbox_bridge::OpenSandboxBridge::new(
            route,
            "fixture-only".into(),
            "binding".into(),
            true,
        );
        let response = tokio::spawn(std::future::pending());
        let bootstrap = crate::openshell_client::WorkerBootstrapMonitor::from_test_task(
            response,
            bridge.task_handle(),
        );
        let live = self.live_sandboxes.get_mut(ID).unwrap();
        live.bridge = Some(bridge);
        live.bootstrap = Some(bootstrap);
        assert!(self.has_live_incarnation_bridge(ID));
    }
}

struct Ready {
    host: EpochCoordinator,
    plan: CreatePlan,
    sandbox: openshell_sdk::SandboxRef,
    peer: CreateGatewayFixture,
    _root: FixtureRoot,
}
impl Drop for Ready {
    fn drop(&mut self) {
        self.peer.peer.abort();
    }
}

impl Ready {
    async fn prepare(label: &str) -> Self {
        let root =
            FixtureRoot(std::env::temp_dir().join(format!("r5-{label}-{}", std::process::id())));
        std::fs::create_dir(&root.0).unwrap();
        let (mut host, _) = EpochCoordinator::collection_fixture_for(&root.0, NAME);
        host.fixture_invalidation_reports(&root.0);
        let epoch = host.physical_epoch().to_owned();
        let storage = crate::persistent_volume::StorageAttachmentRequest {
            storage_ref: "storage-one".into(),
            scope_digest: format!("sha256:{}", "b".repeat(64)),
            layout_digest: crate::persistent_volume::tests::stored_layout().layout_digest(),
            attachment_generation: 1,
            targets: vec![crate::persistent_volume::StorageTargetBinding {
                target: "/workspace".into(),
                volume_ref: "storage-one-volume".into(),
            }],
        };
        let request = LifecycleEffectRequest::new(
            &"ab".repeat(32),
            "attempt_00000000-0000-7000-8000-000000000001",
            NAME,
            LifecycleEffectKind::CreateSandbox,
        );
        let (client, peer) =
            create_gateway_fixture_for("ready-collection", NAME, Some((ID, &epoch))).await;
        let sandbox = client.workspace("default").get_sandbox(NAME).await.unwrap();
        host.fixture_gateway(client);
        let plan = host
            .begin_create_plan(ID, &epoch, &request, &storage, 10)
            .unwrap();
        Self {
            host,
            plan,
            sandbox,
            peer,
            _root: root,
        }
    }
    fn publish(&mut self) {
        let _ = self
            .host
            .commit_create_ready(&self.plan.cas, self.sandbox.clone(), None);
    }
    fn capture_evidence_count(&self) -> usize {
        self.host
            .plan_transfer_collect(NAME, "storage-one", &self.plan.storage.scope_digest, 1, 11)
            .unwrap()
            .native_provider_values
            .len()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r5_wrong_transfer_exec_cannot_change_later_collection() {
    let mut f = Ready::prepare("transfer-owner").await;
    f.publish();
    let mut proof = f
        .host
        .plan_prove_incarnation(ID, Some(1), 11, true)
        .unwrap()
        .cas;
    assert_eq!(f.capture_evidence_count(), 0);
    let mut provider = crate::openshell_provider_delivery::StaticProviderBinding {
        metadata: serde_json::json!({}),
        profile: Default::default(),
        provider_name: "test".into(),
        deployment: "d".into(),
        workspace: "ws".into(),
        grant: "g".into(),
        base_policy: Default::default(),
        expires_at_ms: None,
        comparison_values: vec![],
    };
    proof.exec_id = 999;
    let _ = f
        .host
        .commit_static_provider_evidence(&proof, &mut provider, "synthetic");
    assert_eq!(
        f.capture_evidence_count(),
        0,
        "foreign execution changed collection inputs"
    );
    proof.exec_id = 11;
    let _ = f
        .host
        .commit_static_provider_evidence(&proof, &mut provider, "synthetic");
    assert_eq!(
        f.capture_evidence_count(),
        1,
        "the matching execution must still work"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r5_wrong_native_pending_cannot_republish_sandbox_or_release_stop() {
    let mut f = Ready::prepare("stop-native").await;
    f.publish();
    assert!(f.host.can_start_incarnation_bridge(ID));
    let epoch = f.host.physical_epoch().to_owned();
    let deadline = Instant::now() + Duration::from_secs(30);
    let StopPlan::Original(stop) = f.host.begin_stop_plan(ID, &epoch, NAME, deadline, 12) else {
        panic!("original stop required")
    };
    assert!(!f.host.can_start_incarnation_bridge(ID));
    let mut identity = stop.cas;
    assert_eq!(
        identity.expected_native_id.as_deref(),
        Some(f.sandbox.id.as_str())
    );
    identity.expected_native_id = Some("other-native".into());
    let _ = f
        .host
        .commit_stop_original_pending(&identity, stop.resources, false);
    let can_open = f.host.can_start_incarnation_bridge(ID);
    let displaced = matches!(
        f.host.begin_stop_plan(ID, &epoch, NAME, deadline, 13),
        StopPlan::Original(_)
    );
    assert_eq!(
        (can_open, displaced),
        (false, false),
        "wrong native completion restored resources or displaced Stop 12"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r5_incomplete_ready_leaves_create_recoverable() {
    let mut f = Ready::prepare("atomic").await;
    let row = f.host.live_sandboxes.remove(ID).unwrap();
    f.publish();
    let exposed = f.host.plan_transfer_export(ID, 11).is_ok();
    // Restore only the missing prerequisite. The original completion must
    // still be applicable, without a new admission or owner.
    assert!(f.host.live_sandboxes.insert(ID.to_owned(), row).is_none());
    f.publish();
    assert_eq!(
        (exposed, f.host.can_start_incarnation_bridge(ID)),
        (false, true),
        "rejected Ready published a native identity or consumed the original claim"
    );
}
