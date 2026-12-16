//! Workspace collection staged candidate file ownership and command/delivery validation (Rank 3 `durable_store`).
//!
//! Owns `StagedCandidate` file cleanup on `Drop`, bounded chunk reads, and collect command parsing.
//! Shared cleanly downward by `durable_store::persistent_volume`, `session`, and `workers::workspace_collect`.

// Owner of StagedCandidate temporary file cleanup on Drop.
#![allow(clippy::disallowed_methods)]

use std::collections::BTreeSet;
use std::fs::{self, File};
use std::io::ErrorKind;
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::contract::{CollectHeader, CollectMode, SnapshotPair};
use crate::exec_core::RevocableView;

const OBJECT_ID_LEN: usize = 40;
const RUNTIME_ENV_MAX_BYTES: usize = 64 * 1024;
const RUNTIME_ENV_MAX_COUNT: usize = 128;
const IDENTIFIER_MAX_BYTES: usize = 128;
const CORE_MEMBERS: &[&str] = &[
    "storageRef",
    "scopeDigest",
    "attachmentGeneration",
    "sandboxId",
    "mode",
    "requestId",
    "workSlot",
    "collectionId",
    "acceptedBase",
    "previousHead",
    "checkValues",
];

/// Closed command core. Unknown top-level members are not represented here.
#[derive(Clone, PartialEq, Eq)]
pub struct CollectCommand {
    /// Exact admitted retained association.
    pub storage_ref: String,
    /// Core scope correlation.
    pub scope_digest: String,
    /// Current attachment generation.
    pub attachment_generation: u64,
    /// Current live Sandbox identity.
    pub sandbox_id: String,
    /// Closed operation form.
    pub mode: CollectMode,
    /// Lowercase 64-hex effect identity.
    pub request_id: String,
    /// Work slot used to find the bind-mounted worktree.
    pub work_slot: String,
    /// Collection identity. It is not persisted.
    pub collection_id: String,
    /// Core's accepted base pair.
    pub accepted_base: SnapshotPair,
    /// Capture cursor the command claims to extend.
    pub previous_head: SnapshotPair,
    /// Session-static runtime-env values. Memory only.
    pub runtime_env: Vec<String>,
    /// SHA-256 digests of the two loopback credentials. Memory only.
    pub loopback_digests: [String; 2],
    /// Native-only raw-frame Provider evidence. Never included by `input()` or any wire schema.
    pub native_provider_values: Vec<String>,
    /// Revocable Provider views checked directly without copying secret bytes (SC6).
    pub native_provider_views: Vec<RevocableView>,
}

impl CollectCommand {
    /// Projects only admitted core input for production dispatch; extensions never survive polling.
    pub fn input(&self) -> serde_json::Value {
        let pair =
            |pair: &SnapshotPair| serde_json::json!({"tree": pair.tree, "manifest": pair.manifest});
        serde_json::json!({
            "requestId": self.request_id, "storageRef": self.storage_ref, "scopeDigest": self.scope_digest,
            "attachmentGeneration": self.attachment_generation, "sandboxId": self.sandbox_id,
            "workSlot": self.work_slot, "collectionId": self.collection_id,
            "mode": if self.mode == CollectMode::Capture { "capture" } else { "baseline" },
            "acceptedBase": if self.mode == CollectMode::Capture { pair(&self.accepted_base) } else { serde_json::Value::Null },
            "previousHead": if self.mode == CollectMode::Capture { pair(&self.previous_head) } else { serde_json::Value::Null },
            "checkValues": {"runtimeEnv": self.runtime_env, "loopbackDigests": self.loopback_digests}
        })
    }
}

/// Octet-stream review candidate bound to one verified second scan.
#[derive(Clone)]
pub struct WorkspaceCandidate {
    /// Effect identity.
    pub request_id: String,
    /// Second scan's snapshot pair.
    pub head: SnapshotPair,
    /// Command cursor.
    pub previous_head: SnapshotPair,
    /// Command accepted base.
    pub accepted_base: SnapshotPair,
    /// The two scans differed.
    pub unstable: bool,
    /// Immutable patch bytes, including a full-mode section when needed.
    pub body: CandidateBody,
}

/// Exact file-data result. JSON bodies already contain `requestId`.
#[derive(Clone)]
pub enum WorkspaceCollectDelivery {
    /// JSON outcome. The body binds `requestId`; no snapshot header is required.
    Json {
        /// Effect identity.
        request_id: String,
        /// Exact JSON bytes.
        body: Vec<u8>,
    },
    /// Non-empty review candidate.
    Candidate(WorkspaceCandidate),
}

