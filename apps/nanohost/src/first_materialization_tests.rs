//! First-materialization witnesses for the composed Create route (A2 C1 receiver + B4S attach guard).
//!
//! Every test sends a complete Core `sandbox.create` command through the real `execute_effect_command`,
//! with the real SDK client connected to the fixture Gateway peer. Retained state comes only from the
//! real route and the real release owner. The deciding observers are the write events under the
//! Volume root during the call, the final byte tree, and the RPC methods that reached the Gateway peer.

use super::*;
use crate::epoch_coordinator::SANDBOX_CREATE_PRE_MUTATION_STORAGE_REFUSAL;

/// A ref with no association in the collection fixture.
const FRESH_REF: &str = "wst_019af584-7777-7abc-8123-456789abcdef";
const REQUEST_ID: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER_INCARNATION: &str = "sbxi_019af584-8888-7abc-8123-456789abcdef";
/// Independent spec-57 vector for `OTHER_INCARNATION`: SHA-256 of the domain tag and identity,
/// first 80 bits, RFC 4648 base32 in lower case. The same method gives `ADDRESS` for the original.
const OTHER_ADDRESS: &str = "nh-qh3fwioyrbxtkee2";

/// Core's nameless Create payload P for `storage_ref` at `generation`.
fn payload(storage_ref: &str, generation: u64) -> serde_json::Value {
    let layout = stored_layout();
    serde_json::json!({
        "backendSessionId": "nh-0123456789abcdef-0123456789abcdef",
        "packageSnapshotId": "original-package",
        "leaseId": "attempt_019af584-1234-7abc-8123-456789abcdef",
        "imageDigest": format!("sha256:{}", "a".repeat(64)),
        "credentialBindings": [], "environment": {},
        "policyIntent": {"additionalFilesystemGrants": [], "additionalNetworkEndpoints": []},
        "storage": {
            "storageRef": storage_ref, "scopeDigest": format!("sha256:{}", "b".repeat(64)),
            "attachmentGeneration": generation, "layoutDigest": layout.layout_digest(),
            "targets": [{"target": "/workspace", "volumeRef": format!("{storage_ref}-volume")}],
        },
    })
}

/// The original placement for P: its operation and digest, the live Gateway principal and the current Epoch.
fn original_record(
    coordinator: &EpochCoordinator,
    tls: &ProviderTlsFixture,
    p: &serde_json::Value,
    storage_ref: &str,
    generation: u64,
) -> serde_json::Value {
    // The keys are ASCII and the numbers are safe integers, so these bytes equal Core's canonical payload.
    let digest = format!(
        "sha256:{:x}",
        Sha256::digest(serde_json::to_vec(p).unwrap())
    );
    let mut record = origin_storage_record(coordinator.physical_epoch(), storage_ref, generation);
    record["createPayloadDigest"] = digest.into();
    record["createOperationId"] = REQUEST_ID.into();
    record["providerGatewayRef"] = tls.gateway_ref.clone().into();
    record["createPrincipalRef"] = tls.principal_ref.clone().into();
    record["createDeadline"] = "2099-01-01T00:00:00Z".into();
    record
}

/// Connects the real SDK client to a Gateway peer that owns `original`; seeding reads a fixed image archive.
async fn bind_gateway(
    coordinator: &mut EpochCoordinator,
    tls: &ProviderTlsFixture,
    original: &serde_json::Value,
) -> CreateGatewayFixture {
    let receiver = tls
        .receiver("incarnation-owned", Some(original.clone()))
        .await;
    let mut client = tls.provider("default");
    tls.connect(&mut client, &receiver).await.unwrap();
    client.provider_readiness().await.unwrap();
    coordinator.fixture_bound_gateway(client);
    coordinator.fixture_storage_layout = Some(stored_layout());
    crate::persistent_volume::tests::serve_seed_from_fixture_archive(
        &mut coordinator.persistent_volumes,
    );
    receiver.calls.lock().unwrap().clear();
    receiver
}

fn create_command(
    p: &serde_json::Value,
    placement: &serde_json::Value,
) -> crate::nanocore_session::PolledEffectCommand {
    let mut input = p.clone();
    input["requestId"] = REQUEST_ID.into();
    input["placement"] = placement.clone();
    crate::nanocore_session::PolledEffectCommand {
        kind: RuntimeEffectKind::CreateSandbox,
        request_id: REQUEST_ID.into(),
        input,
        file_data: None,
        admission_failure: None,
        trace_context: opentelemetry::Context::new(),
    }
}

