//! Tier 1 NanoHost secret slot custody and cross-Sandbox isolation contract tests (RG-B8: A-SBX-19, A-VLT-18).

use super::test_support::slot::{DEPLOYMENT, Fixture, IDENTITY, SECRET_A};
use crate::exec_core::{
    CredentialSlot, SecretBuf, SelectedSecretCredential, SlotSecretWriteMaterial,
    select_usable_credential_secret, write_credential_slot_secret,
};
use std::fs;
use std::sync::Arc;

#[tokio::test]
async fn write_credential_slot_secret_seals_at_delivery_and_cleans_staged_dirs_off_loop() {
    use crate::contract::HostObjectKind;
    use crate::exec_core::ExecutorOutcome;
    use crate::exec_core::{
        AttemptCancelHandle, Clock, EpochCancelToken, ExecCtx, ManualClock, OwnerBudget,
    };
    use crate::exec_core::{AttemptGrant, AttemptId, AttemptKey, AttemptOp, AttemptResidue};
    use crate::exec_core::{AttemptRuntime, AttemptWorkResult, LaneConfig, SpawnOutcome};

    let fixture = Fixture::new();

    // 1. Pre-zeroed SecretBuf fails closed without writing slot files.
    let withdrawn = SecretBuf::from_string(SECRET_A.to_owned());
    withdrawn.zero_now();
    let err = write_credential_slot_secret(
        &fixture.paths,
        CredentialSlot::A,
        SlotSecretWriteMaterial {
            token_id: "tok_withdrawn".to_owned(),
            issuance_generation: 1,
            identity_id: IDENTITY.to_owned(),
            deployment_id: DEPLOYMENT.to_owned(),
            secret: withdrawn,
        },
        None,
    )
    .err()
    .expect("zeroed secret must be refused");
    assert!(err.message.contains("zeroed"));
    assert!(!fixture.paths.slot_a_secret.exists());

    // 2. Invalid secret fails before sealing and leaves no files.
    let invalid = SecretBuf::from_string("not-okt-prefix".to_owned());
    let invalid_view = invalid.revocable_view();
    let invalid_obs = invalid.wipe_observer();
    assert!(
        write_credential_slot_secret(
            &fixture.paths,
            CredentialSlot::A,
            SlotSecretWriteMaterial {
                token_id: "tok_bad".to_owned(),
                issuance_generation: 1,
                identity_id: IDENTITY.to_owned(),
                deployment_id: DEPLOYMENT.to_owned(),
                secret: invalid,
            },
            None,
        )
        .is_err()
    );
    assert!(
        !invalid_view.is_sealed(),
        "invalid secret must not be sealed"
    );
    assert!(
        invalid_obs.is_wiped(),
        "dropped invalid secret must be zeroed"
    );

    // 3. Valid SecretBuf seals at delivery and schedules StagedTempDirs off-loop via AttemptRuntime.
    let (runtime, mut done_rx, _reaper_rx) = AttemptRuntime::new(LaneConfig::new(2, 1));
    let clock = Arc::new(ManualClock::new(0));
    let budget = OwnerBudget::new(5_000, None, None);
    let admitted_at = clock.now();
    let deadline_at = budget.deadline_from(admitted_at);
    let attempt_id = AttemptId::for_test(55);
    let grant = AttemptGrant::for_unit_test(
        AttemptKey::new("slot-write-obj", attempt_id),
        HostObjectKind::Transfer,
        AttemptOp::StartObject,
        serde_json::json!({}),
        budget,
        admitted_at,
        deadline_at,
        ExecCtx::bind_deadline(
            attempt_id,
            deadline_at,
            clock,
            AttemptCancelHandle::new(),
            EpochCancelToken::new(),
        ),
        None,
    );

    let paths = fixture.paths.clone();
    let secret = SecretBuf::from_string(SECRET_A.to_owned());
    let observer = secret.wipe_observer();
    let view = secret.revocable_view();
    let outcome = runtime.spawn(
        grant,
        crate::exec_core::test_points::empty_loans_for_test(),
        move |_grant, _loans, handle| async move {
            let tickets = write_credential_slot_secret(
                &paths,
                CredentialSlot::A,
                SlotSecretWriteMaterial {
                    token_id: "tok_offloop".to_owned(),
                    issuance_generation: 4,
                    identity_id: IDENTITY.to_owned(),
                    deployment_id: DEPLOYMENT.to_owned(),
                    secret,
                },
                Some(&handle),
            )
            .expect("write_credential_slot_secret off-loop");
            assert_eq!(
                tickets.len(),
                2,
                "both staged dirs scheduled as cleanup stages"
            );
            for ticket in tickets {
                drop(ticket);
            }
            AttemptWorkResult::simple(
                ExecutorOutcome::Succeeded {
                    result: serde_json::json!({}),
                },
                AttemptResidue::None,
            )
        },
    );
    assert!(matches!(outcome, SpawnOutcome::Registered { .. }));

    let notice = done_rx
        .recv()
        .await
        .expect("AttemptExited emitted after off-loop staged dir cleanup");
    assert_eq!(notice.key().attempt_id.as_u64(), 55);
    assert!(view.is_sealed(), "delivered secret must be sealed");
    assert!(observer.is_wiped(), "delivered secret buffer must be wiped");

    // Verify no leftover .slot-stage-* directories remain under fixture.root.
    let leftover_stages: Vec<_> = fs::read_dir(&fixture.root)
        .unwrap()
        .filter_map(Result::ok)
        .filter(|e| e.file_name().to_string_lossy().contains("slot-stage"))
        .collect();
    assert!(
        leftover_stages.is_empty(),
        "all StagedTempDirs must be removed before AttemptExited: {leftover_stages:?}"
    );

    // Verify installed slot is selectable.
    let selected = select_usable_credential_secret(&fixture.paths, &fixture.context);
    match selected {
        SelectedSecretCredential::Usable {
            slot,
            token_id,
            issuance_generation,
            secret,
        } => {
            assert_eq!(slot, CredentialSlot::A);
            assert_eq!(token_id, "tok_offloop");
            assert_eq!(issuance_generation, 4);
            assert!(secret.equals_utf8(SECRET_A).unwrap());
        }
        SelectedSecretCredential::Empty => panic!("expected installed slot to be usable"),
    }
}