/// Immutable staged candidate; production never accumulates the complete content in memory.
#[derive(Clone)]
pub struct CandidateBody(pub Arc<StagedCandidate>);

pub struct StagedCandidate {
    pub file: File,
    pub path: PathBuf,
    pub len: u64,
    pub digest: String,
}

impl Drop for StagedCandidate {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

impl CandidateBody {
    /// Length fixed after staging completes.
    pub fn len(&self) -> u64 {
        self.0.len
    }
    /// Whether the immutable candidate has zero bytes.
    #[allow(dead_code)]
    pub fn is_empty(&self) -> bool {
        self.0.len == 0
    }
    /// Digest fixed over exactly the staged bytes.
    pub fn digest(&self) -> &str {
        &self.0.digest
    }
    /// Reads one bounded application chunk without sharing a seek cursor.
    pub fn chunk(&self, offset: u64, maximum: usize) -> std::io::Result<Vec<u8>> {
        let remaining = self
            .0
            .len
            .saturating_sub(offset)
            .min(maximum.min(65536) as u64) as usize;
        let mut bytes = vec![0u8; remaining];
        self.0.file.read_exact_at(&mut bytes, offset)?;
        Ok(bytes)
    }
}

impl WorkspaceCollectDelivery {
    /// Effect identity carried by this result.
    pub fn request_id(&self) -> &str {
        match self {
            Self::Json { request_id, .. } => request_id,
            Self::Candidate(candidate) => &candidate.request_id,
        }
    }

    /// Exact immutable body length.
    pub fn body_len(&self) -> u64 {
        match self {
            Self::Json { body, .. } => body.len() as u64,
            Self::Candidate(candidate) => candidate.body.len(),
        }
    }

    /// Reads at most one 64-KiB application chunk.
    pub fn body_chunk(&self, offset: u64, maximum: usize) -> std::io::Result<Vec<u8>> {
        match self {
            Self::Json { body, .. } => {
                let offset = usize::try_from(offset)
                    .map_err(|_| std::io::Error::from(ErrorKind::InvalidInput))?;
                let end = offset.saturating_add(maximum.min(65536)).min(body.len());
                Ok(body
                    .get(offset..end)
                    .ok_or(ErrorKind::InvalidInput)?
                    .to_vec())
            }
            Self::Candidate(candidate) => candidate.body.chunk(offset, maximum),
        }
    }
}

#[cfg(test)]
mod fixtures;

/// Headers for one collect result. JSON results carry no snapshot-pair headers.
impl WorkspaceCollectDelivery {
    pub fn delivery_headers(&self) -> Vec<CollectHeader> {
        delivery_headers(self)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn from_staged_file(
        request_id: String,
        head: SnapshotPair,
        previous_head: SnapshotPair,
        accepted_base: SnapshotPair,
        unstable: bool,
        file: File,
        path: PathBuf,
        len: u64,
        digest: String,
    ) -> Self {
        Self::Candidate(WorkspaceCandidate {
            request_id,
            head,
            previous_head,
            accepted_base,
            unstable,
            body: CandidateBody(Arc::new(StagedCandidate {
                file,
                path,
                len,
                digest,
            })),
        })
    }
}

impl CollectCommand {
    pub fn validate(body: &[u8]) -> Result<Self, &'static str> {
        validate_collect_command(body)
    }

    pub fn validate_value(value: &serde_json::Value) -> Result<Self, &'static str> {
        validate_collect_value(value)
    }

    pub fn store_directory(
        root: &Path,
        storage_ref: &str,
        volume_ref: &str,
        work_slot: &str,
    ) -> PathBuf {
        store_directory(root, storage_ref, volume_ref, work_slot)
    }

    pub fn is_base64url(byte: u8) -> bool {
        is_base64url(byte)
    }

    pub fn is_lowercase_hex(value: &str, len: usize) -> bool {
        is_lowercase_hex(value, len)
    }
}