/// Gateway methods after `skip` earlier calls. `Health` is the read-only readiness check of the receiver.
fn lifecycle_calls(receiver: &CreateGatewayFixture, skip: usize) -> Vec<String> {
    let calls = receiver.calls.lock().unwrap();
    calls
        .iter()
        .skip(skip)
        .map(|(method, _)| method.clone())
        .filter(|method| method != "Health")
        .collect()
}

/// Create requests that reached the peer, and how many of them carry `name`.
fn creates(receiver: &CreateGatewayFixture, name: &str) -> (usize, usize) {
    let calls = receiver.calls.lock().unwrap();
    let frames = calls
        .iter()
        .filter(|(method, _)| method == "CreateSandbox")
        .map(|(_, frame)| frame)
        .collect::<Vec<_>>();
    let named = frames
        .iter()
        .filter(|frame| {
            frame
                .windows(name.len())
                .any(|window| window == name.as_bytes())
        })
        .count();
    (frames.len(), named)
}

/// The retained Volume directory of `storage_ref` under the real Volume root.
/// The store names directories by the SHA-256 of the ref: `<association>/volumes/<volume>`.
fn volume_of(root: &Path, storage_ref: &str) -> PathBuf {
    let key = |value: &str| format!("{:x}", Sha256::digest(value.as_bytes()));
    let suffix = Path::new(&key(storage_ref))
        .join("volumes")
        .join(key(&format!("{storage_ref}-volume")));
    let found = retained_bytes(root)
        .into_iter()
        .filter(|(path, bytes)| bytes.is_none() && path.ends_with(&suffix))
        .map(|(path, _)| root.join("volumes").join(path))
        .collect::<Vec<_>>();
    assert_eq!(
        found.len(),
        1,
        "exactly one retained Volume for {storage_ref}"
    );
    found.into_iter().next().unwrap()
}

/// Write events under the real Volume root, including writes that leave equal final bytes.
/// Every directory present when armed is watched; a directory created later reports through its parent.
struct WriteWatch(std::os::fd::OwnedFd);

impl WriteWatch {
    fn arm(root: &Path) -> Self {
        use std::os::fd::FromRawFd;
        use std::os::unix::ffi::OsStrExt;
        // SAFETY: no pointer arguments; the returned descriptor is immediately owned.
        let raw = unsafe { libc::inotify_init1(libc::IN_NONBLOCK | libc::IN_CLOEXEC) };
        assert!(raw >= 0, "write observer setup failed");
        // SAFETY: raw is the new, uniquely owned inotify descriptor.
        let descriptor = unsafe { std::os::fd::OwnedFd::from_raw_fd(raw) };
        let mask = libc::IN_CREATE
            | libc::IN_MODIFY
            | libc::IN_MOVED_FROM
            | libc::IN_MOVED_TO
            | libc::IN_DELETE
            | libc::IN_ATTRIB;
        let mut directories = vec![root.join("volumes")];
        while let Some(directory) = directories.pop() {
            let path = std::ffi::CString::new(directory.as_os_str().as_bytes()).unwrap();
            // SAFETY: the live descriptor and NUL-terminated path remain valid for the call.
            assert!(unsafe { libc::inotify_add_watch(raw, path.as_ptr(), mask) } >= 0);
            for entry in fs::read_dir(&directory).unwrap() {
                let entry = entry.unwrap();
                if entry.file_type().unwrap().is_dir() {
                    directories.push(entry.path());
                }
            }
        }
        Self(descriptor)
    }

    /// Bytes of all queued events since the last drain; zero means no watched directory saw a write.
    fn drain(&self) -> usize {
        use std::os::fd::AsRawFd;
        let mut bytes = [0_u8; 16_384];
        let mut total = 0;
        loop {
            // SAFETY: the writable buffer has the declared capacity and the descriptor remains owned.
            let count =
                unsafe { libc::read(self.0.as_raw_fd(), bytes.as_mut_ptr().cast(), bytes.len()) };
            if count < 0 {
                assert_eq!(
                    std::io::Error::last_os_error().raw_os_error(),
                    Some(libc::EAGAIN)
                );
                return total;
            }
            total += count as usize;
        }
    }

    /// A probe write after the window proves that the observer of a zero-event refusal is live.
    fn assert_live(&self, root: &Path) {
        let probe = root.join("volumes").join("write-observer-probe");
        fs::write(&probe, b"observer control").unwrap();
        fs::remove_file(&probe).unwrap();
        assert!(self.drain() > 0, "the write observer is not live");
    }
}

