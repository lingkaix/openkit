//! Stock Gateway and v1 BoundAddress qualification tests for the environment provider.

use std::fs::{self, File};
use std::os::fd::OwnedFd;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use openshell_sdk::{SandboxPhase, SandboxSpec};
use tokio::time::{sleep, timeout};

use crate::contract::PERSISTENT_VOLUME_ROOT;
use crate::contract::render_sandbox_policy;
use crate::epoch_runtime::NanoHostOpenShellClient;
use crate::epoch_runtime::*;

struct StockFixture {
    provider: NanoHostOpenShellClient,
    docker_socket: PathBuf,
}

impl StockFixture {
    async fn connect(lab: &Path) -> Self {
        assert_ne!(
            fs::metadata("/proc/self/ns/mnt").unwrap().ino(),
            fs::metadata("/proc/1/ns/mnt").unwrap().ino()
        );
        assert_ne!(
            fs::metadata("/proc/self/ns/net").unwrap().ino(),
            fs::metadata("/proc/1/ns/net").unwrap().ino()
        );
        assert!(lab.join("observer-clear").is_file());
        let mounts = fs::read_to_string("/proc/self/mountinfo").unwrap();
        assert!(mounts.lines().all(|line| {
            let (fields, _) = line.split_once(" - ").unwrap();
            !fields
                .split_ascii_whitespace()
                .skip(6)
                .any(|item| item.starts_with("shared:") || item.starts_with("master:"))
        }));
        let expected = fs::metadata(lab.join("fixture-volumes")).unwrap();
        let actual = fs::metadata(PERSISTENT_VOLUME_ROOT).unwrap();
        assert_eq!(
            (actual.dev(), actual.ino()),
            (expected.dev(), expected.ino()),
            "stock fixture must see a private bind of its own Volume root"
        );
        let endpoint = fs::read_to_string(lab.join("endpoint")).unwrap();
        let run_dir = endpoint.lines().nth(2).unwrap();
        let mut provider =
            NanoHostOpenShellClient::new("https://127.0.0.1:17670".to_owned(), lab.join("auth"));
        let namespace = OwnedFd::from(File::open("/proc/self/ns/net").unwrap());
        provider
            .bind_network_namespace(Arc::new(namespace))
            .unwrap();
        timeout(Duration::from_secs(15), async {
            while provider.connect().await.is_err() {
                sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .expect("stock Gateway mTLS startup");

        Self {
            provider,
            docker_socket: Path::new(run_dir).join("docker.sock"),
        }
    }

    fn docker(&self, args: &[&str]) -> String {
        let output = std::process::Command::new("docker")
            .arg("--host")
            .arg(format!("unix://{}", self.docker_socket.display()))
            .args(args)
            .output()
            .unwrap();
        assert!(output.status.success());
        String::from_utf8(output.stdout).unwrap()
    }

    /// A separate owner observation for the physical container, independent of Gateway List.
    fn container_id(&self, name: &str) -> String {
        self.docker(&[
            "ps",
            "-aq",
            "--filter",
            &format!("label=openshell.ai/sandbox-name={name}"),
            "--filter",
            "label=openshell.ai/isolation-role=sandbox",
        ])
    }

    async fn require_empty_runtime(&self) {
        timeout(Duration::from_secs(30), async {
            while !self.docker(&["ps", "-aq"]).trim().is_empty() {
                sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .expect("private stock runtime still has containers after Gateway absence");
    }
}

fn stock_lab_path() -> PathBuf {
    PathBuf::from(std::env::var_os("A2H_PROVIDER_CONTRACT_LAB").expect("guarded lab directory"))
}

async fn connect_lab_sdk(lab: &Path) -> openshell_sdk::OpenShellClient {
    let auth = lab.join("auth");
    let ca = fs::read(auth.join("ca.crt")).unwrap();
    let cert = fs::read(auth.join("client/tls.crt")).unwrap();
    let key = fs::read(auth.join("client/tls.key")).unwrap();
    let tls = tonic::transport::ClientTlsConfig::new()
        .domain_name("127.0.0.1")
        .ca_certificate(tonic::transport::Certificate::from_pem(ca))
        .identity(tonic::transport::Identity::from_pem(cert, key));
    let channel = tonic::transport::Endpoint::from_shared("https://127.0.0.1:17670".to_owned())
        .unwrap()
        .tls_config(tls)
        .unwrap()
        .connect()
        .await
        .unwrap();
    openshell_sdk::OpenShellClient::from_parts(channel, openshell_sdk::EdgeAuthInterceptor::noop())
}

#[tokio::test]
#[ignore = "requires a new stock Gateway epoch after teardown of the predecessor"]
async fn stock_environment_provider_fresh_epoch() {
    let fixture = StockFixture::connect(&stock_lab_path()).await;
    let inv = fixture.provider.report_inventory().await.unwrap();
    assert_eq!(inv.absence, AbsenceProof::EpochRenewalOnly);
    assert!(inv.observed.is_empty());
    assert!(fixture.docker(&["ps", "-aq"]).trim().is_empty());
    assert!(fixture.docker(&["volume", "ls", "-q"]).trim().is_empty());
}

/// Exercise the address boundary without a Gateway; stock qualification below
/// separately proves that the provider preserves these names and full labels.
#[test]
fn v1_address_round_trip_preserves_original_identity() {
    use crate::contract::{
        AddressError, BoundAddress, EPOCH_LABEL, INCARNATION_LABEL, IncarnationRow, ProviderScope,
    };

    let vector = "sbxi_019af584-1234-7abc-8123-456789abcdef";
    let second = "sbxi_019af584-1234-7abc-8123-456789abcdee";
    let scope = ProviderScope {
        gateway: "address-test-gateway",
        workspace: "default",
        host_epoch: "hepoch_019af584-8888-7abc-8123-456789abcdef",
    };
    let mut rows = [vector, second].map(|incarnation| IncarnationRow {
        scope,
        incarnation,
        mapping_version: 1,
        create_intent: "original-create",
        native_id: None,
        attachment_generation: 1,
        stopped: false,
    });
    let mut observed = Vec::new();
    for incarnation in [vector, second] {
        let bound = BoundAddress::from_rows(scope, &mut rows, incarnation).unwrap();
        let mut spec = SandboxSpec::default();
        bound
            .create_labels("original-create", &mut spec.labels)
            .unwrap();
        assert_eq!(spec.labels[INCARNATION_LABEL], incarnation);
        assert_eq!(spec.labels[EPOCH_LABEL], scope.host_epoch);
        let name = bound.name();
        assert_eq!(name.len(), 19);
        assert!(name.starts_with("nh-"));
        assert!(
            name[3..]
                .bytes()
                .all(|byte| matches!(byte, b'a'..=b'z' | b'2'..=b'7'))
        );
        if incarnation == vector {
            assert_eq!(name, "nh-keplbp5c6sa3ohuf");
        }
        spec.name = Some(name.to_owned());
        let native_id = format!("native-{}", observed.len());
        // A lost create reply leaves the native ID unbound, not the identity.
        bound
            .observe(scope.workspace, name, &native_id, &spec.labels)
            .unwrap();
        observed.push((spec, native_id));
    }
    assert_ne!(observed[0].0.name, observed[1].0.name);
    for (row, (_, native_id)) in rows.iter_mut().zip(&observed) {
        row.native_id = Some(native_id);
    }
    for (incarnation, (spec, native_id)) in [vector, second].into_iter().zip(&observed) {
        let bound = BoundAddress::from_rows(scope, &mut rows, incarnation).unwrap();
        bound
            .observe(
                scope.workspace,
                spec.name.as_deref().unwrap(),
                native_id,
                &spec.labels,
            )
            .unwrap();
    }
    // A correct physical name and native ID do not authorize a foreign identity.
    let bound = BoundAddress::from_rows(scope, &mut rows, vector).unwrap();
    let mut foreign = observed[0].0.labels.clone();
    foreign.insert(INCARNATION_LABEL.into(), second.into());
    assert_eq!(
        bound.observe(scope.workspace, bound.name(), &observed[0].1, &foreign),
        Err(AddressError::Conflict)
    );
}

/// The v1 qualification uses the real SDK and a fixture-owned incarnation view.
/// The production desired-set and durable incarnation owner are separate gates.
#[tokio::test]
#[ignore = "requires the guarded dev-only stock Gateway lab"]
async fn stock_environment_provider_v1_address() {
    use crate::contract::{AddressError, BoundAddress, IncarnationRow, ProviderScope};

    let lab = stock_lab_path();
    let fixture = StockFixture::connect(&lab).await;
    let second = std::env::var("A2H_LAB_SECOND_SBXI").unwrap();
    let vector = "sbxi_019af584-1234-7abc-8123-456789abcdef";
    let scope = ProviderScope {
        gateway: "stock-dev-lab",
        workspace: "default",
        host_epoch: "hepoch_019af584-8888-7abc-8123-456789abcdef",
    };
    let make_row = |incarnation| IncarnationRow {
        scope,
        incarnation,
        mapping_version: 1,
        create_intent: "first-create",
        native_id: None,
        attachment_generation: 1,
        stopped: false,
    };
    let mut rows = [make_row(vector), make_row(&second)];
    let spec = || SandboxSpec {
        image: Some("openkit-spike-s2-s1/worker:0fb6a42b9".into()),
        ..Default::default()
    };
    let policy = || {
        render_sandbox_policy(&serde_json::json!({
            "additionalFilesystemGrants": [], "additionalNetworkEndpoints": [],
        }))
        .unwrap()
    };
    let deadline = || tokio::time::Instant::now() + Duration::from_secs(45);
    let first_name = {
        let bound = BoundAddress::from_rows(scope, &mut rows, vector).unwrap();
        assert_eq!(bound.name(), "nh-keplbp5c6sa3ohuf");
        let result = fixture
            .provider
            .create_incarnation(&bound, "first-create", spec(), policy(), &[], deadline())
            .await
            .unwrap();
        // Drop the successful application-side reply before reopening the SDK
        // adapter. The original fixture row is still the unbound authority.
        drop(result);
        bound.name().to_owned()
    };
    let reopened = StockFixture::connect(&lab).await;
    let first_id = {
        let bound = BoundAddress::from_rows(scope, &mut rows, vector).unwrap();
        reopened
            .provider
            .inspect_incarnation(&bound)
            .await
            .unwrap()
            .unwrap()
            .id
    };
    let second_native = {
        let bound = BoundAddress::from_rows(scope, &mut rows, &second).unwrap();
        reopened
            .provider
            .create_incarnation(&bound, "first-create", spec(), policy(), &[], deadline())
            .await
            .unwrap()
    };
    rows[0].native_id = Some(&first_id);
    rows[1].native_id = Some(&second_native.id);
    let inventory = reopened
        .provider
        .inventory_incarnations(scope, &rows, 1)
        .await
        .unwrap();
    assert_eq!(inventory.observed.len(), 2);
    assert_eq!(inventory.absence, AbsenceProof::EpochRenewalOnly);
    println!(
        "v1 Create, Get and paged List verified both exact label pairs. Original address recovered after reply loss and adapter reopen."
    );

    let mut changed_scope = scope;
    changed_scope.workspace = "other";
    assert!(matches!(
        BoundAddress::from_rows(changed_scope, &mut rows, vector),
        Err(AddressError::Conflict)
    ));
    rows[0].mapping_version = 2;
    assert!(matches!(
        BoundAddress::from_rows(scope, &mut rows, vector),
        Err(AddressError::Conflict)
    ));
    rows[0].mapping_version = 1;

    // The second command is blocked against the still-held owner while a real
    // stock Delete runs. This tests the adapter/owner contract with a fixture lock.
    rows[0].stopped = true;
    let owned = tokio::sync::Mutex::new(rows);
    let delete = async {
        let mut guard = owned.lock().await;
        let bound = BoundAddress::from_rows(scope, &mut *guard, vector).unwrap();
        assert_eq!(
            reopened
                .provider
                .delete_incarnation(&bound, &first_id, 1, deadline())
                .await,
            Ok(Absent::AwaitingPhysicalProof)
        );
    };
    let competing = async {
        let phase = timeout(Duration::from_secs(30), async {
            loop {
                if reopened
                    .provider
                    .get_sandbox(&first_name)
                    .await
                    .is_ok_and(|row| row.phase == SandboxPhase::Deleting)
                {
                    assert!(owned.try_lock().is_err());
                    return;
                }
                sleep(Duration::from_millis(20)).await;
            }
        })
        .await;
        assert!(
            phase.is_ok(),
            "stock did not expose the dispatched-delete boundary"
        );
    };
    tokio::join!(delete, competing);
    assert!(reopened.container_id(&first_name).trim().is_empty());
    println!("Already-dispatched Delete kept replacement out under the fixture's row hold.");

    let mut rows = owned.into_inner();
    // An injected foreign recreation at the original name represents a bad outside occupant created directly through the stock SDK.
    let foreign_sdk = connect_lab_sdk(&lab).await;
    let foreign = foreign_sdk
        .raw_grpc()
        .create_sandbox(openshell_sdk::raw::proto::CreateSandboxRequest {
            spec: Some(openshell_sdk::raw::proto::SandboxSpec {
                template: Some(openshell_sdk::raw::proto::SandboxTemplate {
                    image: "openkit-spike-s2-s1/worker:0fb6a42b9".into(),
                    ..Default::default()
                }),
                policy: Some(policy()),
                ..Default::default()
            }),
            name: first_name.clone(),
            workspace_scope: Some(openshell_sdk::raw::proto::workspace_selector("default")),
            ..Default::default()
        })
        .await
        .unwrap()
        .into_inner()
        .sandbox
        .and_then(|sandbox| sandbox.metadata)
        .unwrap();
    timeout(Duration::from_secs(45), async {
        loop {
            if foreign_sdk
                .get_sandbox(&first_name)
                .await
                .is_ok_and(|row| row.phase == SandboxPhase::Ready && row.id == foreign.id)
            {
                return;
            }
            sleep(Duration::from_millis(200)).await;
        }
    })
    .await
    .expect("foreign stock occupant must become Ready");
    let bound = BoundAddress::from_rows(scope, &mut rows, vector).unwrap();
    assert!(matches!(
        reopened.provider.inspect_incarnation(&bound).await,
        Err(AddressError::Conflict)
    ));
    assert_eq!(
        reopened
            .provider
            .delete_incarnation(&bound, &first_id, 1, deadline())
            .await,
        Err(AddressError::Conflict)
    );
    assert_eq!(
        reopened.provider.get_sandbox(&first_name).await.unwrap().id,
        foreign.id
    );
    rows[0].native_id = Some(&foreign.id);
    let bound = BoundAddress::from_rows(scope, &mut rows, vector).unwrap();
    assert_eq!(
        reopened
            .provider
            .delete_incarnation(&bound, &first_id, 1, deadline())
            .await,
        Err(AddressError::Conflict)
    );
    assert_eq!(
        reopened.provider.get_sandbox(&first_name).await.unwrap().id,
        foreign.id
    );
    foreign_sdk
        .delete_sandbox(&first_name, openshell_sdk::DeleteOptions::default())
        .await
        .unwrap();
    foreign_sdk
        .wait_deleted(&first_name, Duration::from_secs(45), None)
        .await
        .unwrap();
    println!("Stale Delete and mismatched stock labels/native ID preserved the foreign occupant.");

    rows[1].stopped = true;
    let bound = BoundAddress::from_rows(scope, &mut rows, &second).unwrap();
    assert_eq!(
        reopened
            .provider
            .delete_incarnation(&bound, &second_native.id, 1, deadline())
            .await,
        Ok(Absent::AwaitingPhysicalProof)
    );
    assert!(
        reopened
            .provider
            .inventory_incarnations(scope, &rows, 1)
            .await
            .unwrap()
            .observed
            .is_empty()
    );
    reopened.require_empty_runtime().await;
}
