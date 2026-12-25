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
    let script = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../nanocore/dist/test-support/host-commands.js");
    assert!(
        script.is_file(),
        "Core is not built; run `pnpm exec turbo run build --filter=@openkit/nanocore...`"
    );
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
