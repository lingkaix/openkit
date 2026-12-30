//! What Core sends to a Host, given to the checks that the Host makes before an effect.

use std::path::PathBuf;
use std::process::Command;

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::contract::{
    Contract, HostDesiredSet, HostImageObjectSpec, HostObjectKind, HostSandboxObjectSpec,
};
use crate::workers::{
    EMPTY_BUILD_CONTEXT_DIGEST, EMPTY_BUILD_CONTEXT_REF, canonical_create_input,
    parse_sandbox_environment, parse_storage_attachment, storage_targets_allowed,
};

/// Every command that Core can send. The built Core makes them with the code that it sends them with.
fn commands_of_core() -> HostDesiredSet {
    let built_core = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../nanocore/dist/index.js");
    assert!(
        built_core.is_file(),
        "Core is not built; run `pnpm exec turbo run build --filter=@openkit/nanocore...`"
    );
    let script = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../nanocore/src/test-support/host-commands.mjs");
    let run = Command::new("node").arg(script).output().unwrap();
    assert!(
        run.status.success(),
        "{}",
        String::from_utf8_lossy(&run.stderr)
    );
    serde_json::from_slice(&run.stdout).unwrap()
}

/// The first check of each command, before the Host starts its work.
fn admit(kind: HostObjectKind, spec: &Value) -> Result<(), &'static str> {
    match kind {
        HostObjectKind::Image => Contract::parse_image_spec(spec).map(drop),
        HostObjectKind::Sandbox => Contract::parse_sandbox_spec(spec).map(drop),
        HostObjectKind::Storage => Contract::parse_storage_spec(spec).map(drop),
        HostObjectKind::Transfer => Contract::parse_transfer_spec(spec).map(drop),
    }
}

/// The checks of a Sandbox command before its Sandbox is created.
fn check_create(spec: &HostSandboxObjectSpec) {
    let input = canonical_create_input(spec);
    assert_eq!(
        crate::exec_core::ReceiptStore::create_request_id(&input).as_ref(),
        Some(&spec.create_request_id)
    );
    assert!(Contract::is_incarnation(&spec.incarnation_id));
    assert!(Contract::command_address(&input).is_some());
    parse_sandbox_environment(input.get("environment")).unwrap();
    Contract::parse_bindings(input.get("credentialBindings")).unwrap();
    let policy = Contract::render_sandbox_policy(&spec.policy_intent).unwrap();
    let storage = parse_storage_attachment(input.get("storage")).unwrap();
    assert!(storage_targets_allowed(&policy, &storage));
}

#[test]
fn what_core_sends_is_what_the_host_accepts() {
    for object in commands_of_core().objects {
        let (id, kind) = (&object.id, object.kind);
        assert_eq!(admit(kind, &object.spec), Ok(()), "{id}: {}", object.spec);
        let mut unknown = object.spec.clone();
        unknown["futureAuthority"] = json!(true);
        assert!(admit(kind, &unknown).is_err(), "{id} with an unknown field");

        if kind == HostObjectKind::Sandbox {
            check_create(&Contract::parse_sandbox_spec(&object.spec).unwrap());
        }
        if let Ok(HostImageObjectSpec::Build {
            context_ref,
            context_digest,
            arguments,
            arguments_digest,
            ..
        }) = Contract::parse_image_spec(&object.spec)
        {
            assert_eq!(context_ref, EMPTY_BUILD_CONTEXT_REF);
            assert_eq!(context_digest, EMPTY_BUILD_CONTEXT_DIGEST);
            let bytes = serde_json::to_vec(&arguments).unwrap();
            assert_eq!(
                arguments_digest,
                format!("sha256:{:x}", Sha256::digest(bytes))
            );
        }
    }
}

/// Core and NanoHost compare JSON by its bytes. Core checks the same vectors in
/// `nanohost-effect-identity.test.ts`.
#[test]
fn canonical_json_matches_the_bytes_of_core() {
    let vectors: Value =
        serde_json::from_str(include_str!("../canonical-json-vectors.json")).unwrap();
    for vector in vectors.as_array().unwrap() {
        assert_eq!(
            Contract::canonical_json_string(&vector["value"]),
            vector["bytes"].as_str().unwrap()
        );
    }
}