/// Sends the genuine original pair for a fresh ref at generation 1 through the real route.
/// Returns P, the original placement and the Gateway peer, with a Worker-written sentinel in the Volume.
async fn materialize_original(
    coordinator: &mut EpochCoordinator,
    tls: &ProviderTlsFixture,
    root: &Path,
) -> (serde_json::Value, serde_json::Value, CreateGatewayFixture) {
    let p = payload(FRESH_REF, 1);
    let original = original_record(coordinator, tls, &p, FRESH_REF, 1);
    let receiver = bind_gateway(coordinator, tls, &original).await;
    let mut command = create_command(&p, &original);
    assert!(
        crate::execute_effect_command(coordinator, &mut command).is_ok(),
        "setup: the genuine original must materialize through the route"
    );
    fs::write(volume_of(root, FRESH_REF).join("sentinel"), b"worker bytes").unwrap();
    (p, original, receiver)
}

/// Barrier: none; the genuine original pair for a fresh ref at generation 1 is the first send.
/// Receivers: write events under the Volume root (live observer), the association, one Create with the original name.
/// Take-out: `main.rs` passes `ExistingOnly` where it passes `AuthorizedFirstCreate`.
#[test]
fn first_create_route_materializes_a_fresh_original_once() {
    on_create_fixture_stack(|| {
        sdk_runtime().block_on(async {
            let root = fresh_root("first-materialization");
            let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root);
            let tls = ProviderTlsFixture::new();
            let p = payload(FRESH_REF, 1);
            let original = original_record(&coordinator, &tls, &p, FRESH_REF, 1);
            let receiver = bind_gateway(&mut coordinator, &tls, &original).await;
            let before = retained_bytes(&root);
            let watch = WriteWatch::arm(&root);
            let mut command = create_command(&p, &original);
            let executed = crate::execute_effect_command(&mut coordinator, &mut command);
            assert!(watch.drain() > 0, "the observer saw no first local write");
            let Ok(crate::ExecutedEffectResult::Json(observed)) = &executed else {
                panic!(
                    "the genuine first Create was refused: {:?}",
                    executed.as_ref().err()
                );
            };
            assert_eq!(observed["sandboxId"], ADDRESS, "result names the original");
            assert_eq!(observed["storage"]["storageRef"], FRESH_REF);
            assert_eq!(observed["storage"]["attachmentGeneration"], 1);
            assert_eq!(
                creates(&receiver, ADDRESS),
                (1, 1),
                "one SDK Create, and it carries the original name"
            );
            let inspection = coordinator.inspect_storage(FRESH_REF, 1);
            assert_eq!(inspection["state"], "attached");
            assert_eq!(inspection["attachment"]["sandboxId"], ADDRESS);
            assert_ne!(retained_bytes(&root), before, "no first local write");
            assert_eq!(
                fs::read(volume_of(&root, FRESH_REF).join("image.txt")).unwrap(),
                b"image seed",
                "the first Create seeds the Volume"
            );
            receiver.peer.abort();
            drop(coordinator);
            fs::remove_dir_all(root).unwrap();
        });
    });
}

/// Barrier: generation 2 selects reattachment, and this ref has no association (fence-reclaim section 5, row 2).
/// Receivers: zero write events and zero new entries under the Volume root, zero Gateway lifecycle calls.
/// Take-out: only both guards together, the route's `ExistingOnly` for generation 2 and the attach guard's
/// generation-1 condition; each alone stays green.
#[test]
fn reattach_route_refuses_a_missing_association_before_any_materialization() {
    on_create_fixture_stack(|| {
        sdk_runtime().block_on(async {
            let root = fresh_root("reattach-missing");
            let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root);
            let tls = ProviderTlsFixture::new();
            let p = payload(FRESH_REF, 2);
            let original = original_record(&coordinator, &tls, &p, FRESH_REF, 2);
            let receiver = bind_gateway(&mut coordinator, &tls, &original).await;
            let before = retained_bytes(&root);
            let watch = WriteWatch::arm(&root);
            let mut command = create_command(&p, &original);
            let executed = crate::execute_effect_command(&mut coordinator, &mut command);
            assert_eq!(
                watch.drain(),
                0,
                "a directory, seed or attachment metadata write occurred"
            );
            assert_eq!(
                retained_bytes(&root),
                before,
                "a directory, seed or attachment metadata was written"
            );
            assert_eq!(
                lifecycle_calls(&receiver, 0),
                Vec::<String>::new(),
                "a mount handoff or provider Create followed"
            );
            assert_eq!(
                executed.err(),
                Some(SANDBOX_CREATE_PRE_MUTATION_STORAGE_REFUSAL)
            );
            assert_ne!(
                coordinator.inspect_storage(FRESH_REF, 2)["state"],
                "attached"
            );
            watch.assert_live(&root);
            receiver.peer.abort();
            drop(coordinator);
            fs::remove_dir_all(root).unwrap();
        });
    });
}

