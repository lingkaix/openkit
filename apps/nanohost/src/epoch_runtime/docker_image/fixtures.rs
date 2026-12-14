//! Test-only fixtures for `epoch_runtime::docker_image`.

use std::path::PathBuf;
use std::time::Duration;

use super::DockerImageBackend;

impl DockerImageBackend {
    pub(crate) fn with_probe_fixture(mut self, program: PathBuf, probe_budget: Duration) -> Self {
        self.program = program;
        self.probe_budget = probe_budget;
        self
    }
}