#[tokio::test]
async fn refuse_provider_material_for_wrong_sandbox_and_wipe_it() {
    use crate::boundary_tests::test_support::session_fixture::{
        admit, collection_facts, resident, sandbox, test_session,
    };
    use crate::contract::{HostDesiredObject, HostObjectKind, HostObjectWant::Run};
    use crate::epoch_runtime::EpochCoordinator;
    use crate::exec_core::{Clock, PublicationDecision, PublicationProposal, ReceiptStore};
    use serde_json::json;

    let root =
        crate::boundary_tests::session_test_peer::FixtureRoot(std::env::temp_dir().join(format!(
            "nanohost-rg-b8-provider-iso-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        )));
    fs::create_dir_all(&root.0).unwrap();
    let (host, _) = EpochCoordinator::collection_fixture(&root.0);
    let inputs = crate::tests::loopback_session_inputs(&root.0, "http://127.0.0.1:1");
    let store = ReceiptStore::open(
        &root.0.join("receipts"),
        &root.0.join("unused-receipt-volume-root"),
        &inputs.rebuild_marker,
        &inputs.selection_context,
        host.physical_epoch(),
    )
    .unwrap();
    let mut s = test_session(&host, store);
    let id = EpochCoordinator::COLLECTION_FIXTURE_ID;
    resident(&mut s, "native-a".into());
    let other = "sbxi_00000000-0000-7000-8000-000000000002";
    let (create, _) = admit(&mut s, sandbox(other, Run));
    let mut facts = collection_facts("native-b".into());
    facts.incarnation_id = other.into();
    facts.sandbox_id = other.into();
    facts.sandbox_binding_ref = format!("binding-{other}");
    facts.sandbox_integration_binding_ref = other.into();
    facts.storage.storage_ref = "storage-two".into();
    assert_eq!(
        s.control.publish(
            create.key.clone(),
            PublicationProposal::NewSandboxFacts {
                sandbox_id: other.into(),
                facts,
                carrier: None
            },
            s.clock.now()
        ),
        PublicationDecision::Accepted
    );
    assert_eq!(
        s.control.publish(
            create.key,
            PublicationProposal::TransitionRunning {
                facts: json!({"state":"created"})
            },
            s.clock.now()
        ),
        PublicationDecision::Accepted
    );
    let transfer = HostDesiredObject {
        id: "tr_rg_b8_cross_sandbox".into(),
        kind: HostObjectKind::Transfer,
        want: Run,
        spec: json!({
            "operation": "import", "incarnationId": id, "sandboxId": id,
            "attachmentGeneration": 1, "slot": "runtime-credential",
            "relativePath": "private/input", "entryKind": "file",
            "credentialSlot": true, "hasProviderBinding": true
        }),
    };
    let (import, _) = admit(&mut s, transfer);
    assert_eq!(import.sandbox_facts.unwrap().sandbox_id, id);
    let material = SecretBuf::new(vec![1]);
    let observer = material.wipe_observer();
    let decision = s.control.publish(
        import.key,
        PublicationProposal::NewProviderMaterial {
            sandbox_id: other.into(),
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
            material: crate::exec_core::DeferredSecret::from_secret_for_test(material),
        },
        s.clock.now(),
    );
    assert!(
        matches!(decision, PublicationDecision::Revoked(_)),
        "{decision:?}"
    );
    assert!(observer.is_revoked());
    assert!(s.control.provider_secret_views(other).is_empty());
    for action in s.control.drain_off_loop_cleanup() {
        if let crate::exec_core::ControlAction::ScrubProviderMaterial { buffers } = action {
            for buf in buffers {
                buf.scrub_now();
            }
        }
    }
    assert!(observer.is_wiped());
}
