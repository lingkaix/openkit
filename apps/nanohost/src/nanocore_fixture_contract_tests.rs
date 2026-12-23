//! Cross-layer Core fixture contract verification (moved to crate root per U10 R6).

use bytes::Bytes;
use http::Response;
use sha2::{Digest, Sha256};

use crate::contract::RuntimeEffectKind;
use crate::session::{RawImportEntry, fetch_transfer_import_bytes};

const TEST_PHYSICAL_EPOCH: &str = "hepoch_019af584-0000-7abc-8123-456789abcdef";
const FILE_CONTENT_TYPE: &str = "application/octet-stream";
const REQUEST_ID_HEADER: &str = "x-openkit-request-id";
const SLOT_HEADER: &str = "x-openkit-slot";
const RELATIVE_PATH_HEADER: &str = "x-openkit-relative-path";
const ENTRY_KIND_HEADER: &str = "x-openkit-entry-kind";
const IMPORT_INCARNATION_HEADER: &str = "x-openkit-incarnation-id";
const IMPORT_ATTACHMENT_GENERATION_HEADER: &str = "x-openkit-attachment-generation";
const EXECUTABLE_HEADER: &str = "x-openkit-executable";
const SHA256_HEADER: &str = "x-openkit-sha256";
const BYTE_LENGTH_HEADER: &str = "x-openkit-byte-length";

async fn import_fixture_bytes(command: serde_json::Value) -> RawImportEntry {
    let id = command["requestId"].as_str().unwrap().to_owned();
    let (client_io, server_io) = tokio::io::duplex(65536);
    let server = tokio::spawn(async move {
        let mut connection = h2::server::handshake(server_io).await.unwrap();
        let (request, mut respond) = connection.accept().await.unwrap().unwrap();
        assert_eq!(
            request.uri().path(),
            "/api/nanohost/transport/objects/bytes/import"
        );
        let mut stream = request.into_body();
        let input =
            crate::boundary_tests::test_support::session_fixture::read_session_fixture_body(
                &mut connection,
                &mut stream,
                false,
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&input).unwrap(),
            serde_json::json!({"objectId":command["requestId"]})
        );
        let body = match command["entryKind"].as_str().unwrap() {
            "directory" => Vec::new(),
            "file" => command["body"]["hex"]
                .as_str()
                .unwrap()
                .as_bytes()
                .as_chunks::<2>()
                .0
                .iter()
                .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap())
                .collect(),
            _ => panic!("invalid import entry kind"),
        };
        let mut headers = Response::builder()
            .status(200)
            .header("content-type", FILE_CONTENT_TYPE)
            .header(
                "x-openkit-object-id",
                command["requestId"].as_str().unwrap(),
            )
            .header("content-length", body.len().to_string())
            .header(REQUEST_ID_HEADER, command["requestId"].as_str().unwrap())
            .header(
                IMPORT_INCARNATION_HEADER,
                command["incarnationId"].as_str().unwrap(),
            )
            .header(
                IMPORT_ATTACHMENT_GENERATION_HEADER,
                command["attachmentGeneration"]
                    .as_u64()
                    .unwrap()
                    .to_string(),
            )
            .header(SLOT_HEADER, command["slot"].as_str().unwrap())
            .header(
                RELATIVE_PATH_HEADER,
                command["relativePath"].as_str().unwrap(),
            )
            .header(ENTRY_KIND_HEADER, command["entryKind"].as_str().unwrap());
        if command["entryKind"] == "file" {
            headers = headers
                .header(
                    EXECUTABLE_HEADER,
                    command["executable"].as_bool().unwrap().to_string(),
                )
                .header(SHA256_HEADER, command["sha256"].as_str().unwrap())
                .header(BYTE_LENGTH_HEADER, body.len().to_string());
        }
        respond
            .send_response(headers.body(()).unwrap(), false)
            .unwrap()
            .send_data(Bytes::from(body), true)
            .unwrap();
        assert!(connection.accept().await.transpose().unwrap().is_none());
    });
    let (mut sender, driver) = h2::client::handshake(client_io).await.unwrap();
    let driver = tokio::spawn(driver);
    let (entry, binding) = fetch_transfer_import_bytes(
        "http://nanocore.test",
        &mut sender,
        &id,
        std::env::temp_dir().as_path(),
        true,
    )
    .await
    .unwrap();
    assert!(binding.is_none());
    drop(sender);
    server.await.unwrap();
    driver.await.unwrap().unwrap();
    entry
}