/// Frozen pre-change Sandbox spec (with `createInput.credentialBindings`) parses identically,
/// yields byte-for-byte identical canonical `createInput` and `createRequestId`, requires
/// `createInput`, and refuses each of the ten removed wire fields.
#[test]
fn sandbox_and_collect_specs_reject_removed_fields_and_preserve_prechange_create_digest() {
    let expected_create_request_id =
        "f46d7e141569593e7f4e44b9d26700888e73e4d43739a6979ea99fb15302f2b6";
    let expected_create_input_canonical = r#"{"backendSessionId":"sbxi_00000000-0000-7000-8000-000000000001","credentialBindings":[{"access":"read-only","declarationId":"registry","material":{"format":"utf8","referenceId":"vault_00000000-0000-7000-8000-000000000001","version":1},"planId":"plan-1","receiptId":"receipt-1","requiredProtection":{"ephemeral":true,"excludedFromCapture":true,"excludedFromExport":true,"outsideRetainedStorage":true},"target":{"kind":"file","path":"/sandbox/.registry/token"}}],"imageDigest":"sha256:6105d6cc76af400325e94d588ce511be5bfdbb73b437dc51eca43917d7a43e3d","incarnationId":"sbxi_00000000-0000-7000-8000-000000000001","leaseId":"attempt_00000000-0000-7000-8000-000000000001","packageSnapshotId":"aepsnap_host-commands","policyIntent":{"additionalFilesystemGrants":[{"access":"read-only","path":"/openkit/sessions"},{"access":"read-write","path":"/workspace/worktrees/wsl_1"}],"additionalNetworkEndpoints":[]},"sandboxId":"sbxi_00000000-0000-7000-8000-000000000001","storage":{"attachmentGeneration":1,"layoutDigest":"sha256:1dc5ae5b68174891b6aa9850aa05ee0d9ae8a20468d9517259951a2dd9e9c0f0","scopeDigest":"sha256:5f161c9149882e0e10124bc5dd5c11f0fbe8ec452edd52bcec76b01e9252cb33","storageRef":"wst_00000000-0000-7000-8000-000000000001","targets":[{"target":"/openkit/threads","volumeRef":"wsv_00000000000000000000000000000001"},{"target":"/sandbox","volumeRef":"wsv_00000000000000000000000000000002"},{"target":"/workspace","volumeRef":"wsv_00000000000000000000000000000003"}]}}"#;
    let create_input: Value = serde_json::from_str(expected_create_input_canonical).unwrap();
    let spec_json = json!({
        "incarnationId": "sbxi_00000000-0000-7000-8000-000000000001",
        "sandboxId": "sbxi_00000000-0000-7000-8000-000000000001",
        "attemptId": "attempt_00000000-0000-7000-8000-000000000001",
        "leaseId": "attempt_00000000-0000-7000-8000-000000000001",
        "packageSnapshotId": "aepsnap_host-commands",
        "backendSessionId": "sbxi_00000000-0000-7000-8000-000000000001",
        "originPhysicalEpoch": "hepoch_00000000-0000-7000-8000-000000000001",
        "createRequestId": expected_create_request_id,
        "deleteRequestId": "2222222222222222222222222222222222222222222222222222222222222222",
        "imageDigest": "sha256:6105d6cc76af400325e94d588ce511be5bfdbb73b437dc51eca43917d7a43e3d",
        "sandboxBindingRef": "binding-1",
        "sandboxIntegrationBindingRef": "integration-1",
        "policyIntent": create_input["policyIntent"].clone(),
        "storage": create_input["storage"].clone(),
        "createInput": create_input,
    });

    let parsed = Contract::parse_sandbox_spec(&spec_json).expect("pre-change spec must parse");
    let canonical = canonical_create_input(&parsed);
    assert_eq!(
        Contract::canonical_json_string(&canonical),
        expected_create_input_canonical
    );
    assert_eq!(
        crate::exec_core::ReceiptStore::create_request_id(&canonical).as_deref(),
        Some(expected_create_request_id)
    );
    Contract::parse_bindings(canonical.get("credentialBindings"))
        .expect("createInput.credentialBindings stays valid");

    let mut missing_create_input = spec_json.clone();
    missing_create_input
        .as_object_mut()
        .unwrap()
        .remove("createInput");
    assert!(Contract::parse_sandbox_spec(&missing_create_input).is_err());

    let mut non_object_create_input = spec_json.clone();
    non_object_create_input["createInput"] = json!([]);
    assert!(Contract::parse_sandbox_spec(&non_object_create_input).is_err());

    for (field, value) in [
        ("credentialBindings", json!([])),
        ("environment", json!({})),
    ] {
        let mut with_removed = spec_json.clone();
        with_removed[field] = value;
        assert!(
            Contract::parse_sandbox_spec(&with_removed).is_err(),
            "top-level {field} must be refused"
        );
    }
    for (field, value) in [
        ("ownerUid", json!(1000)),
        ("ownerGid", json!(1000)),
        ("workingDirectory", json!("/workspace")),
        ("platformOs", json!("linux")),
        ("platformArchitecture", json!("x86_64")),
        ("layoutFamily", json!("openkit-worker")),
        ("layoutVersion", json!("1")),
    ] {
        let mut with_removed = spec_json.clone();
        with_removed["storage"][field] = value;
        assert!(
            Contract::parse_sandbox_spec(&with_removed).is_err(),
            "storage.{field} must be refused"
        );
    }

    let collect_with_extra = json!({
        "operation": "collect",
        "incarnationId": "sbxi_00000000-0000-7000-8000-000000000001",
        "sandboxId": "sbxi_00000000-0000-7000-8000-000000000001",
        "mode": "baseline",
        "storageRef": "wst_00000000-0000-7000-8000-000000000001",
        "scopeDigest": "sha256:5f161c9149882e0e10124bc5dd5c11f0fbe8ec452edd52bcec76b01e9252cb33",
        "attachmentGeneration": 1,
        "workSlot": "wsl_1",
        "collectionId": "baseline",
        "acceptedBase": null,
        "lastCaptured": null,
        "hasCredentialChecks": false,
        "attemptNonce": "attempt_00000000-0000-7000-8000-000000000001",
        "extraCommand": { "legacy": true },
    });
    assert!(Contract::parse_transfer_spec(&collect_with_extra).is_err());
}
