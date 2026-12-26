//! The built Core process as the peer of the Host, driven through its public operations.

use crate::boundary_tests::test_support::certificates::Certificates;
use crate::exec_core::{CredentialSelectionContext, SlotPairPaths};
use crate::session::prepare_verified_session_transport;
use http_body_util::{BodyExt, Full};
use hyper_util::rt::TokioIo;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::net::TcpStream;
use tokio::process::{Child, Command};

const IDENTITY: &str = "nanohost-a";
/// An administrator and a Host whose credentials do not expire during a test.
const EXPIRES_AT: &str = "2099-01-01T00:00:00.000Z";

/// Owns the temporary Core data and NanoHost root.
pub(crate) struct FixtureRoot(pub(crate) PathBuf);

impl FixtureRoot {
    pub(crate) fn new(label: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root =
            std::env::temp_dir().join(format!("openkit-{label}-{}-{nanos}", std::process::id()));
        std::fs::create_dir(&root).unwrap();
        Self(root)
    }
}

impl Drop for FixtureRoot {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// One server deployment of Core with one enrolled Host. The process can stop and start on the same data.
pub(crate) struct CoreProcess {
    root: PathBuf,
    app_port: u16,
    /// The port of the TLS listener for Hosts.
    pub(crate) host_port: u16,
    administrator: String,
    deployment_id: String,
    process: Child,
}

impl CoreProcess {
    /// Sets up a new deployment as an operator does: first administrator, Host configuration, enrollment.
    pub(crate) async fn enroll(root: &Path, certificates: &Certificates) -> Self {
        let app_port = lasting_port();
        let host_port = lasting_port();
        std::fs::create_dir_all(root.join("data/config")).unwrap();
        std::fs::create_dir(root.join("slots")).unwrap();
        write_config(root, json!({"schemaVersion": 1}));
        let process = start_process(root, app_port, certificates).await;
        let mut core = Self {
            root: root.to_owned(),
            app_port,
            host_port,
            administrator: String::new(),
            deployment_id: String::new(),
            process,
        };
        let emission =
            std::fs::read_to_string(root.join("data/server/files/auth/bootstrap-token.txt"))
                .unwrap();
        let setup_token = emission
            .lines()
            .find_map(|line| line.strip_prefix("Token: "))
            .expect("Core wrote no setup Token");
        let consumed = core
            .call(
                "bootstrap.consume",
                json!({
                    "displayName": "administrator",
                    "email": "administrator@example.invalid",
                    "ownerUserId": "usr_00000000-0000-7011-88df-000000000001",
                    "password": "correct-horse-battery-staple-7",
                    "token": setup_token,
                    "tokenExpiresAt": EXPIRES_AT,
                }),
            )
            .await;
        core.administrator = consumed["token"].as_str().unwrap().to_owned();
        core.stop().await;

        let layout = std::fs::read(root.join("data/server/layout.json")).unwrap();
        let layout: Value = serde_json::from_slice(&layout).unwrap();
        core.deployment_id = layout["deploymentId"].as_str().unwrap().to_owned();
        let slot = |name: &str| {
            json!({
                "secretPath": root.join("slots").join(format!("{name}.token")),
                "companionPath": root.join("slots").join(format!("{name}.meta")),
            })
        };
        write_config(
            root,
            json!({
                "schemaVersion": 1,
                "nanohost": {
                    "bind": {"host": "127.0.0.1", "port": host_port},
                    "credentialRef": "nanohost-transport:fixture",
                    "credentialSlots": {"A": slot("A"), "B": slot("B")},
                    "deploymentId": core.deployment_id,
                    "identityId": IDENTITY,
                    "rendezvousUrl": format!("https://localhost:{host_port}"),
                },
            }),
        );
        core.start(certificates).await;
        core.call(
            "nanohost.enroll",
            json!({"hostId": IDENTITY, "targetSlot": "A", "expiresAt": EXPIRES_AT}),
        )
        .await;
        core
    }

    /// Starts a new process on the data of the stopped one.
    pub(crate) async fn start(&mut self, certificates: &Certificates) {
        self.process = start_process(&self.root, self.app_port, certificates).await;
    }