pub fn delivery_headers(delivery: &WorkspaceCollectDelivery) -> Vec<CollectHeader> {
    match delivery {
        WorkspaceCollectDelivery::Json { body, .. } => vec![
            header("content-type", "application/json"),
            header("content-length", body.len().to_string()),
        ],
        WorkspaceCollectDelivery::Candidate(candidate) => {
            let digest = candidate.body.digest().to_string();
            vec![
                header("content-type", "application/octet-stream"),
                header("content-length", candidate.body.len().to_string()),
                header("x-openkit-request-id", candidate.request_id.clone()),
                header("x-openkit-head", candidate.head.wire()),
                header("x-openkit-previous-head", candidate.previous_head.wire()),
                header("x-openkit-accepted-base", candidate.accepted_base.wire()),
                header(
                    "x-openkit-unstable",
                    if candidate.unstable { "true" } else { "false" },
                ),
                header("x-openkit-sha256", digest),
                header("x-openkit-byte-length", candidate.body.len().to_string()),
            ]
        }
    }
}

fn header(name: &'static str, value: impl Into<String>) -> CollectHeader {
    CollectHeader {
        name,
        value: value.into(),
    }
}

/// Validates one raw command before any scan.
///
/// # Errors
///
/// Returns a static reason for a missing core member, a duplicate core member, a core value outside its closed set, or a body over the control ceiling. Unknown additive members are ignored and are not retained.
pub fn validate_collect_command(body: &[u8]) -> Result<CollectCommand, &'static str> {
    if body.len() > crate::contract::Contract::NANOHOST_CONTROL_IN_FLIGHT_BYTES {
        return Err("workspace.collect command invalid");
    }
    validate_json_depth(body)?;
    let mut decoder = serde_json::Deserializer::from_slice(body);
    decoder.disable_recursion_limit();
    let mut values = decoder.into_iter::<serde_json::Value>();
    let value = values
        .next()
        .ok_or(COMMAND_INVALID)?
        .map_err(|_| COMMAND_INVALID)?;
    if values.next().is_some() {
        return Err(COMMAND_INVALID);
    }
    reject_duplicate_core_members(body)?;
    validate_collect_value(&value)
}

pub fn validate_collect_value(value: &serde_json::Value) -> Result<CollectCommand, &'static str> {
    let object = value
        .as_object()
        .ok_or("workspace.collect command invalid")?;
    let request_id = required_string(object, "requestId")?;
    if !is_request_id(request_id) {
        return Err("workspace.collect command invalid");
    }
    let work_slot = required_string(object, "workSlot")?;
    let collection_id = required_string(object, "collectionId")?;
    if !is_identifier(work_slot) || !is_identifier(collection_id) {
        return Err("workspace.collect command invalid");
    }
    let storage_ref = required_string(object, "storageRef")?;
    let scope_digest = required_string(object, "scopeDigest")?;
    let sandbox_id = required_string(object, "sandboxId")?;
    let attachment_generation = object
        .get("attachmentGeneration")
        .and_then(serde_json::Value::as_u64)
        .filter(|generation| *generation > 0 && *generation <= 9_007_199_254_740_991)
        .ok_or(COMMAND_INVALID)?;
    if !crate::contract::Contract::valid_collection_identity(storage_ref, scope_digest, sandbox_id)
    {
        return Err(COMMAND_INVALID);
    }
    let mode = match required_string(object, "mode")? {
        "capture" => CollectMode::Capture,
        "baseline" => CollectMode::Baseline,
        _ => return Err(COMMAND_INVALID),
    };
    let (accepted_base, previous_head) = match mode {
        CollectMode::Capture => (
            required_pair(object, "acceptedBase")?,
            required_pair(object, "previousHead")?,
        ),
        CollectMode::Baseline => {
            if !object
                .get("acceptedBase")
                .is_some_and(serde_json::Value::is_null)
                || !object
                    .get("previousHead")
                    .is_some_and(serde_json::Value::is_null)
            {
                return Err(COMMAND_INVALID);
            }
            // Baseline never consults these capture-only fields.
            let absent = SnapshotPair {
                tree: String::new(),
                manifest: String::new(),
            };
            (absent.clone(), absent)
        }
    };
    let checks = object
        .get("checkValues")
        .and_then(serde_json::Value::as_object)
        .ok_or("workspace.collect command invalid")?;
    if !checks.contains_key("runtimeEnv") || !checks.contains_key("loopbackDigests") {
        return Err("workspace.collect command invalid");
    }
    let runtime_env = checks
        .get("runtimeEnv")
        .and_then(serde_json::Value::as_array)
        .ok_or("workspace.collect command invalid")?;
    if runtime_env.len() > RUNTIME_ENV_MAX_COUNT {
        return Err("workspace.collect command invalid");
    }
    let mut values = Vec::with_capacity(runtime_env.len());
    for entry in runtime_env {
        let value = entry
            .as_str()
            .filter(|value| {
                !value.is_empty() && !value.contains('\0') && value.len() <= RUNTIME_ENV_MAX_BYTES
            })
            .ok_or("workspace.collect command invalid")?;
        values.push(value.to_string());
    }
    let digests = checks
        .get("loopbackDigests")
        .and_then(serde_json::Value::as_array)
        .ok_or("workspace.collect command invalid")?;
    if digests.len() != 2 {
        return Err("workspace.collect command invalid");
    }
    let mut loopback_digests = [String::new(), String::new()];
    for (index, digest) in digests.iter().enumerate() {
        let digest = digest
            .as_str()
            .filter(|value| is_lowercase_hex(value, 64))
            .ok_or("workspace.collect command invalid")?;
        loopback_digests[index] = digest.to_string();
    }
    Ok(CollectCommand {
        storage_ref: storage_ref.to_string(),
        scope_digest: scope_digest.to_string(),
        attachment_generation,
        sandbox_id: sandbox_id.to_string(),
        mode,
        request_id: request_id.to_string(),
        work_slot: work_slot.to_string(),
        collection_id: collection_id.to_string(),
        accepted_base,
        previous_head,
        runtime_env: values,
        loopback_digests,
        native_provider_values: Vec::new(),
        native_provider_views: Vec::new(),
    })
}

