//! Pure, zero-I/O, zero-async shared values, constants, and validators for NanoHost (Rank 0).
//!
//! Sunk from upper layers per U10 S0 so every dependency edge points strictly downward.

use std::collections::BTreeSet;
use std::path::Path;
use std::time::Duration;

use serde_json::Value;

// --- Transport & framing constants ---

/// One source for the first-party native admission framing contract.
pub(crate) const NANOHOST_TRANSPORT_REVISION: &str =
    include_str!("../../../nanocore/src/auth/nanohost-transport-revision.json");

/// Exact revision carriage on the single native admission exchange.
pub(crate) const NANOHOST_TRANSPORT_REVISION_HEADER: &str =
    "x-openkit-nanohost-transport-revision";

/// Delay between failed successor connection attempts.
pub(crate) const OUTER_SESSION_RECONNECT_DELAY: Duration = Duration::from_millis(250);

/// Idle delay between legacy effect poll retries.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) const EFFECT_POLL_IDLE_DELAY: Duration = Duration::from_millis(250);

/// Fixed image-private Sandbox Integration listener reached by stock `ForwardTcp`.
pub(crate) const SANDBOX_INTEGRATION_HTTP_AUTHORITY: &str = "127.0.0.1:17891";
pub(crate) const SANDBOX_INTEGRATION_TARGET: &str = "127.0.0.1:17891";

/// HTTP/2 connection receive window used by both accepted sessions.
pub(crate) const CONNECTION_RECEIVE_WINDOW_BYTES: usize = 5 * 1024 * 1024;

/// HTTP/2 receive window for one stream.
pub(crate) const PER_STREAM_RECEIVE_WINDOW_BYTES: usize = 256 * 1024;

/// Maximum concurrent streams in one sandbox-nested HTTP/2 session.
pub(crate) const NESTED_MAX_CONCURRENT_STREAMS: u32 = 16;

/// Maximum concurrent streams in the NanoHost-to-NanoCore HTTP/2 session.
pub(crate) const OUTER_MAX_CONCURRENT_STREAMS: u32 = 18;

/// Worker-control aggregate in-flight DATA ceiling.
pub(crate) const WORKER_CONTROL_IN_FLIGHT_BYTES: usize = 1024 * 1024;

/// Inference aggregate in-flight DATA ceiling.
pub(crate) const INFERENCE_IN_FLIGHT_BYTES: usize = 2 * 1024 * 1024;

/// Capability aggregate in-flight DATA ceiling when the family is enabled.
pub(crate) const CAPABILITY_IN_FLIGHT_BYTES: usize = 1024 * 1024;

/// NanoHost control/readiness aggregate in-flight DATA ceiling.
pub(crate) const NANOHOST_CONTROL_IN_FLIGHT_BYTES: usize = 512 * 1024;

/// Largest byte chunk written into the stock forward stream.
pub(crate) const MAX_INFERENCE_WRITE_BYTES: usize = 64 * 1024;

/// Records that HTTP/2 priority is not part of route isolation.
pub(crate) const HTTP2_PRIORITY_ENABLED: bool = false;

/// Normal bridge re-establishment target.
pub(crate) const BRIDGE_REESTABLISH_TARGET: Duration = Duration::from_secs(30);

/// Hard bridge re-establishment deadline.
pub(crate) const BRIDGE_REESTABLISH_HARD_BOUND: Duration = Duration::from_secs(120);

/// Streaming chunk size for file transfer and credential carrier writes.
pub(crate) const CHUNK_BYTES: usize = 64 * 1024;

/// Decimal maximum for one admitted source file.
pub(crate) const FILE_BYTES: u64 = 1_000_000_000;

/// Terminal capture and non-file snapshot inputs keep their existing ceiling.
pub(crate) const EVIDENCE_BYTES: u64 = 256 * 1024 * 1024;

/// Fixed execution-host root retained independently of Runtime Epoch roots.
pub(crate) const PERSISTENT_VOLUME_ROOT: &str = "/var/lib/openkit/nanohost-work";

/// Host root for private scan repositories, outside the bind-mounted worktree.
pub(crate) const WORKSPACE_SCAN_ROOT: &str = "/var/lib/openkit/nanohost-workspace-scan";

/// Review-candidate ceiling shared with the fixed file-data stream.
pub(crate) const COLLECT_CANDIDATE_MAX_BYTES: u64 = 256 * 1024 * 1024;

/// Maximum local OCI image archive size (20 GiB).
pub(crate) const IMAGE_ARCHIVE_MAX_BYTES: u64 = 20 * 1024 * 1024 * 1024;

// --- Pure identity & wire validators ---

