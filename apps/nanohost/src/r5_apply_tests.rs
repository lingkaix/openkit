//! C7.2 / D4 / D7. Inject mismatches at the owner and observe the next operation.
use crate::SessionControlLoop;
use crate::boundary_tests::create_receipt_witness_tests::{
    admit, collection_facts, desired, open_session,
};
use crate::boundary_tests::release_recut_tests::{sandbox, transfer};
use crate::boundary_tests::session_test_peer::FixtureRoot;
use crate::contract::HostObjectWant::{Absent, Run};
use crate::epoch_runtime::EpochCoordinator;
use crate::exec_core::Clock;
use crate::exec_core::ExecutorOutcome;
use crate::exec_core::SecretBuf;
use crate::exec_core::{
    AttemptGrant, AttemptKey, AttemptResidue, AttemptReturns, ControlAction, PublicationProposal,
    StandingServiceKind, StandingServiceRecord,
};
use serde_json::json;

const ID: &str = EpochCoordinator::COLLECTION_FIXTURE_ID;
const NAME: &str = EpochCoordinator::COLLECTION_FIXTURE_NAME;

impl EpochCoordinator {
    // Read physical identity from the fixture's original reservation, not from a provider name.
    pub(crate) fn fixture_native_id(&self, id: &str) -> String {
        self.incarnation_bindings()
            .and_then(|bindings| bindings.admitted_slots.get(id))
            .and_then(|entry| entry.native_id.clone())
            .expect("fixture has no admitted native Sandbox")
    }

    // Keep the daemon alive independently of readiness's mount-owner check.
    pub(crate) fn r5_keep_census_peer(&mut self) -> tokio::task::JoinHandle<()> {
        self.fixture_stop_daemon.take().unwrap()
    }
}

fn prepare(
    label: &str,
) -> (
    FixtureRoot,
    EpochCoordinator,
    SessionControlLoop,
    AttemptGrant,
) {
    let root = FixtureRoot(std::env::temp_dir().join(format!("r5-{label}-{}", std::process::id())));
    std::fs::create_dir(&root.0).unwrap();
    let (host, _) = EpochCoordinator::collection_fixture_for(&root.0, NAME);
    let mut owner = open_session(&root.0, &root.0.join("receipts"), &host);
    let (create, _) = admit(&mut owner, sandbox(ID, Run));
    (root, host, owner, create)
}

fn ready(owner: &mut SessionControlLoop, key: AttemptKey) {
    crate::boundary_tests::create_receipt_witness_tests::join_fixture_create(
        owner,
        key,
        json!({"state":"created"}),
        Some(collection_facts("native-id".into())),
    );
    assert!(owner.control.has_live_sandbox_named(NAME));
}

fn evidence() -> PublicationProposal {
    PublicationProposal::NewProviderMaterial {
        sandbox_id: ID.into(),
        binding: crate::contract::StaticProviderBinding {
            metadata: json!({}),
            profile: Default::default(),
            provider_name: "test".into(),
            deployment: "d".into(),
            workspace: "ws".into(),
            grant: "g".into(),
            base_policy: Default::default(),
            expires_at_ms: None,
            comparison_values: vec![],
        },
        material: crate::exec_core::DeferredSecret::from_secret_for_test(SecretBuf::from_string(
            "synthetic".into(),
        )),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r5_wrong_transfer_exec_cannot_change_later_collection() {
    let (_root, _host, mut owner, create) = prepare("transfer-owner");
    ready(&mut owner, create.key.clone());
    let mut object = transfer("import", ID);
    object.spec = json!({"operation":"import","incarnationId":ID,"sandboxId":ID,
        "attachmentGeneration":1,"slot":"runtime-credential","relativePath":"private/input",
        "entryKind":"file","credentialSlot":true,"hasProviderBinding":true});
    let (grant, _) = admit(&mut owner, object);
    let target = &grant.sandbox_facts.as_ref().unwrap().sandbox_id;
    let stale = AttemptKey::new("import", create.key.attempt_id);
    assert_ne!(stale, grant.key);
    // The production collect worker receives exactly these views, not the publication result.
    assert!(owner.control.provider_secret_views(target).is_empty());
    owner.control.publish(stale, evidence(), owner.clock.now());
    assert!(
        owner.control.provider_secret_views(target).is_empty(),
        "foreign execution changed collection inputs"
    );
    owner
        .control
        .publish(grant.key, evidence(), owner.clock.now());
    assert_eq!(
        owner.control.provider_secret_views(target).len(),
        1,
        "matching execution must still work"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r5_wrong_native_pending_cannot_republish_sandbox_or_release_stop() {
    let (_root, _host, mut owner, create) = prepare("stop-native");
    ready(&mut owner, create.key);
    let (stop, loans) = admit(&mut owner, sandbox(ID, Absent));
    assert_eq!(
        stop.sandbox_facts.unwrap().native_id.as_deref(),
        Some("native-id")
    );
    assert!(!owner.control.has_live_sandbox_named(NAME));
    let actions = owner.control.step(
        crate::exec_core::ControlEvent::AttemptExited(
            crate::exec_core::AttemptExitNotice::for_unit_test(
                stop.key,
                ExecutorOutcome::Unknown {
                    what: "pending".into(),
                    inspection: "required".into(),
                    detail: None,
                },
                AttemptReturns {
                    sandbox_id: loans.sandbox_id,
                    carrier: loans.carrier,
                    bridge: loans.bridge,
                    late_native_id: Some("other-native".into()),
                    cleanup_facts: None,
                },
                AttemptResidue::Unknown,
                None,
            ),
        ),
        owner.clock.now(),
    );
    let now = owner.clock.now();
    let retry = desired(&mut owner, sandbox(ID, Absent), now);
    assert!(
        !actions
            .iter()
            .chain(&retry)
            .any(|a| matches!(a, ControlAction::SpawnAttempt { .. }))
    );
    assert!(!owner.control.has_live_sandbox_named(NAME));
    let retained = owner.control.readiness_known_sandboxes();
    assert_eq!(retained.len(), 1);
    assert!(retained[0].stop_in_progress);
    assert_eq!(
        retained[0].native_id.as_deref(),
        Some("native-id"),
        "wrong native completion displaced Stop identity"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r5_incomplete_ready_leaves_create_recoverable() {
    let (_root, _host, mut owner, create) = prepare("atomic");
    let publish_bridge = |owner: &mut SessionControlLoop| {
        owner.control.publish(
            create.key.clone(),
            PublicationProposal::AdoptStandingService {
                sandbox_id: ID.into(),
                service: StandingServiceRecord {
                    kind: StandingServiceKind::Bridge,
                    incarnation_id: ID.into(),
                    service_id: "bridge".into(),
                },
                bridge: None,
            },
            owner.clock.now(),
        );
    };
    publish_bridge(&mut owner);
    assert!(owner.control.sandbox_facts(ID).is_none());
    assert!(!owner.control.has_live_sandbox_named(NAME));
    // Restore just the missing facts and retry the identical standing handoff with the same key.
    owner.control.publish(
        create.key.clone(),
        PublicationProposal::NewSandboxFacts {
            sandbox_id: ID.into(),
            facts: collection_facts("native-id".into()),
            carrier: None,
        },
        owner.clock.now(),
    );
    publish_bridge(&mut owner);
    let facts = owner.control.sandbox_facts(ID).unwrap();
    assert_eq!(facts.native_id.as_deref(), Some("native-id"));
    assert!(facts.bridge_open && owner.control.has_live_sandbox_named(NAME));
    assert_eq!(facts.standing_services.len(), 1);
}