const COMMAND_INVALID: &str = "workspace.collect command invalid";

/// Bounds all containers, including extensions, before a recursive parser runs.
fn validate_json_depth(body: &[u8]) -> Result<(), &'static str> {
    let mut depth = 0usize;
    let mut string = false;
    let mut escaped = false;
    for &byte in body {
        if string {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                string = false;
            }
        } else {
            match byte {
                b'"' => string = true,
                b'{' | b'[' => {
                    depth += 1;
                    if depth > 128 {
                        return Err(COMMAND_INVALID);
                    }
                }
                b'}' | b']' => {
                    depth = depth.checked_sub(1).ok_or(COMMAND_INVALID)?;
                }
                _ => {}
            }
        }
    }
    if string || depth != 0 {
        return Err(COMMAND_INVALID);
    }
    Ok(())
}

fn reject_duplicate_core_members(body: &[u8]) -> Result<(), &'static str> {
    let mut cursor = 0;
    skip_ws(body, &mut cursor)?;
    if cursor >= body.len() {
        return Err(COMMAND_INVALID);
    }
    scan_json(body, &mut cursor, 1)?;
    skip_ws(body, &mut cursor)?;
    if cursor != body.len() {
        return Err(COMMAND_INVALID);
    }
    Ok(())
}

fn scan_json(body: &[u8], cursor: &mut usize, schema: u8) -> Result<(), &'static str> {
    let byte = *body.get(*cursor).ok_or(COMMAND_INVALID)?;
    match byte {
        b'{' => scan_object(body, cursor, schema),
        b'[' => scan_array(body, cursor),
        b'"' => scan_string(body, cursor).map(|_| ()),
        b't' => scan_literal(body, cursor, b"true"),
        b'f' => scan_literal(body, cursor, b"false"),
        b'n' => scan_literal(body, cursor, b"null"),
        b'-' | b'0'..=b'9' => scan_number(body, cursor),
        _ => Err(COMMAND_INVALID),
    }
}

fn scan_object(body: &[u8], cursor: &mut usize, schema: u8) -> Result<(), &'static str> {
    expect_byte(body, cursor, b'{')?;
    skip_ws(body, cursor)?;
    if body.get(*cursor) == Some(&b'}') {
        *cursor += 1;
        return Ok(());
    }
    let mut seen = BTreeSet::new();
    loop {
        skip_ws(body, cursor)?;
        let key = scan_string(body, cursor)?;
        skip_ws(body, cursor)?;
        expect_byte(body, cursor, b':')?;
        skip_ws(body, cursor)?;
        let core = match schema {
            1 => CORE_MEMBERS,
            2 => &["tree", "manifest"],
            3 => &["runtimeEnv", "loopbackDigests"],
            _ => &[],
        };
        let child_schema = match (schema, key.as_str()) {
            (1, "acceptedBase" | "previousHead") => 2,
            (1, "checkValues") => 3,
            _ => 0,
        };
        if core.contains(&key.as_str()) && !seen.insert(key) {
            return Err(COMMAND_INVALID);
        }
        scan_json(body, cursor, child_schema)?;
        skip_ws(body, cursor)?;
        match body.get(*cursor) {
            Some(b',') => *cursor += 1,
            Some(b'}') => {
                *cursor += 1;
                return Ok(());
            }
            _ => return Err(COMMAND_INVALID),
        }
    }
}