/// Barrier: the original attachment is live; the next Create keeps P, its digest and the operation,
/// but carries another self-consistent incarnation and address (B5 deciding witness, negative arm).
/// Receivers: write events and the byte tree under the Volume root (original attachment, Worker sentinel), Gateway lifecycle calls.
/// Take-out: the attach guard's `attachment.sandbox_id != sandbox_id` comparison.
#[test]
fn live_original_attachment_refuses_a_changed_incarnation_before_any_write() {
    on_create_fixture_stack(|| {
        sdk_runtime().block_on(async {
            let root = fresh_root("changed-incarnation");
            let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root);
            let tls = ProviderTlsFixture::new();
            let (p, original, receiver) = materialize_original(&mut coordinator, &tls, &root).await;
            let mut changed = original.clone();
            changed["sandboxRuntimeId"] = OTHER_INCARNATION.into();
            changed["providerAddress"] = OTHER_ADDRESS.into();
            assert_eq!(
                changed["createPayloadDigest"],
                original["createPayloadDigest"]
            );
            let before = retained_bytes(&root);
            let seen = receiver.calls.lock().unwrap().len();
            let watch = WriteWatch::arm(&root);
            let mut command = create_command(&p, &changed);
            let executed = crate::execute_effect_command(&mut coordinator, &mut command);
            assert_eq!(
                watch.drain(),
                0,
                "the changed pair wrote under the Volume root"
            );
            assert_eq!(
                retained_bytes(&root),
                before,
                "the original attachment or the Worker sentinel changed"
            );
            assert_eq!(
                lifecycle_calls(&receiver, seen),
                Vec::<String>::new(),
                "the changed pair reached SDK lifecycle work"
            );
            assert_eq!(creates(&receiver, OTHER_ADDRESS), (1, 0));
            assert!(executed.is_err(), "the changed pair was admitted");
            assert_eq!(
                coordinator.inspect_storage(FRESH_REF, 1)["attachment"]["sandboxId"],
                ADDRESS
            );
            watch.assert_live(&root);
            receiver.peer.abort();
            drop(coordinator);
            fs::remove_dir_all(root).unwrap();
        });
    });
}

/// Barrier: the real release owner detached the original after proved container absence; the identical
/// original Create then arrives late (stale attachment tuple; B5 negative arm, fence-reclaim "no replacement").
/// Receivers: write events and the byte tree under the Volume root (detached metadata, Worker sentinel), Gateway lifecycle calls.
/// Take-out: the attach guard's detached-generation condition
/// (`existing_association && metadata.attachment.is_none() && request generation <= stored generation`).
#[test]
fn released_original_refuses_its_delayed_create_before_any_write() {
    on_create_fixture_stack(|| {
        sdk_runtime().block_on(async {
            let root = fresh_root("delayed-original");
            let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root);
            let tls = ProviderTlsFixture::new();
            let (p, original, receiver) = materialize_original(&mut coordinator, &tls, &root).await;
            coordinator.fixture_image_probe("/usr/bin/true".into());
            coordinator
                .settle_definite_sandbox_deletion(ADDRESS)
                .expect("setup: proved deletion releases the original writer");
            assert_eq!(
                coordinator.inspect_storage(FRESH_REF, 1)["state"],
                "available"
            );
            let before = retained_bytes(&root);
            let seen = receiver.calls.lock().unwrap().len();
            let watch = WriteWatch::arm(&root);
            let mut command = create_command(&p, &original);
            let executed = crate::execute_effect_command(&mut coordinator, &mut command);
            assert_eq!(
                watch.drain(),
                0,
                "the delayed original wrote under the Volume root"
            );
            assert_eq!(
                retained_bytes(&root),
                before,
                "the delayed original reattached or reseeded"
            );
            assert_eq!(
                lifecycle_calls(&receiver, seen),
                Vec::<String>::new(),
                "the delayed original reached SDK lifecycle work"
            );
            assert_eq!(creates(&receiver, ADDRESS), (1, 1));
            assert!(executed.is_err(), "the delayed original was admitted");
            assert_eq!(
                coordinator.inspect_storage(FRESH_REF, 1)["state"],
                "available"
            );
            watch.assert_live(&root);
            receiver.peer.abort();
            drop(coordinator);
            fs::remove_dir_all(root).unwrap();
        });
    });
}