    /// Ends the process as a deployment update does.
    pub(crate) async fn stop(&mut self) {
        let pid = self.process.id().expect("Core already ended");
        // SAFETY: the child is not reaped yet, so the PID is still its own.
        assert_eq!(unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) }, 0);
        let status = tokio::time::timeout(Duration::from_secs(15), self.process.wait())
            .await
            .expect("Core did not end")
            .unwrap();
        assert!(status.success(), "{}", log_tail(&self.root));
    }

    /// Waits until Core reports the Host ready on the given connection.
    pub(crate) async fn ready_host(&self, generation: u64) -> Value {
        let mut last = Value::Null;
        for _ in 0..600 {
            let (status, target) = self
                .request("nanohost.runtime-target", json!({}))
                .await
                .expect("Core ended");
            if status == 200
                && target["ready"] == true
                && target["connectionGeneration"] == generation
            {
                return target;
            }
            last = target;
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!(
            "Core did not report the Host ready: {last}\n{}",
            log_tail(&self.root)
        );
    }

    /// The inputs of a Host that connects to this deployment through one port of this machine.
    pub(crate) fn session_inputs(
        &self,
        host_root: &Path,
        port: u16,
        certificates: &Certificates,
    ) -> crate::NanoHostSessionInputs {
        let url = format!("https://localhost:{port}");
        let slot = |name: &str| self.root.join("slots").join(name);
        crate::NanoHostSessionInputs {
            rebuild_marker: host_root.join("fence-started"),
            transport: prepare_verified_session_transport(&url, &certificates.trust()).unwrap(),
            rendezvous_url: url,
            slot_paths: SlotPairPaths {
                slot_a_secret: slot("A.token"),
                slot_a_companion: slot("A.meta"),
                slot_b_secret: slot("B.token"),
                slot_b_companion: slot("B.meta"),
            },
            selection_context: CredentialSelectionContext {
                identity_id: IDENTITY.into(),
                deployment_id: self.deployment_id.clone(),
            },
            healthy_backoff_reset_hook: None,
        }
    }

    async fn call(&self, operation: &str, input: Value) -> Value {
        let (status, body) = self.request(operation, input).await.unwrap();
        // The body of these operations can carry a credential.
        assert!(
            (200..300).contains(&status),
            "{operation} answered {status} {}\n{}",
            body["code"],
            log_tail(&self.root)
        );
        body
    }

    async fn request(&self, operation: &str, input: Value) -> Result<(u16, Value), String> {
        let path = format!("/api/app/operations/{operation}");
        post(self.app_port, &path, input, &self.administrator).await
    }
}

fn write_config(root: &Path, config: Value) {
    std::fs::write(root.join("data/config/server.jsonc"), config.to_string()).unwrap();
}

fn log_tail(root: &Path) -> String {
    let log = std::fs::read(root.join("core.log")).unwrap_or_default();
    String::from_utf8_lossy(&log[log.len().saturating_sub(4000)..]).into_owned()
}

/// A free port outside the range that the system hands out, so that it is still free when Core starts again.
fn lasting_port() -> u16 {
    loop {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .subsec_nanos();
        let port = 20_000 + (nanos / 1_000 % 12_000) as u16;
        if std::net::TcpListener::bind(("127.0.0.1", port)).is_ok() {
            return port;
        }
    }
}

/// Starts the built Core entry and waits until it is healthy.
async fn start_process(root: &Path, port: u16, certificates: &Certificates) -> Child {
    let core = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../nanocore");
    let entry = core.join("dist/index.js");
    assert!(
        entry.is_file(),
        "Core is not built; run `pnpm exec turbo run build --filter=@openkit/nanocore...`"
    );
    let log = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(root.join("core.log"))
        .unwrap();
    let mut process = Command::new("node")
        .arg(entry)
        .current_dir(&core)
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .env("HOME", root)
        .env("TMPDIR", root)
        .env("OPENKIT_DATA_ROOT", root.join("data"))
        .env("OPENKIT_CORE_MODE", "server")
        .env("OPENKIT_BIND_HOST", "127.0.0.1")
        .env("PORT", port.to_string())
        .env(
            "BETTER_AUTH_SECRET",
            "core-process-fixture-only-secret-at-least-32-characters",
        )
        .env("OPENKIT_TLS_CERT_FILE", certificates.path("leaf.pem"))
        .env("OPENKIT_TLS_KEY_FILE", certificates.path("leaf.key"))
        .stdin(Stdio::null())
        .stdout(log.try_clone().unwrap())
        .stderr(log)
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    for _ in 0..600 {
        if let Some(status) = process.try_wait().unwrap() {
            panic!("Core ended with {status}\n{}", log_tail(root));
        }
        if let Ok((200, _)) = exchange(port, "GET", "/api/health", String::new(), "").await {
            return process;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("Core did not become healthy\n{}", log_tail(root));
}

async fn post(port: u16, path: &str, body: Value, token: &str) -> Result<(u16, Value), String> {
    exchange(port, "POST", path, body.to_string(), token).await
}

/// Sends one HTTP request to the public listener of Core.
async fn exchange(
    port: u16,
    method: &str,
    path: &str,
    body: String,
    token: &str,
) -> Result<(u16, Value), String> {
    let request_id = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos()
        & 0xffff_ffff_ffff;
    let mut request = http::Request::builder()
        .method(method)
        .uri(path)
        .header("host", format!("127.0.0.1:{port}"))
        .header("content-type", "application/json")
        .header(
            "x-openkit-request-id",
            format!("00000000-0000-4000-8000-{request_id:012x}"),
        );
    if !token.is_empty() {
        request = request.header("authorization", format!("Bearer {token}"));
    }
    let request = request
        .body(Full::new(bytes::Bytes::from(body)))
        .map_err(|error| error.to_string())?;
    tokio::time::timeout(Duration::from_secs(30), async {
        let socket = TcpStream::connect(("127.0.0.1", port))
            .await
            .map_err(|error| error.to_string())?;
        let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(socket))
            .await
            .map_err(|error| error.to_string())?;
        let carrier = tokio::spawn(connection);
        let response = sender
            .send_request(request)
            .await
            .map_err(|error| error.to_string())?;
        let status = response.status().as_u16();
        let body = response
            .into_body()
            .collect()
            .await
            .map_err(|error| error.to_string())?
            .to_bytes();
        carrier.abort();
        Ok((status, serde_json::from_slice(&body).unwrap_or(Value::Null)))
    })
    .await
    .map_err(|_| "Core did not answer".to_string())?
}