/// NanoHost effect identities and digests use unprefixed lowercase SHA-256.
pub(crate) fn hex_id(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// Returns whether one physical Epoch witness has the exact closed wire grammar.
pub(crate) fn is_physical_epoch(value: &str) -> bool {
    super::runtime_identity::canonical_v7(value, "hepoch_")
}

/// With no whitespace or comma, a private binding survives header parsing byte-for-byte.
pub(crate) fn valid_sandbox_bridge_binding(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 512
        && value
            .bytes()
            .all(|byte| byte.is_ascii_graphic() && byte != b',')
}

/// Returns whether a collect result body is within the file-data ceiling.
pub(crate) fn collect_result_is_admissible(len: u64) -> bool {
    len <= COLLECT_CANDIDATE_MAX_BYTES
}

/// Validates an opaque storage reference identifier.
pub(crate) fn validate_opaque_ref(value: &str) -> Result<(), &'static str> {
    if value.is_empty()
        || value.len() > 512
        || value.chars().any(char::is_control)
        || value.trim() != value
    {
        return Err("persistent storage reference invalid");
    }
    Ok(())
}

/// Validates the canonical SHA-256 image and storage lineage accepted by NanoHost.
pub(crate) fn validate_digest(value: &str) -> Result<(), &'static str> {
    let valid = value.strip_prefix("sha256:").is_some_and(|digest| {
        digest.len() == 64
            && digest
                .bytes()
                .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
    });
    valid
        .then_some(())
        .ok_or("persistent storage digest invalid")
}

/// Validates the collection identity triple (`storageRef`, `scopeDigest`, `sandboxId`).
pub(crate) fn valid_collection_identity(
    storage_ref: &str,
    scope_digest: &str,
    sandbox_id: &str,
) -> bool {
    validate_opaque_ref(storage_ref).is_ok()
        && validate_digest(scope_digest).is_ok()
        && !sandbox_id.is_empty()
        && sandbox_id.len() <= 512
        && !sandbox_id.chars().any(char::is_control)
}

// --- Route family ---

/// One of the three fixed Sandbox Integration route namespaces.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RouteFamily {
    /// Existing worker-control protocol traffic.
    WorkerControl,
    /// Existing inference protocol traffic.
    Inference,
    /// Worker capability traffic.
    Capabilities,
}

/// Classifies one origin-form path into the exact fixed route table.
pub(crate) fn route_family(path: &str) -> Result<RouteFamily, &'static str> {
    if path.starts_with("/worker-control/") && path.len() > "/worker-control/".len() {
        Ok(RouteFamily::WorkerControl)
    } else if path.starts_with("/inference/") && path.len() > "/inference/".len() {
        Ok(RouteFamily::Inference)
    } else if path.starts_with("/capabilities/") && path.len() > "/capabilities/".len() {
        Ok(RouteFamily::Capabilities)
    } else {
        Err("sandbox bridge route rejected")
    }
}

/// Returns the active per-family stream reservation derived from DATA ceilings.
pub(crate) const fn route_stream_limit(family: RouteFamily) -> usize {
    match family {
        RouteFamily::WorkerControl => {
            WORKER_CONTROL_IN_FLIGHT_BYTES / PER_STREAM_RECEIVE_WINDOW_BYTES
        }
        RouteFamily::Inference => INFERENCE_IN_FLIGHT_BYTES / PER_STREAM_RECEIVE_WINDOW_BYTES,
        RouteFamily::Capabilities => CAPABILITY_IN_FLIGHT_BYTES / PER_STREAM_RECEIVE_WINDOW_BYTES,
    }
}

// --- Storage attachment pure values ---

/// Core-selected fixed target identity for one retained association.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct StorageTargetBinding {
    pub(crate) target: String,
    pub(crate) volume_ref: String,
}

/// Exact Core-selected attachment input; it contains no host path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct StorageAttachmentRequest {
    pub(crate) storage_ref: String,
    pub(crate) scope_digest: String,
    pub(crate) attachment_generation: u64,
    pub(crate) layout_digest: String,
    pub(crate) targets: Vec<StorageTargetBinding>,
}

/// One NanoHost-derived retained persistent volume bind mount (no credential fd).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct VolumeMount {
    pub(crate) source: std::path::PathBuf,
    pub(crate) target: String,
}

// --- Credential binding pure spec & validator ---

const CREDENTIAL_INVALID: &str = "credential carrier proof unavailable";
const MAX_CREDENTIAL_BINDINGS: usize = 32;

/// Transient Core intent. No host path or secret is accepted in this shape.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct CredentialBinding {
    /// Current AEP declaration admitted by Core.
    pub(crate) declaration_id: String,
    /// Existing immutable injection intent identity.
    pub(crate) plan_id: String,
    /// Existing receipt identity, not a claim of completed delivery.
    pub(crate) receipt_id: String,
    /// Canonical single-file destination inside the admitted Worker home.
    pub(crate) target_path: String,
}