/// The archived Core fixture supplies domain inputs, not a current transport
/// envelope. Project the four current object kinds and exercise their parsers.
#[tokio::test]
async fn core_produced_inputs_reject_unknown_object_authority_fields() {
    use crate::contract::{
        parse_image_spec, parse_sandbox_spec, parse_storage_spec, parse_transfer_spec,
    };
    use serde_json::{Value, json};
    let fixtures: Value =
        serde_json::from_str(include_str!("core-effect-command-fixture.json")).unwrap();
    let original = |op: &str| {
        &fixtures
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["kind"] == op)
            .unwrap()["command"]
    };
    let open = original("bridge.open");
    for fixture in fixtures.as_array().unwrap() {
        let operation = fixture["kind"].as_str().unwrap();
        let kind = RuntimeEffectKind::parse(operation).unwrap();
        let mut hydrated = fixture["command"].clone();
        let request_id = hydrated["requestId"].as_str().unwrap().to_owned();
        let mut spec = hydrated.clone();
        let map = spec.as_object_mut().unwrap();
        map.remove("requestId");
        let mut file_data = None;
        let parse: fn(&Value) -> bool = match operation {
            "image.acquire" | "image.build" | "image.inspect" => {
                for key in ["leaseId", "backendSessionId", "packageSnapshotId"] {
                    map.remove(key);
                }
                spec["operation"] = json!(operation.strip_prefix("image.").unwrap());
                if operation == "image.build" {
                    let dockerfile = fixture["input"]["dockerfile"].as_str().unwrap();
                    assert_eq!(spec["dockerfileByteLength"], dockerfile.len());
                    assert_eq!(
                        spec["dockerfileDigest"],
                        format!("sha256:{:x}", Sha256::digest(dockerfile.as_bytes()))
                    );
                    hydrated["dockerfile"] = json!(dockerfile);
                }
                |value| parse_image_spec(value).is_ok()
            }
            "sandbox.create" => {
                spec["createInput"] = spec.clone();
                spec["createRequestId"] = json!(request_id);
                spec["deleteRequestId"] = original("sandbox.delete")["requestId"].clone();
                spec["originPhysicalEpoch"] = json!(TEST_PHYSICAL_EPOCH);
                spec["attemptId"] = hydrated["leaseId"].clone();
                spec["bridgeOpenRequestId"] = open["requestId"].clone();
                spec["bridgeCloseRequestId"] = original("bridge.close")["requestId"].clone();
                for field in ["sandboxBindingRef", "sandboxIntegrationBindingRef"] {
                    spec[field] = open[field].clone();
                }
                let decoded = parse_sandbox_spec(&spec).unwrap();
                assert_eq!(
                    json!(decoded.credential_bindings),
                    hydrated["credentialBindings"]
                );
                assert_eq!(decoded.incarnation_id, open["incarnationId"]);
                for field in [
                    "sandboxBindingRef",
                    "sandboxIntegrationBindingRef",
                    "originPhysicalEpoch",
                ] {
                    let mut missing = spec.clone();
                    missing.as_object_mut().unwrap().remove(field);
                    assert!(parse_sandbox_spec(&missing).is_err(), "missing {field}");
                }
                |value| parse_sandbox_spec(value).is_ok()
            }
            "sandbox.delete" | "bridge.open" | "bridge.close" => {
                assert_eq!(
                    spec["incarnationId"],
                    original("sandbox.create")["incarnationId"]
                );
                // These are no longer distinct objects. The lifecycle identity
                // checks below still apply to the corresponding owner inputs.
                |value| parse_sandbox_spec(value).is_ok()
            }
            "storage.inspect" | "storage.purge" => {
                spec["operation"] = json!(operation.strip_prefix("storage.").unwrap());
                |value| parse_storage_spec(value).is_ok()
            }
            "reference.import" => {
                map.remove("body");
                spec["operation"] = json!("import");
                file_data = Some(import_fixture_bytes(hydrated.clone()).await);
                |value| parse_transfer_spec(value).is_ok()
            }
            "file.export" => {
                spec["operation"] = json!("export");
                spec["incarnationId"] = hydrated["sandboxId"].clone();
                spec["purpose"] = json!("terminal");
                |value| parse_transfer_spec(value).is_ok()
            }
            "workspace.collect" => {
                let checks = map.remove("checkValues").unwrap();
                let previous = map.remove("previousHead").unwrap();
                spec["operation"] = json!("collect");
                spec["incarnationId"] = hydrated["sandboxId"].clone();
                spec["lastCaptured"] = previous;
                spec["hasCredentialChecks"] =
                    json!(checks.as_array().is_some_and(|items| !items.is_empty()));
                spec["attemptNonce"] = json!(request_id);
                |value| parse_transfer_spec(value).is_ok()
            }
            _ => panic!("unexpected fixture operation {operation}"),
        };
        let standalone = !matches!(operation, "sandbox.delete" | "bridge.open" | "bridge.close");
        assert_eq!(
            parse(&spec),
            standalone,
            "unexpected parser result: {operation}"
        );
        spec["futureAuthority"] = json!(true);
        assert!(!parse(&spec), "{operation} admitted unknown authority");
        let input = &hydrated;
        let text = |key: &str| input[key].as_str().unwrap();
        match kind {
            RuntimeEffectKind::CreateSandbox => {
                let policy = crate::contract::render_sandbox_policy(&input["policyIntent"])
                    .expect("Core-produced sandbox policy must parse for execution");
                let endpoint = &policy.network_policies["scoped_package_read"].endpoints[0];
                assert!(endpoint.allow_encoded_slash);
                assert_eq!(
                    endpoint.access,
                    openshell_sdk::raw::proto::NetworkAccessPreset::ReadOnly as i32
                );
                assert_eq!(endpoint.protocol, "rest");
                assert_eq!(
                    endpoint.enforcement,
                    openshell_sdk::raw::proto::NetworkEnforcementMode::Enforce as i32
                );
                assert_eq!(endpoint.host, "packages.example.com");
                assert_eq!(endpoint.port, 443);
                assert!(endpoint.rules.is_empty());
                let storage = crate::parse_storage_attachment(input.get("storage"))
                    .expect("Core-produced storage must parse for execution");
                crate::parse_sandbox_environment(input.get("environment"))
                    .expect("Core-produced environment must parse for execution");
                assert!(crate::workers::storage_targets_allowed(&policy, &storage));
                crate::epoch_runtime::LifecycleEffectRequest::new(
                    &request_id,
                    text("leaseId"),
                    text("sandboxId"),
                    crate::epoch_runtime::LifecycleEffectKind::CreateSandbox,
                )
                .validate()
                .unwrap();
            }
            RuntimeEffectKind::DeleteSandbox | RuntimeEffectKind::CloseBridge => {
                crate::epoch_runtime::LifecycleEffectRequest::new(
                    &request_id,
                    text("leaseId"),
                    text("sandboxId"),
                    if kind == RuntimeEffectKind::DeleteSandbox {
                        crate::epoch_runtime::LifecycleEffectKind::DeleteSandbox
                    } else {
                        crate::epoch_runtime::LifecycleEffectKind::CloseBridge
                    },
                )
                .validate()
                .unwrap();
            }
            RuntimeEffectKind::OpenBridge => {
                // Sandbox identity comes from the admitted create, never bridge carriage.
                let sandbox = fixtures
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|item| item["kind"] == "sandbox.create")
                    .unwrap()["command"]["sandboxId"]
                    .as_str()
                    .unwrap()
                    .to_string();
                crate::epoch_runtime::WorkerBootstrapRequest {
                    request_id: request_id.clone(),
                    sandbox_id: sandbox,
                    sandbox_integration_binding_ref: text("sandboxIntegrationBindingRef")
                        .to_string(),
                    sandbox_binding_ref: text("sandboxBindingRef").to_string(),
                }
                .validate()
                .unwrap();
            }
            RuntimeEffectKind::AcquireImage => {
                crate::workers::ImageEffectRequest::reference(&request_id, text("imageReference"))
                    .validate()
                    .unwrap();
            }
            RuntimeEffectKind::BuildImage => {
                crate::workers::ImageEffectRequest::build(
                    &request_id,
                    text("contextDigest"),
                    text("dockerfileDigest"),
                    text("argumentsDigest"),
                )
                .validate()
                .unwrap();
                let definition = crate::workers::BuildDefinition {
                    context_ref: text("contextRef").into(),
                    context_digest: text("contextDigest").into(),
                    dockerfile: text("dockerfile").into(),
                    arguments: input["arguments"]
                        .as_object()
                        .unwrap()
                        .iter()
                        .map(|(key, value)| (key.clone(), value.as_str().unwrap().into()))
                        .collect(),
                    egress_grants: input["egress"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|grant| {
                            format!(
                                "{}:{}",
                                grant["host"].as_str().unwrap(),
                                u16::try_from(grant["port"].as_u64().unwrap()).unwrap()
                            )
                        })
                        .collect(),
                    time_limit: std::time::Duration::from_secs(
                        input["timeLimitSeconds"].as_u64().unwrap(),
                    ),
                    output_limit_bytes: input["outputLimitBytes"].as_u64().unwrap(),
                    layer_limit: u32::try_from(input["layerLimit"].as_u64().unwrap()).unwrap(),
                };
                crate::workers::BuildPlan::validate(
                    definition,
                    &std::collections::BTreeSet::from(["docker.io".into()]),
                    std::path::Path::new("/run/openkit/pin/docker.sock"),
                    std::path::Path::new("/var/lib/openkit/pin/build"),
                )
                .unwrap();
            }
            RuntimeEffectKind::InspectImage => {
                crate::contract::validate_digest(text("imageDigest")).unwrap();
            }
            RuntimeEffectKind::InspectStorage | RuntimeEffectKind::PurgeStorage => {
                crate::contract::validate_opaque_ref(text("storageRef")).unwrap();
                assert!(
                    input["attachmentGeneration"]
                        .as_u64()
                        .is_some_and(|value| value > 0 && value <= 9_007_199_254_740_991)
                );
            }
            RuntimeEffectKind::ExportFile | RuntimeEffectKind::ImportReference => {
                let (sandbox_id, slot, path, sha256, byte_length, presence, file_kind) =
                    if let Some(raw) = &file_data {
                        let (sha256, byte_length, file_kind) = match &raw.entry {
                            crate::exec_core::ImportEntry::File { executable, file } => (
                                file.digest().to_string(),
                                file.length(),
                                crate::epoch_runtime::FileEffectKind::ImportReference {
                                    executable: *executable,
                                },
                            ),
                            crate::exec_core::ImportEntry::Directory => (
                                String::new(),
                                0,
                                crate::epoch_runtime::FileEffectKind::ImportDirectory,
                            ),
                        };
                        (
                            fixture["command"]["sandboxId"]
                                .as_str()
                                .unwrap()
                                .to_string(),
                            raw.slot.clone(),
                            raw.relative_path.clone(),
                            sha256,
                            byte_length,
                            crate::epoch_runtime::FileEffectPresence::Required,
                            file_kind,
                        )
                    } else {
                        assert_eq!(input["finalStatusAccepted"], true);
                        assert_eq!(input["terminalBarrierProved"], true);
                        (
                            text("sandboxId").into(),
                            text("slot").into(),
                            text("relativePath").into(),
                            String::new(),
                            input["maxByteLength"].as_u64().unwrap(),
                            match text("presence") {
                                "required" => crate::epoch_runtime::FileEffectPresence::Required,
                                "optional" => crate::epoch_runtime::FileEffectPresence::Optional,
                                _ => panic!("invalid file presence"),
                            },
                            crate::epoch_runtime::FileEffectKind::ExportFile,
                        )
                    };
                crate::epoch_runtime::FileEffectRequest {
                    artifact_submission: false,
                    request_id: request_id.clone(),
                    sandbox_id,
                    slot,
                    relative_path: path,
                    sha256,
                    byte_length,
                    presence,
                    kind: file_kind,
                }
                .validate()
                .unwrap();
            }
            RuntimeEffectKind::CollectWorkspace => {
                crate::durable_store::validate_collect_command(&serde_json::to_vec(input).unwrap())
                    .unwrap();
            }
        }
    }
}

/// Core and NanoHost compare JSON by its bytes. Core checks the same vectors in
/// `nanohost-effect-identity.test.ts`.
#[test]
fn canonical_json_matches_the_bytes_of_core() {
    let vectors: serde_json::Value =
        serde_json::from_str(include_str!("canonical-json-vectors.json")).unwrap();
    for vector in vectors.as_array().unwrap() {
        assert_eq!(
            crate::contract::canonical_json_string(&vector["value"]),
            vector["bytes"].as_str().unwrap()
        );
    }
}