fn scan_array(body: &[u8], cursor: &mut usize) -> Result<(), &'static str> {
    expect_byte(body, cursor, b'[')?;
    skip_ws(body, cursor)?;
    if body.get(*cursor) == Some(&b']') {
        *cursor += 1;
        return Ok(());
    }
    loop {
        skip_ws(body, cursor)?;
        scan_json(body, cursor, 0)?;
        skip_ws(body, cursor)?;
        match body.get(*cursor) {
            Some(b',') => *cursor += 1,
            Some(b']') => {
                *cursor += 1;
                return Ok(());
            }
            _ => return Err(COMMAND_INVALID),
        }
    }
}

fn scan_string(body: &[u8], cursor: &mut usize) -> Result<String, &'static str> {
    expect_byte(body, cursor, b'"')?;
    let mut out = String::new();
    while *cursor < body.len() {
        let byte = body[*cursor];
        match byte {
            b'"' => {
                *cursor += 1;
                return Ok(out);
            }
            b'\\' => {
                *cursor += 1;
                push_escape(body, cursor, &mut out)?;
            }
            0x00..=0x1F => return Err(COMMAND_INVALID),
            _ => push_utf8(body, cursor, &mut out)?,
        }
    }
    Err(COMMAND_INVALID)
}

fn push_escape(body: &[u8], cursor: &mut usize, out: &mut String) -> Result<(), &'static str> {
    let escaped = *body.get(*cursor).ok_or(COMMAND_INVALID)?;
    *cursor += 1;
    match escaped {
        b'"' | b'\\' | b'/' => out.push(escaped as char),
        b'b' => out.push('\u{0008}'),
        b'f' => out.push('\u{000c}'),
        b'n' => out.push('\n'),
        b'r' => out.push('\r'),
        b't' => out.push('\t'),
        b'u' => push_unicode(body, cursor, out)?,
        _ => return Err(COMMAND_INVALID),
    }
    Ok(())
}

fn push_unicode(body: &[u8], cursor: &mut usize, out: &mut String) -> Result<(), &'static str> {
    let unit = hex4(body, cursor)?;
    if (0xD800..=0xDBFF).contains(&unit) {
        if body.get(*cursor) != Some(&b'\\') || body.get(*cursor + 1) != Some(&b'u') {
            return Err(COMMAND_INVALID);
        }
        *cursor += 2;
        let low = hex4(body, cursor)?;
        if !(0xDC00..=0xDFFF).contains(&low) {
            return Err(COMMAND_INVALID);
        }
        let point = 0x10000 + (((unit as u32 - 0xD800) << 10) | (low as u32 - 0xDC00));
        out.push(char::from_u32(point).ok_or(COMMAND_INVALID)?);
    } else if (0xDC00..=0xDFFF).contains(&unit) {
        return Err(COMMAND_INVALID);
    } else {
        out.push(char::from_u32(unit as u32).ok_or(COMMAND_INVALID)?);
    }
    Ok(())
}

fn hex4(body: &[u8], cursor: &mut usize) -> Result<u16, &'static str> {
    if *cursor + 4 > body.len() {
        return Err(COMMAND_INVALID);
    }
    let text = std::str::from_utf8(&body[*cursor..*cursor + 4]).map_err(|_| COMMAND_INVALID)?;
    *cursor += 4;
    u16::from_str_radix(text, 16).map_err(|_| COMMAND_INVALID)
}

fn push_utf8(body: &[u8], cursor: &mut usize, out: &mut String) -> Result<(), &'static str> {
    let width = utf8_width(*body.get(*cursor).ok_or(COMMAND_INVALID)?).ok_or(COMMAND_INVALID)?;
    if *cursor + width > body.len() {
        return Err(COMMAND_INVALID);
    }
    let text = std::str::from_utf8(&body[*cursor..*cursor + width]).map_err(|_| COMMAND_INVALID)?;
    out.push_str(text);
    *cursor += width;
    Ok(())
}

fn utf8_width(byte: u8) -> Option<usize> {
    if byte < 0x80 {
        Some(1)
    } else if (0xC2..=0xDF).contains(&byte) {
        Some(2)
    } else if (0xE0..=0xEF).contains(&byte) {
        Some(3)
    } else if (0xF0..=0xF4).contains(&byte) {
        Some(4)
    } else {
        None
    }
}

