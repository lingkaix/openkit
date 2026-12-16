//! Test-only fixtures for `observe` (`live_inspection`, `resource_summary`, `telemetry`).
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use super::live_inspection::{Failure, InspectionServer};
use super::resource_summary::observe_from_sources_with_ctx;

pub(crate) fn provider_for_endpoint(
    endpoint: &str,
) -> Result<opentelemetry_sdk::trace::SdkTracerProvider, opentelemetry_otlp::ExporterBuildError> {
    super::telemetry::provider_for_endpoint(endpoint)
}

struct TraceHeaders<'a>(&'a http::HeaderMap);

impl opentelemetry::propagation::Extractor for TraceHeaders<'_> {
    fn get(&self, key: &str) -> Option<&str> {
        self.0.get(key)?.to_str().ok()
    }

    fn keys(&self) -> Vec<&str> {
        vec!["traceparent", "tracestate"]
    }
}

struct TraceHeadersMut<'a>(&'a mut http::HeaderMap);

impl opentelemetry::propagation::Injector for TraceHeadersMut<'_> {
    fn set(&mut self, key: &str, value: String) {
        if let (Ok(name), Ok(value)) = (
            http::header::HeaderName::from_bytes(key.as_bytes()),
            http::HeaderValue::from_str(&value),
        ) {
            self.0.insert(name, value);
        }
    }
}

pub(crate) fn extract(headers: &http::HeaderMap) -> opentelemetry::Context {
    use opentelemetry::propagation::TextMapPropagator;
    opentelemetry_sdk::propagation::TraceContextPropagator::new()
        .extract_with_context(&opentelemetry::Context::new(), &TraceHeaders(headers))
}

pub(crate) fn inject(context: &opentelemetry::Context, headers: &mut http::HeaderMap) {
    use opentelemetry::propagation::TextMapPropagator;
    opentelemetry_sdk::propagation::TraceContextPropagator::new()
        .inject_context(context, &mut TraceHeadersMut(headers));
}

impl super::live_inspection::InspectionServer {
    pub(crate) fn start_fixture(
        state: std::sync::Arc<super::live_inspection::InspectionState>,
        fixture: test_support::Fixture,
    ) -> Result<Self, super::live_inspection::Failure> {
        Self::start_fixture_parts(
            state,
            &fixture.endpoint,
            fixture.allowed_uid,
            fixture.machine_id,
            fixture.unit_file,
            fixture.unit_observer,
            fixture.after_pin,
        )
    }
}

pub mod test_support {
    use std::path::PathBuf;
    use std::sync::Arc;

    use serde_json::Value;

    use super::{Failure, InspectionServer};

    pub struct Fixture {
        pub endpoint: Vec<u8>,
        pub allowed_uid: u32,
        pub machine_id: PathBuf,
        pub unit_file: PathBuf,
        pub unit_observer: Arc<dyn Fn() -> Result<String, Failure> + Send + Sync>,
        pub after_pin: Option<Arc<dyn Fn() + Send + Sync>>,
    }

    pub async fn inspect_at(
        nonce: &str,
        endpoint: &[u8],
        allowed_uid: u32,
    ) -> Result<Value, Failure> {
        InspectionServer::inspect_at_fixture(nonce, endpoint, allowed_uid).await
    }
}

pub mod collector_tests {
    use serde_json::json;
    use std::path::PathBuf;
    use std::time::Duration;

    pub struct Fixture {
        pub root: PathBuf,
        pub binary: PathBuf,
        pub socket: PathBuf,
        pub proc_root: PathBuf,
        pub cgroup_root: PathBuf,
        pub id: String,
    }

    impl Fixture {
        pub fn new() -> Self {
            let root = std::env::temp_dir().join(format!(
                "resource-summary-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            std::fs::create_dir(&root).unwrap();
            let fixture = Self {
                binary: root.join("docker-fixture"),
                socket: root.join("private.sock"),
                proc_root: root.join("proc"),
                cgroup_root: root.join("cgroup"),
                root,
                id: "a".repeat(64),
            };
            let inspect = json!([{"Id":fixture.id,"State":{"Pid":42,"Status":"running","OOMKilled":false},
                "Config":{"Labels":{"openshell.ai/managed-by":"openshell", "openshell.ai/sandbox-namespace":"default",
                    "openshell.ai/sandbox-id":"sandbox-id", "openshell.ai/sandbox-name":"sandbox-name"}}}]);
            std::fs::write(fixture.root.join("inspect.json"), inspect.to_string()).unwrap();
            fixture.script(&format!(
                "case \"$4\" in\nls) printf '%s\\n' '{}' ;;\ninspect) cat '{}/inspect.json' ;;\n*) exit 1 ;;\nesac\n",
                fixture.id,
                fixture.root.display()
            ));
            fixture
        }

        pub fn script(&self, body: &str) {
            use std::os::unix::fs::PermissionsExt;
            std::fs::write(
                &self.binary,
                format!(
                    "#!/bin/sh\nset -eu\n[ \"$1\" = --host ]\n[ \"$2\" = 'unix://{}' ]\n[ \"$3\" = container ]\nprintf '%s\\n' \"$4\" >> '{}/events'\n{}",
                    self.socket.display(),
                    self.root.display(),
                    body
                ),
            )
            .unwrap();
            std::fs::set_permissions(&self.binary, std::fs::Permissions::from_mode(0o700))
                .unwrap();
        }

        pub async fn observe(&self) -> Option<serde_json::Value> {
            let ctx = crate::exec_core::ExecCtx::bind_deadline(
                crate::exec_core::AttemptId::for_test(1),
                std::time::Instant::now() + Duration::from_secs(5),
                std::sync::Arc::new(crate::exec_core::SystemClock::new()),
                crate::exec_core::AttemptCancelHandle::new(),
                crate::exec_core::EpochCancelToken::new(),
            );
            super::observe_from_sources_with_ctx(
                &ctx,
                &self.socket,
                "sandbox-id",
                "sandbox-name",
                &self.binary,
                &self.proc_root,
                &self.cgroup_root,
            )
            .await
        }

        pub async fn child_pid(&self) -> i32 {
            tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    if let Ok(raw) = std::fs::read_to_string(self.root.join("child.pid"))
                        && let Ok(pid) = raw.trim().parse()
                    {
                        return pid;
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await
            .expect("fixture child started")
        }

        pub async fn assert_reaped(&self, pid: i32) {
            tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    if unsafe { libc::kill(pid, 0) } == -1
                        && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
                    {
                        return;
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await
            .expect("collector child killed and reaped");
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }
}
