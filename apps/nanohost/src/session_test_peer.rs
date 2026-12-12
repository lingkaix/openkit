//! Native Core peer and isolated session inputs for real NanoHost loop tests.

use crate::credential_slots::{
    CredentialSelectionContext, CredentialSlot, SlotPairPaths, SlotWriteMaterial,
    write_credential_slot,
};
use crate::nanocore_session::{TlsTrustMaterial, prepare_verified_session_transport};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, BufReader, Lines};
use tokio::process::{Child, ChildStdout, Command};

/// Owns the temporary Core data and NanoHost root.
pub(crate) struct FixtureRoot(pub(crate) PathBuf);

impl Drop for FixtureRoot {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Owns one native Core process and reads its bounded observations.
pub(crate) struct AppPeer {
    pub(crate) process: Child,
    lines: Lines<BufReader<ChildStdout>>,
}

impl AppPeer {
    /// Starts the TypeScript peer with its private observation pipe.
    pub(crate) fn start(core: &Path, root: &Path, script: &str, argument: Option<&str>) -> Self {
        let mut command = Command::new("node");
        command
            .arg("--import")
            .arg(core.join("node_modules/tsx/dist/loader.mjs"))
            .arg(core.join("src/test-support").join(script))
            .arg(root);
        if let Some(argument) = argument {
            command.arg(argument);
        }
        let mut process = command
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let lines = BufReader::new(process.stdout.take().unwrap()).lines();
        Self { process, lines }
    }

    /// Reads one control message without printing credential bytes.
    pub(crate) async fn observation(&mut self, stage: &str) -> Value {
        self.read_with_timeout(stage, Duration::from_secs(15)).await
    }

    /// Includes the requested external wait in the observation bound.
    pub(crate) async fn read_with_timeout(&mut self, stage: &str, budget: Duration) -> Value {
        let line = tokio::time::timeout(budget, self.lines.next_line())
            .await
            .unwrap_or_else(|_| panic!("App observation timed out at {stage}"))
            .unwrap()
            .unwrap_or_else(|| panic!("App exited before observation at {stage}"));
        serde_json::from_str(&line).unwrap_or_else(|_| panic!("invalid App observation at {stage}"))
    }
}

/// Binds the native peer's attempt-local credential to the matching deployment.
pub(crate) fn session_inputs(host_root: &Path, address: &Value) -> crate::NanoHostSessionInputs {
    let port = address["port"].as_u64().unwrap() as u16;
    let url = format!("http://127.0.0.1:{port}");
    let slot_paths = SlotPairPaths {
        slot_a_secret: host_root.join("token-a"),
        slot_a_companion: host_root.join("token-a-meta"),
        slot_b_secret: host_root.join("token-b"),
        slot_b_companion: host_root.join("token-b-meta"),
    };
    let selection_context = CredentialSelectionContext {
        identity_id: "nanohost-a".into(),
        deployment_id: address["deploymentId"].as_str().unwrap().to_owned(),
    };
    write_credential_slot(
        &slot_paths,
        CredentialSlot::A,
        &SlotWriteMaterial {
            token_id: "session-fixture".into(),
            issuance_generation: 1,
            identity_id: selection_context.identity_id.clone(),
            deployment_id: selection_context.deployment_id.clone(),
            secret: address["secret"].as_str().unwrap().to_owned(),
        },
    )
    .unwrap();
    crate::NanoHostSessionInputs {
        rebuild_marker: host_root.join("fence-started"),
        transport: prepare_verified_session_transport(&url, &TlsTrustMaterial::Platform).unwrap(),
        rendezvous_url: url,
        slot_paths,
        selection_context,
    }
}