/// Keeps the accepted home namespace and rejects normalization and traversal.
pub(crate) fn validate_credential_target(target: &str) -> Result<(), &'static str> {
    if !target.starts_with("/sandbox/")
        || target == "/sandbox/openkit"
        || target.starts_with("/sandbox/openkit/")
        || target.len() > 4096
        || target.contains('\\')
        || target.chars().any(char::is_control)
        || target
            .split('/')
            .skip(1)
            .any(|part| part.is_empty() || matches!(part, "." | ".."))
        || target.as_bytes().contains(&0)
    {
        return Err(CREDENTIAL_INVALID);
    }
    Ok(())
}

/// Parses the closed private sandbox.create credential binding branch before any native effect.
pub(crate) fn parse_bindings(value: Option<&Value>) -> Result<Vec<CredentialBinding>, &'static str> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    let rows = value
        .as_array()
        .filter(|rows| rows.len() <= MAX_CREDENTIAL_BINDINGS)
        .ok_or(CREDENTIAL_INVALID)?;
    let mut identities = BTreeSet::new();
    let mut plans = BTreeSet::new();
    let mut receipts = BTreeSet::new();
    let mut targets = BTreeSet::<String>::new();
    let mut bindings = Vec::new();
    for row in rows {
        let object = row.as_object().ok_or(CREDENTIAL_INVALID)?;
        if object.len() != 7
            || object.keys().any(|key| {
                ![
                    "declarationId",
                    "planId",
                    "receiptId",
                    "material",
                    "target",
                    "access",
                    "requiredProtection",
                ]
                .contains(&key.as_str())
            })
            || object.get("access").and_then(Value::as_str) != Some("read-only")
        {
            return Err(CREDENTIAL_INVALID);
        }
        let material = object
            .get("material")
            .and_then(Value::as_object)
            .ok_or(CREDENTIAL_INVALID)?;
        let target = object
            .get("target")
            .and_then(Value::as_object)
            .ok_or(CREDENTIAL_INVALID)?;
        let protection = object
            .get("requiredProtection")
            .and_then(Value::as_object)
            .ok_or(CREDENTIAL_INVALID)?;
        if material.len() != 3
            || material.get("format").and_then(Value::as_str) != Some("utf8")
            || material
                .get("referenceId")
                .and_then(Value::as_str)
                .is_none_or(|value| {
                    value.is_empty() || value.len() > 4096 || value.chars().any(char::is_control)
                })
            || material
                .get("version")
                .and_then(Value::as_u64)
                .is_none_or(|value| value == 0 || value > 9_007_199_254_740_991)
            || target.len() != 2
            || target.get("kind").and_then(Value::as_str) != Some("file")
            || protection.len() != 4
            || [
                "ephemeral",
                "outsideRetainedStorage",
                "excludedFromCapture",
                "excludedFromExport",
            ]
            .iter()
            .any(|key| protection.get(*key).and_then(Value::as_bool) != Some(true))
        {
            return Err(CREDENTIAL_INVALID);
        }
        let string = |key| {
            object
                .get(key)
                .and_then(Value::as_str)
                .filter(|value| {
                    !value.is_empty() && value.len() <= 4096 && !value.chars().any(char::is_control)
                })
                .map(str::to_string)
                .ok_or(CREDENTIAL_INVALID)
        };
        let binding = CredentialBinding {
            declaration_id: string("declarationId")?,
            plan_id: string("planId")?,
            receipt_id: string("receiptId")?,
            target_path: target
                .get("path")
                .and_then(Value::as_str)
                .ok_or(CREDENTIAL_INVALID)?
                .to_string(),
        };
        validate_credential_target(&binding.target_path)?;
        if !identities.insert(binding.declaration_id.clone())
            || !plans.insert(binding.plan_id.clone())
            || !receipts.insert(binding.receipt_id.clone())
            || targets.iter().any(|target| {
                Path::new(target).starts_with(&binding.target_path)
                    || Path::new(&binding.target_path).starts_with(target)
            })
        {
            return Err(CREDENTIAL_INVALID);
        }
        targets.insert(binding.target_path.clone());
        bindings.push(binding);
    }
    Ok(bindings)
}

// --- Workspace collect pure values ---

/// Git tree id paired with the blob id of the canonical full-permission manifest.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SnapshotPair {
    /// Lowercase hexadecimal tree object id.
    pub(crate) tree: String,
    /// Lowercase hexadecimal manifest blob id.
    pub(crate) manifest: String,
}

impl SnapshotPair {
    pub(crate) fn wire(&self) -> String {
        format!("{} {}", self.tree, self.manifest)
    }
}

/// Closed collection mode; Core alone decides baseline acceptance.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum CollectMode {
    /// Extend the Core-named snapshot chain.
    Capture,
    /// Observe the first initialization without accepting it.
    Baseline,
}