fn scan_literal(body: &[u8], cursor: &mut usize, literal: &[u8]) -> Result<(), &'static str> {
    if body
        .get(*cursor..)
        .is_some_and(|rest| rest.starts_with(literal))
    {
        *cursor += literal.len();
        Ok(())
    } else {
        Err(COMMAND_INVALID)
    }
}

fn scan_number(body: &[u8], cursor: &mut usize) -> Result<(), &'static str> {
    if body.get(*cursor) == Some(&b'-') {
        *cursor += 1;
    }
    let start = *cursor;
    while body.get(*cursor).is_some_and(|byte| byte.is_ascii_digit()) {
        *cursor += 1;
    }
    if *cursor == start {
        return Err(COMMAND_INVALID);
    }
    if body.get(*cursor) == Some(&b'.') {
        *cursor += 1;
        let fraction = *cursor;
        while body.get(*cursor).is_some_and(|byte| byte.is_ascii_digit()) {
            *cursor += 1;
        }
        if *cursor == fraction {
            return Err(COMMAND_INVALID);
        }
    }
    if matches!(body.get(*cursor), Some(b'e' | b'E')) {
        *cursor += 1;
        if matches!(body.get(*cursor), Some(b'+' | b'-')) {
            *cursor += 1;
        }
        let exponent = *cursor;
        while body.get(*cursor).is_some_and(|byte| byte.is_ascii_digit()) {
            *cursor += 1;
        }
        if *cursor == exponent {
            return Err(COMMAND_INVALID);
        }
    }
    Ok(())
}

fn expect_byte(body: &[u8], cursor: &mut usize, expected: u8) -> Result<(), &'static str> {
    if body.get(*cursor) == Some(&expected) {
        *cursor += 1;
        Ok(())
    } else {
        Err(COMMAND_INVALID)
    }
}

fn skip_ws(body: &[u8], cursor: &mut usize) -> Result<(), &'static str> {
    while body
        .get(*cursor)
        .is_some_and(|byte| matches!(byte, b' ' | b'\n' | b'\r' | b'\t'))
    {
        *cursor += 1;
    }
    Ok(())
}

pub fn is_base64url(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_'
}

fn required_string<'a>(
    object: &'a serde_json::Map<String, serde_json::Value>,
    key: &str,
) -> Result<&'a str, &'static str> {
    object
        .get(key)
        .and_then(serde_json::Value::as_str)
        .ok_or(COMMAND_INVALID)
}

/// Stable private lookup scoped to association, volume, and slot across reattachment.
pub fn store_directory(
    root: &Path,
    storage_ref: &str,
    volume_ref: &str,
    work_slot: &str,
) -> PathBuf {
    use sha2::Digest;
    let framed = serde_json::to_vec(&[storage_ref, volume_ref, work_slot]).expect("string tuple");
    root.join(format!("{:x}", sha2::Sha256::digest(framed)))
}

pub fn required_pair(
    object: &serde_json::Map<String, serde_json::Value>,
    key: &str,
) -> Result<SnapshotPair, &'static str> {
    let pair = object
        .get(key)
        .and_then(serde_json::Value::as_object)
        .ok_or(COMMAND_INVALID)?;
    Ok(SnapshotPair {
        tree: pair_oid(pair, "tree")?,
        manifest: pair_oid(pair, "manifest")?,
    })
}

fn pair_oid(
    object: &serde_json::Map<String, serde_json::Value>,
    key: &str,
) -> Result<String, &'static str> {
    let value = object
        .get(key)
        .and_then(serde_json::Value::as_str)
        .filter(|value| is_lowercase_hex(value, OBJECT_ID_LEN))
        .ok_or(COMMAND_INVALID)?;
    Ok(value.to_string())
}

pub fn is_request_id(value: &str) -> bool {
    is_lowercase_hex(value, 64)
}

pub fn is_lowercase_hex(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

pub fn is_identifier(value: &str) -> bool {
    let mut bytes = value.bytes();
    match bytes.next() {
        Some(byte) if byte.is_ascii_alphanumeric() => {}
        _ => return false,
    }
    value.len() <= IDENTIFIER_MAX_BYTES
        && bytes.all(|byte| {
            byte.is_ascii_alphanumeric() || byte == b'.' || byte == b'_' || byte == b'-'
        })
}