/// One file-data response header. Each name is emitted once.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct CollectHeader {
    /// Lowercase header name.
    pub(crate) name: &'static str,
    /// Header value.
    pub(crate) value: String,
}

// --- OCI platform pure helper ---

/// Resolves the host's supported OCI `(os, architecture)` pair.
pub(crate) fn host_oci_platform_tuple() -> Option<(&'static str, &'static str)> {
    let architecture = match std::env::consts::ARCH {
        "x86_64" => "amd64",
        "aarch64" => "arm64",
        _ => return None,
    };
    if std::env::consts::OS != "linux" {
        return None;
    }
    Some(("linux", architecture))
}

// --- Epoch member failure & effect kind pure enums ---

/// Role or watched task that the member monitor names as the first failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MemberFailureSubject {
    Containerd,
    Slirp4netns,
    Dockerd,
    OpenShellGateway,
    HarnessResponse,
    HarnessRoute,
    Unknown,
}

impl MemberFailureSubject {
    /// Returns the closed journal and report spelling for this subject.
    pub(crate) const fn token(self) -> &'static str {
        match self {
            Self::Containerd => "containerd",
            Self::Slirp4netns => "slirp4netns",
            Self::Dockerd => "dockerd",
            Self::OpenShellGateway => "openshell-gateway",
            Self::HarnessResponse => "harness-response",
            Self::HarnessRoute => "harness-route",
            Self::Unknown => "unknown",
        }
    }
}

/// Closed reason a member-failure proof did not produce an exit status.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MemberProofKind {
    WaitError,
    LockFailure,
    MonitorDisconnected,
    #[cfg(test)]
    TasksAbsent,
}

impl MemberProofKind {
    /// Returns the closed `proof` token for this kind.
    pub(crate) const fn token(self) -> &'static str {
        match self {
            Self::WaitError => "wait-error",
            Self::LockFailure => "lock-failure",
            Self::MonitorDisconnected => "monitor-disconnected",
            #[cfg(test)]
            Self::TasksAbsent => "tasks-absent",
        }
    }
}

/// Why the member monitor stopped, without raw output or an invented status.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MemberObservation {
    ExitCode(u8),
    Signal(u8),
    Finished,
    ProofUnavailable(MemberProofKind),
}

/// First observed member or Harness-task failure carried into the report and journal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct MemberFailure {
    subject: MemberFailureSubject,
    observation: MemberObservation,
}

impl MemberFailure {
    pub(crate) const fn new(
        subject: MemberFailureSubject,
        observation: MemberObservation,
    ) -> Self {
        Self {
            subject,
            observation,
        }
    }

    pub(crate) const fn subject(self) -> MemberFailureSubject {
        self.subject
    }

    pub(crate) const fn observation(self) -> MemberObservation {
        self.observation
    }

    /// Returns the space-separated cause-line tokens for this observation.
    pub(crate) fn journal_tokens(self) -> String {
        let subject = self.subject.token();
        match self.observation {
            MemberObservation::ExitCode(code) => {
                format!("subject={subject} observation=exit-code code={code}")
            }
            MemberObservation::Signal(signal) => {
                format!("subject={subject} observation=signal signal={signal}")
            }
            MemberObservation::Finished => format!("subject={subject} observation=finished"),
            MemberObservation::ProofUnavailable(kind) => format!(
                "subject={subject} observation=proof-unavailable proof={}",
                kind.token()
            ),
        }
    }
}

/// Closed runtime-effect vocabulary accepted from the authoritative NanoCore session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) enum RuntimeEffectKind {
    CreateSandbox,
    DeleteSandbox,
    OpenBridge,
    CloseBridge,
    AcquireImage,
    BuildImage,
    ExportFile,
    ImportReference,
    InspectImage,
    InspectStorage,
    PurgeStorage,
    CollectWorkspace,
}

#[cfg_attr(not(test), allow(dead_code))]
impl RuntimeEffectKind {
    pub(crate) fn parse(value: &str) -> Result<Self, &'static str> {
        match value {
            "sandbox.create" => Ok(Self::CreateSandbox),
            "sandbox.delete" => Ok(Self::DeleteSandbox),
            "bridge.open" => Ok(Self::OpenBridge),
            "bridge.close" => Ok(Self::CloseBridge),
            "image.acquire" => Ok(Self::AcquireImage),
            "image.build" => Ok(Self::BuildImage),
            "file.export" => Ok(Self::ExportFile),
            "reference.import" => Ok(Self::ImportReference),
            "image.inspect" => Ok(Self::InspectImage),
            "storage.inspect" => Ok(Self::InspectStorage),
            "storage.purge" => Ok(Self::PurgeStorage),
            "workspace.collect" => Ok(Self::CollectWorkspace),
            _ => Err("runtime effect rejected"),
        }
    }
}
