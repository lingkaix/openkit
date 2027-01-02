#!/usr/bin/env python3
"""Local filesystem tests for the App-update host helper."""

from __future__ import annotations

import errno
import fcntl
import hashlib
import importlib.util
import io
import json
import os
import subprocess
import shutil
import sys
import tempfile
import threading
import unittest
import urllib.parse
import uuid
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

HELPER_PATH = Path(__file__).with_name("app-update-helper.py")
REPO_ROOT = HELPER_PATH.resolve().parents[2]
HOST_ENV = dict(os.environ)
NODE_BIN = shutil.which("node") or "node"
PNPM_BIN = shutil.which("pnpm") or "pnpm"
COMMIT = "a" * 40
PREV_COMMIT = "c" * 40
HOST_OUTPUT_SCHEMA_PARSE = """
import { AppUpdateHostOutputSchema } from '@openkit/app-api-schemas';
import { readFileSync } from 'node:fs';
const parsed = AppUpdateHostOutputSchema.safeParse(JSON.parse(readFileSync(0, 'utf8')));
if (!parsed.success) {
  process.stderr.write(JSON.stringify(parsed.error.issues) + '\\n');
  process.exit(1);
}
"""
# Runs the helper's request and a simulated response through the real operation definition.
OPERATION_CONTRACT_PARSE = """
import { OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { readFileSync } from 'node:fs';
const { operationId, input, output, retired } = JSON.parse(readFileSync(0, 'utf8'));
const fail = (message) => {
  process.stderr.write(message + '\\n');
  process.exit(1);
};
for (const id of retired) if (Object.hasOwn(OPERATION_DEFINITIONS, id)) fail(`${id} is still an operation`);
if (!Object.hasOwn(OPERATION_DEFINITIONS, operationId)) fail(`${operationId} is not an operation`);
const definition = OPERATION_DEFINITIONS[operationId];
if (definition.binding !== 'json') fail(`${operationId} is not a JSON operation`);
for (const [label, schema, value] of [['input', definition.inputSchema, input], ['output', definition.outputSchema, output]]) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) fail(`${operationId} ${label}: ${JSON.stringify(parsed.error.issues)}`);
}
"""
OPERATIONS_PATH = "/api/app/operations/"
_CHECKED_CONTRACTS: Set[str] = set()
_SCHEMA_BUILT = False
_NANOCORE_BUILT = False
NANOCORE_DIR = REPO_ROOT / "apps" / "nanocore"

# Builds one really sealed backup with the shipped writer chain inside the backups root that
# the caller names, so the helper's inventory script is checked against real bytes, never a copy.
INVENTORY_SEAL_FIXTURE = """
import { prepareDatabases } from './dist/storage/boot-preparation.js';
import { captureDataRoot } from './dist/workspace/data-root-capture.js';
import { sealDataRootBackup } from './dist/workspace/data-root-backup.js';

const [root, backupId] = process.argv.slice(1);
const dataRoot = root + '-work/data';
const backupRoot = root + '/' + backupId;
await prepareDatabases(dataRoot, { freshInitialization: true });
const captured = await captureDataRoot({ dataRoot, backupRoot, earlier: null, isHeld: true });
await sealDataRootBackup({ backupId, backupRoot, captured, startedAt: '2026-12-26T00:00:00.000Z' });
"""


def _ensure_fresh_nanocore() -> None:
    global _NANOCORE_BUILT
    if _NANOCORE_BUILT:
        return
    completed = subprocess.run(
        [PNPM_BIN, "--filter", "@openkit/nanocore...", "--workspace-concurrency=1", "build"],
        cwd=str(REPO_ROOT),
        env=HOST_ENV,
        capture_output=True,
        text=True,
        check=False,
    )
    if completed.returncode != 0:
        raise AssertionError(
            "failed to build @openkit/nanocore: %s"
            % ((completed.stderr or completed.stdout).strip(),)
        )
    _NANOCORE_BUILT = True

# Canonical entity ids; the operation schemas refuse anything else.
TOKEN_ADMIN = "tok_00000000-0000-7000-8000-000000000001"
TOKEN_A = "tok_00000000-0000-7000-8000-00000000000a"
TOKEN_B = "tok_00000000-0000-7000-8000-00000000000b"
USER_ADMIN = "usr_00000000-0000-7000-8000-000000000001"
USER_OTHER = "usr_00000000-0000-7000-8000-000000000002"
SESSION_ADMIN = "auth_00000000-0000-7000-8000-000000000001"
DIGEST = "sha256:" + ("b" * 64)
OTHER_DIGEST = "sha256:" + ("d" * 64)
OTHER_COMMIT = "e" * 40
CONTAINER = "openkit-staging"
PREVIOUS = CONTAINER + "-previous"
JOURNAL_CONTAINER_ID = "f" * 64
APP_UPDATE_IDENTITY_DEST = "/run/openkit/app-update/id_ed25519"
APP_UPDATE_KNOWN_HOSTS_DEST = "/run/openkit/app-update/known_hosts"
IMAGE_ENTRYPOINT = ["tini", "--", "/usr/local/bin/openkit-app-entrypoint"]
RELEASE_IDENTITY_FILE = "/usr/local/lib/openkit/release-identity.json"
RELEASE_SOURCE = {
    "appDigest": DIGEST,
    "sourceCommit": COMMIT,
    "tag": "v0.1.0",
}
HTTPS_SAMPLE = "https://openrouter.ai/api/v1"

DOCKER_ENV_FILE_MAX_RECORD_BYTES = 65535
GO_KVFILE_WHITESPACE = "\t\n\v\f\r \x85\xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000"


def scan_docker_env_file_lines(data: bytes) -> List[bytes]:
    """Model Go bufio.ScanLines line framing and its scanner byte ceiling."""
    lines = []
    start = 0
    while True:
        newline = data.find(b"\n", start)
        if newline < 0:
            if start < len(data):
                token = data[start:]
                if len(token) > 65536:
                    raise ValueError("bufio.Scanner: token too long")
                if token.endswith(b"\r"):
                    token = token[:-1]
                lines.append(token)
            return lines
        if newline - start + 1 > 65536:
            raise ValueError("bufio.Scanner: token too long")
        token = data[start:newline]
        if token.endswith(b"\r"):
            token = token[:-1]
        lines.append(token)
        start = newline + 1


def parse_docker_kvfile(data: bytes, lookup: Optional[Dict[str, str]] = None) -> List[str]:
    """Model docker/cli kvfile.ParseFromReader closely enough for this boundary.

    The oracle handles strict UTF-8, first-line BOM removal, Go unicode.IsSpace
    left-trimming and key rejection, empty/# line skipping, the first '=' cut,
    and the Docker non-empty-key validation. Bare keys resolve only through the
    explicit lookup mapping, matching the CLI's host-environment lookup shape.
    """
    lookup = lookup or {}
    entries = []
    for line_number, raw in enumerate(scan_docker_env_file_lines(data)):
        if line_number == 0:
            raw = raw.removeprefix(b"\xef\xbb\xbf")
        try:
            decoded = raw.decode("utf-8", "strict")
        except UnicodeDecodeError as error:
            raise ValueError("env file contains invalid utf8 bytes") from error
        line = decoded.lstrip(GO_KVFILE_WHITESPACE)
        if not line or line.startswith("#"):
            continue
        key, separator, value = line.partition("=")
        if not key or "\0" in key or any(char in GO_KVFILE_WHITESPACE for char in key):
            raise ValueError("invalid environment variable")
        if separator:
            entries.append(line)
        elif key in lookup:
            entries.append(key + "=" + lookup[key])
    return entries


def token_record(**overrides) -> dict:
    record = {
        "expiresAt": "2099-09-10T00:00:00.000Z",
        "issuedAt": "2026-09-10T00:00:00.000Z",
        "lastUsedAt": None,
        "lastUsedEntry": None,
        "lastUsedSource": None,
        "ownerUserId": USER_ADMIN,
        "predecessorTokenId": None,
        "revokedAt": None,
        "rotatedGraceExpiresAt": None,
        "scope": "server-admin",
        "status": "active",
        "tokenId": TOKEN_ADMIN,
        "workspaceIds": [],
    }
    record.update(overrides)
    return record


def credential_inventory(*records, administrator: bool = True) -> dict:
    """credential.list response: access-token rows plus non-token rows the helper must skip."""
    items = [
        {"kind": "access-token", "id": record.get("tokenId"), "record": record, "integrationId": None}
        for record in records
    ]
    items.append(
        {
            "kind": "auth-session",
            "id": SESSION_ADMIN,
            "issuedAt": "2026-09-10T00:00:00.000Z",
            "expiresAt": "2026-09-11T00:00:00.000Z",
            "status": "active",
            "current": False,
        }
    )
    return {"items": items, "canManageServerCredentials": administrator}


def credential_inventory_current(*records, administrator: bool = True) -> dict:
    """credential.list answer in the shape of a current Core, with additive delegation content."""
    inventory = credential_inventory(*records, administrator=administrator)
    for item in inventory["items"]:
        if item.get("kind") == "access-token" and (item.get("record") or {}).get("scope") == "server-admin":
            item["operationsDelegation"] = {"enabled": False, "canGrant": True, "canRevoke": True}
    inventory["canManageOperationsDelegation"] = False
    return inventory


RETAINED_TOKENS = credential_inventory(token_record(tokenId=TOKEN_B), token_record(tokenId=TOKEN_A))
BOOT_SUBSYSTEM_NAMES = (
    "config",
    "knowledgeIndex",
    "llmGateway",
    "policy",
    "scheduler",
    "storage",
    "vault",
)
CRITICAL_SUBSYSTEM_NAMES = frozenset({"config", "policy", "storage"})
PREVIOUS_BOOT_ID = "boot_11111111-1111-4111-8111-111111111111"
CANDIDATE_BOOT_ID = "boot_22222222-2222-4222-8222-222222222222"


def boot_reason(code: str, message: str, blocks: Optional[List[str]] = None) -> dict:
    return {"blocks": list(blocks or []), "code": code, "message": message}


def ready_boot_subsystems(**overrides) -> dict:
    subsystems = {name: {"reasons": [], "state": "ready"} for name in BOOT_SUBSYSTEM_NAMES}
    subsystems.update(overrides)
    return subsystems


def typed_boot(boot_id: str, accepting: Optional[bool] = None, overall: Optional[str] = None, **subsystem_overrides) -> dict:
    subsystems = ready_boot_subsystems(**subsystem_overrides)
    has_critical = any(
        subsystems[name]["state"] == "failed" for name in CRITICAL_SUBSYSTEM_NAMES
    )
    has_nonready = any(item["state"] != "ready" for item in subsystems.values())
    computed_overall = "failed" if has_critical else ("degraded" if has_nonready else "ready")
    return {
        "acceptingProductWork": (not has_critical) if accepting is None else accepting,
        "bootId": boot_id,
        "overall": computed_overall if overall is None else overall,
        "subsystems": subsystems,
    }


def api_error(code: str, message: str = "NanoHost runtime target is unavailable.") -> dict:
    return {"code": code, "message": message, "protocolVersion": "0.1.0"}


def load_helper():
    spec = importlib.util.spec_from_file_location("app_update_helper", HELPER_PATH)
    if spec is None or spec.loader is None:
        raise FileNotFoundError(HELPER_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class RecordingEffects:
    """Captures argv and returns canned Docker/systemd/git results."""

    def __init__(self) -> None:
        self.calls: List[List[str]] = []
        self.env_calls: List[Dict[str, str]] = []
        self.env_file_calls: List[Dict[str, Any]] = []
        self.http_calls: List[str] = []
        self.active_units: Dict[str, str] = {}
        self.image_id = DIGEST
        self.pull_digest = DIGEST
        self.inspect_image = DIGEST
        self.repo_digests = ["ghcr.io/example/openkit-app@" + DIGEST]
        self.container_running = True
        self.nanohost_ready = True
        self.nanohost_identity = "staging-nanohost-a2"
        self.nanohost_deployment = "staging-a2"
        self.nanohost_generation = 7
        self.nanohost_identity_after: Optional[str] = None
        self.nanohost_generation_after: Optional[int] = None
        self.nanohost_ready_after: Optional[bool] = None
        self.nanohost_http: Optional[Tuple[int, Any]] = None
        self.boot_id = PREVIOUS_BOOT_ID
        self.accepting_product_work = True
        self.accepting_product_work_after: Optional[bool] = None
        self.blocking_reasons: List[dict] = []
        self.boot_payload_before: Optional[dict] = None
        self.boot_payload_after: Optional[dict] = None
        self.diagnostics_status = 200
        self.applied_migrations = ["core_0000_setup"]
        self.candidate_journal_entries: Dict[str, List[str]] = {}
        self.missing_candidate_journal: Optional[str] = None
        self.tokens = json.loads(json.dumps(RETAINED_TOKENS))
        self.status_probe: Optional[dict] = None
        self.fail_commands: Dict[str, int] = {}
        self.replaced = False
        self.candidate_boot_id = CANDIDATE_BOOT_ID
        self.pull_error: Optional[str] = None
        self.privileged = False
        self.runtime = "runc"
        self.devices: List[dict] = []
        self.extract_empty = False
        self.fail_candidate_run = False
        self.candidate_run_stderr = "candidate run failed before container creation"
        self.containers: Set[str] = {CONTAINER}
        self.running: Set[str] = {CONTAINER}
        self.root: Optional[Path] = None
        self.data_root = "/tmp/data"
        self.web_root = "/tmp/web"
        self.vault_key = "/tmp/vault.key"
        self.nanohost_dir = "/tmp/nanohost"
        self.caddyfile = "/tmp/app.Caddyfile"
        self.ssh_identity = "/tmp/id_ed25519"
        self.ssh_known_hosts = "/tmp/known_hosts"
        self.omit_app_update_ssh = False
        self.ssh_rw = False
        self.extra_mounts: List[dict] = []
        self.release_tag_digest = DIGEST
        self.release_version_digest = DIGEST
        self.release_sha_digest = DIGEST
        self.ls_remote_commit = COMMIT
        self.real_ls_remote = False
        self.fail_restore_stop = False
        self.diagnostics_payloads: List[dict] = []
        self.tokens_after: Optional[dict] = None
        # Set only by cases that serve a deliberately malformed inventory.
        self.tokens_contract_invalid = False
        self.log_config: Optional[dict] = None
        # Image id -> release-identity.json object. None means the file is absent.
        # An id that is omitted gets the default v0.1.0 identity so same-series updates stay proved.
        self.release_identities: Dict[str, Optional[dict]] = {}
        self.absent_images: Set[str] = set()
        self.transient_target_inspect_failures = 0
        # The next N digest-pinned image inspects publish a different RepoDigest.
        self.target_repo_digest_misses = 0
        self.pulled_images: Set[str] = set()
        self.created_images: Dict[str, str] = {}
        self.inspect_by_reference: Dict[str, dict] = {}
        self.repo_tags: List[str] = []
        self.image_env: Optional[List[str]] = None
        self.container_env_extra: List[str] = []
        self._inspect_reference: Optional[str] = None
        self.candidate_starting_ticks = 0
        self.candidate_unready_ticks = 0
        self.candidate_dies_after_starting = False
        self.sleep_calls = 0

    def bind(self, root: Path) -> None:
        self.root = root
        self.data_root = str(root / "data")
        self.web_root = str(root / "web")
        self.vault_key = str(root / "secrets" / "openkit-vault.key")
        self.nanohost_dir = str(root / "secrets" / "nanohost")
        self.caddyfile = str(root / "app.Caddyfile")
        self.ssh_identity = str(root / "secrets" / "app-update" / "id_ed25519")
        self.ssh_known_hosts = str(root / "secrets" / "app-update" / "known_hosts")
        self.containers = {CONTAINER}
        self.running = {CONTAINER}

    def sleep(self, seconds: float) -> None:
        self.sleep_calls += 1
        if self.replaced:
            if self.candidate_starting_ticks > 0:
                self.candidate_starting_ticks -= 1
                if self.candidate_starting_ticks == 0 and self.candidate_dies_after_starting:
                    self.container_running = False
                    self.running.discard(CONTAINER)
            elif self.candidate_unready_ticks > 0:
                self.candidate_unready_ticks -= 1
        return None

    def _container_payload(self) -> dict:
        image = self.image_id if self.replaced else self.inspect_image
        payload = {
            "Id": "1" * 64,
            "Name": "/" + CONTAINER,
            "Image": image,
            "State": {"Running": self.container_running},
            "Config": {
                "Cmd": [],
                "Entrypoint": IMAGE_ENTRYPOINT,
                "Env": [
                    "OPENKIT_CORE_MODE=server",
                    "OPENKIT_DATA_ROOT=/data/openkit",
                    "CADDY_HTTP_PORT=7080",
                    "OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:14318",
                    *self.container_env_extra,
                ],
                "Healthcheck": {
                    "Test": [
                        "CMD-SHELL",
                        'curl -fsS -H "Host: openkit.example" http://127.0.0.1:7080/ | grep -Fq "<div id=\\"root\\"></div>"',
                    ]
                },
            },
            "HostConfig": {
                "CapAdd": None,
                "CapDrop": None,
                "Devices": self.devices,
                "LogConfig": self.log_config
                if self.log_config is not None
                else {"Type": "json-file", "Config": {"max-file": "5", "max-size": "10m"}},
                "NetworkMode": "host",
                "PidMode": "",
                "PortBindings": {},
                "Privileged": self.privileged,
                "RestartPolicy": {"MaximumRetryCount": 0, "Name": "unless-stopped"},
                "Runtime": self.runtime,
            },
            "Mounts": [
                {"Destination": "/data/openkit", "RW": True, "Source": self.data_root, "Type": "bind"},
                {
                    "Destination": "/data/openkit.backups",
                    "RW": True,
                    "Source": self.data_root + ".backups",
                    "Type": "bind",
                },
                {
                    "Destination": "/run/nanohost-credentials",
                    "RW": True,
                    "Source": self.nanohost_dir,
                    "Type": "bind",
                },
                {"Destination": "/srv/web", "RW": False, "Source": self.web_root, "Type": "bind"},
                {
                    "Destination": "/etc/caddy/Caddyfile",
                    "RW": False,
                    "Source": self.caddyfile,
                    "Type": "bind",
                },
                {
                    "Destination": "/run/secrets/openkit-vault.key",
                    "RW": False,
                    "Source": self.vault_key,
                    "Type": "bind",
                },
            ],
        }
        if not self.omit_app_update_ssh:
            payload["Mounts"].extend(
                [
                    {
                        "Destination": APP_UPDATE_IDENTITY_DEST,
                        "RW": bool(self.ssh_rw),
                        "Source": self.ssh_identity,
                        "Type": "bind",
                    },
                    {
                        "Destination": APP_UPDATE_KNOWN_HOSTS_DEST,
                        "RW": bool(self.ssh_rw),
                        "Source": self.ssh_known_hosts,
                        "Type": "bind",
                    },
                ]
            )
        if self.extra_mounts:
            payload["Mounts"].extend(self.extra_mounts)
        return payload

    def _image_payload(self) -> dict:
        image_id = self.image_id
        repo_digests = list(self.repo_digests)
        repo_tags = list(self.repo_tags)
        env = None if self.image_env is None else list(self.image_env)
        reference = self._inspect_reference
        if reference and reference in self.inspect_by_reference:
            spec = self.inspect_by_reference[reference]
            image_id = spec.get("id", image_id)
            if "repo_digests" in spec:
                repo_digests = list(spec["repo_digests"])
            if "repo_tags" in spec:
                repo_tags = list(spec["repo_tags"])
            if "env" in spec:
                env = list(spec["env"])
        elif reference:
            digest = reference.split("@", 1)[1] if "@" in reference else reference
            if digest in self.release_identities and digest != self.image_id:
                image_id = digest
                repo_digests = ["ghcr.io/example/openkit-app@" + digest]
        payload = {
            "Config": {"Cmd": [], "Entrypoint": IMAGE_ENTRYPOINT},
            "Id": image_id,
            "RepoDigests": repo_digests,
        }
        if repo_tags:
            payload["RepoTags"] = repo_tags
        if env is not None:
            payload["Config"]["Env"] = env
        return payload

    def _release_identity_document(self, image: str) -> Optional[dict]:
        key = image.split("@", 1)[1] if "@" in image else image
        if key in self.release_identities:
            return self.release_identities[key]
        if image in self.release_identities:
            return self.release_identities[image]
        return {
            "releaseTag": RELEASE_SOURCE["tag"],
            "sourceCommit": RELEASE_SOURCE["sourceCommit"],
        }

    def _record_command(self, argv: List[str]) -> None:
        self.calls.append(list(argv))
        self.env_calls.append(dict(os.environ))
        call_index = len(self.calls) - 1
        for index, arg in enumerate(argv[:-1]):
            if arg == "--env-file":
                env_file = argv[index + 1]
                metadata = os.lstat(env_file)
                directory_metadata = os.lstat(os.path.dirname(env_file))
                self.env_file_calls.append(
                    {
                        "callIndex": call_index,
                        "path": env_file,
                        "directory": os.path.dirname(env_file),
                        "data": Path(env_file).read_bytes(),
                        "mode": metadata.st_mode & 0o777,
                        "directoryMode": directory_metadata.st_mode & 0o777,
                    }
                )
                break

    def run(
        self, argv: List[str], timeout: Optional[float] = None
    ) -> Tuple[int, str, str]:
        self._record_command(argv)
        if argv and argv[0] in self.fail_commands:
            return self.fail_commands[argv[0]], "", "failed"
        joined = " ".join(argv)
        if argv[:1] == ["systemd-run"]:
            unit = _flag_value(argv, "--unit")
            if unit:
                self.active_units[unit if unit.endswith(".service") else unit + ".service"] = (
                    "activating"
                )
            return 0, "", ""
        if argv[:2] == ["systemctl", "is-active"]:
            unit = argv[-1]
            return (0, self.active_units.get(unit, "inactive") + "\n", "")
        if argv[:3] == ["docker", "image", "inspect"]:
            reference = argv[-1]
            digest = reference.split("@", 1)[1] if "@" in reference else reference
            if digest in self.absent_images and digest not in self.pulled_images:
                return 1, "", "No such image"
            if self.transient_target_inspect_failures > 0 and "@" in reference:
                self.transient_target_inspect_failures -= 1
                return 1, "", "transient image inspect failure"
            if self.target_repo_digest_misses > 0 and "@" in reference:
                self.target_repo_digest_misses -= 1
                requested = reference.split("@", 1)[1]
                foreign = "sha256:" + ("c" * 64)
                if foreign == requested:
                    foreign = "sha256:" + ("d" * 64)
                payload = {
                    "Config": {"Cmd": [], "Entrypoint": list(IMAGE_ENTRYPOINT)},
                    "Id": requested,
                    "RepoDigests": ["ghcr.io/example/openkit-app@" + foreign],
                }
                return 0, json.dumps(payload), ""
            self._inspect_reference = reference
            return 0, json.dumps(self._image_payload()), ""
        if argv[:3] == ["docker", "buildx", "imagetools"]:
            reference = argv[4] if len(argv) > 4 else ""
            if ":sha-" in reference:
                return 0, json.dumps(self.release_sha_digest) + "\n", ""
            if reference.endswith(":0.1.0") or reference.rsplit(":", 1)[-1] == RELEASE_SOURCE["tag"][1:]:
                return 0, json.dumps(self.release_version_digest) + "\n", ""
            return 0, json.dumps(self.release_tag_digest) + "\n", ""
        if argv[:2] == ["docker", "ps"]:
            names = self.containers if "-a" in argv else self.running
            return 0, "\n".join(sorted(names)) + ("\n" if names else ""), ""
        if argv[:2] == ["docker", "inspect"]:
            name = argv[-1]
            if name not in self.containers:
                return 1, "", "No such object"
            return 0, json.dumps(self._container_payload()), ""
        if argv[:2] == ["docker", "info"]:
            return 0, str(self.root) + "\n", ""
        if argv[:2] == ["docker", "pull"]:
            if self.pull_error:
                return 1, "", self.pull_error
            ref = argv[-1]
            if "@" in ref:
                self.pulled_images.add(ref.split("@", 1)[1])
            return 0, self.pull_digest, ""
        if argv[:2] == ["docker", "create"]:
            if "--pull" in argv:
                self.created_images[JOURNAL_CONTAINER_ID] = argv[-1]
                return 0, JOURNAL_CONTAINER_ID + "\n", ""
            return 0, "extract-ctr\n", ""
        if argv[:2] == ["docker", "cp"]:
            dest = Path(argv[-1])
            remote = argv[2]
            if remote.endswith(RELEASE_IDENTITY_FILE):
                container = remote.split(":", 1)[0]
                document = self._release_identity_document(self.created_images.get(container, ""))
                if document is None:
                    return 1, "", "No such file"
                dest.write_text(json.dumps(document) + "\n", encoding="utf-8")
                return 0, "", ""
            if argv[2].endswith("/meta/_journal.json"):
                container, journal = argv[2].split(":", 1)
                scope = journal.split("/drizzle/", 1)[1].rsplit("/meta/_journal.json", 1)[0]
                tags = ["0000_setup"]
                if container == JOURNAL_CONTAINER_ID:
                    if scope == self.missing_candidate_journal:
                        return 1, "", "No such file"
                    tags = self.candidate_journal_entries.get(scope, tags)
                entries = [{"idx": index, "tag": tag, "when": index + 1} for index, tag in enumerate(tags)]
                dest.write_text(json.dumps({"entries": entries}), encoding="utf-8")
                return 0, "", ""
            dest.mkdir(parents=True, exist_ok=True)
            if not self.extract_empty:
                (dest / "index.html").write_text('<div id="root"></div>\n', encoding="utf-8")
            return 0, "", ""
        if argv[:2] == ["docker", "run"] and "--rm" in argv:
            return 0, "smoke-ok\n", ""
        if argv[:2] == ["docker", "rename"] and len(argv) >= 4:
            source, dest = argv[2], argv[3]
            if source not in self.containers:
                return 1, "", "No such container"
            if dest in self.containers:
                return 1, "", "Conflict. The container name is already in use"
            self.containers.discard(source)
            self.containers.add(dest)
            if source in self.running:
                self.running.discard(source)
                self.running.add(dest)
            return 0, "", ""
        if argv[:2] == ["docker", "stop"]:
            name = argv[-1]
            if name not in self.containers:
                return 1, "", "No such container"
            if self.fail_restore_stop and len(argv) >= 4 and argv[3] == "30":
                return 1, "", "candidate stop failed"
            self.running.discard(name)
            return 0, "", ""
        if argv[:2] == ["docker", "rm"]:
            name = argv[-1]
            self.running.discard(name)
            self.containers.discard(name)
            return 0, "", ""
        if argv[:2] == ["docker", "start"]:
            self.running.add(argv[-1])
            self.containers.add(argv[-1])
            return 0, "", ""
        if argv[:2] == ["docker", "exec"]:
            if self.replaced and self.container_running and self.candidate_starting_ticks > 0:
                return 0, "starting\n", ""
            return 1, "", ""
        if argv[:2] == ["docker", "run"] and "--detach" in argv:
            if self.fail_candidate_run:
                return 1, "", self.candidate_run_stderr
            self.replaced = True
            self.containers.add(CONTAINER)
            self.running.add(CONTAINER)
            return 0, "new-container\n", ""
        if "ls-remote" in argv:
            if self.real_ls_remote:
                completed = subprocess.run(
                    list(argv),
                    capture_output=True,
                    text=True,
                    timeout=timeout or 60,
                    check=False,
                )
                return completed.returncode, completed.stdout, completed.stderr
            tag_ref = argv[-1]
            return 0, "%s\t%s\n" % (self.ls_remote_commit, tag_ref), ""
        return 0, "", ""


    def http_json(self, url: str, headers: Optional[dict] = None, timeout: Optional[float] = None, method: str = "GET", body=None):
        self.http_calls.append(url)
        if url.endswith("/api/app/operations/app-update.preflight"):
            if method != "POST" or body != {}:
                raise AssertionError("Preflight must use its canonical empty-input binding.")
            return getattr(self, "preflight_http", (200, getattr(self, "preflight", idle_preflight())))
        if url.endswith("/api/app/operations/diagnostics.app"):
            if self.replaced and (
                not self.container_running
                or self.candidate_starting_ticks > 0
                or self.candidate_unready_ticks > 0
            ):
                return 0, None
            if self.diagnostics_status != 200:
                return self.diagnostics_status, None
            if self.replaced and self.boot_payload_after is not None:
                boot = self.boot_payload_after
            elif not self.replaced and self.boot_payload_before is not None:
                boot = self.boot_payload_before
            else:
                accepting = self.accepting_product_work
                if self.replaced and self.accepting_product_work_after is not None:
                    accepting = self.accepting_product_work_after
                boot_id = self.candidate_boot_id if self.replaced else self.boot_id
                subsystems = ready_boot_subsystems(
                    storage={"reasons": list(self.blocking_reasons), "state": "ready"}
                )
                boot = {
                    "acceptingProductWork": accepting,
                    "bootId": boot_id,
                    "overall": "ready",
                    "subsystems": subsystems,
                }
            payload = {"boot": boot}
            self.diagnostics_payloads.append(payload)
            return 200, payload
        if url.endswith("/api/app/operations/storage.layout-report"):
            if method != "POST" or body != {}:
                raise AssertionError("Layout report must use its canonical empty-input binding.")
            return 200, {"serverDb": {"appliedMigrations": list(self.applied_migrations)}}
        if url.endswith("/api/app/operations/workspace.list"):
            return 403, None
        if url.endswith("/api/app/operations/token.list"):
            raise AssertionError("token.list was retired; the helper must read credential.list.")
        if url.endswith("/api/app/operations/credential.list"):
            if method != "POST" or body != {}:
                raise AssertionError("Credential inventory must use its canonical JSON binding.")
            inventory = self.tokens_after if self.replaced and self.tokens_after is not None else self.tokens
            if not self.tokens_contract_invalid:
                assert_operation_contract(url, body, inventory)
            return 200, inventory
        if url.endswith("/api/app/operations/nanohost.runtime-target"):
            if method != "POST" or body != {}:
                raise AssertionError("RuntimeTarget must use its canonical JSON binding.")
            if self.nanohost_http is not None:
                return self.nanohost_http
            identity = self.nanohost_identity
            generation = self.nanohost_generation
            ready = self.nanohost_ready
            if self.replaced:
                if self.nanohost_identity_after is not None:
                    identity = self.nanohost_identity_after
                if self.nanohost_generation_after is not None:
                    generation = self.nanohost_generation_after
                elif identity is not None:
                    generation = self.nanohost_generation + 1
                if self.nanohost_ready_after is not None:
                    ready = self.nanohost_ready_after
            if identity is None:
                return 404, api_error("nanohost_runtime_target_not_found")
            return 200, {
                "connectionGeneration": generation,
                "deploymentId": self.nanohost_deployment,
                "freshEmpty": True,
                "identityId": identity,
                "observedAt": "2026-09-10T00:00:00.000Z",
                "predecessorFenced": True,
                "ready": ready,
            }
        if "/api/app/operations/app-update.status" in url:
            return 200, self.status_probe or {"requestId": body["requestId"]}
        return 200, {"status": "ok"}


def _flag_value(argv: List[str], flag: str) -> Optional[str]:
    if flag in argv:
        index = argv.index(flag)
        if index + 1 < len(argv):
            return argv[index + 1]
    prefix = flag + "="
    for item in argv:
        if item.startswith(prefix):
            return item[len(prefix) :]
    return None


def write_config(root: Path, **overrides) -> Path:
    data_root = root / "data"
    receipts = root / "receipts"
    secrets = root / "secrets"
    web = root / "web"
    previous_web = web / PREV_COMMIT
    data_root.mkdir(exist_ok=True)
    (data_root / "config").mkdir(exist_ok=True)
    (data_root / "config" / "server.jsonc").write_text(
        '{ // keep https intact\n  "baseUrl": "%s"\n}\n' % HTTPS_SAMPLE,
        encoding="utf-8",
    )
    receipts.mkdir(exist_ok=True)
    secrets.mkdir(exist_ok=True)
    (secrets / "nanohost").mkdir(exist_ok=True)
    (secrets / "openkit-vault.key").write_text("vault-placeholder\n", encoding="utf-8")
    app_update_secrets = secrets / "app-update"
    app_update_secrets.mkdir(exist_ok=True)
    (app_update_secrets / "id_ed25519").write_bytes(b"test-ed25519-placeholder\n")
    (app_update_secrets / "known_hosts").write_text("github.com ssh-ed25519 AAAA\n", encoding="utf-8")
    (root / "app.Caddyfile").write_text("http://127.0.0.1:7080 {\n}\n", encoding="utf-8")
    previous_web.mkdir(parents=True, exist_ok=True)
    (previous_web / "index.html").write_text("previous-web\n", encoding="utf-8")
    current = web / "current"
    if current.exists() or current.is_symlink():
        current.unlink()
    current.symlink_to(PREV_COMMIT)
    (root / "update.lock").write_bytes(b"")
    config = {
        "schemaVersion": 1,
        "containerName": CONTAINER,
        "dataRoot": str(data_root),
        "receiptDir": str(receipts),
        "lockPath": str(root / "update.lock"),
        "sourceRepository": "https://example.invalid/openkit.git",
        "imageRepository": "ghcr.io/example/openkit-app",
        "appBaseUrl": "http://127.0.0.1:4317",
        "helperArgv": ["/usr/bin/python3", str(HELPER_PATH)],
        "adminTokenFile": str(root / "token"),
        "webAssetsDir": str(web),
        "vaultKeyFile": str(secrets / "openkit-vault.key"),
        "nanohostCredentialsDir": str(secrets / "nanohost"),
        "caddyfile": str(root / "app.Caddyfile"),
        "compatibility": {
            "appliedMigrations": ["core_0000_setup"],
            "candidate": RELEASE_SOURCE,
            "currentImageId": DIGEST,
        },
    }
    config.update(overrides)
    (root / "token").write_text("token-not-a-raw-product-secret\n", encoding="utf-8")
    path = root / "helper.json"
    path.write_text(json.dumps(config), encoding="utf-8")
    os.chmod(path, 0o600)
    return path


def invoke(
    module,
    payload: dict,
    config_path: Path,
    effects: Optional[RecordingEffects] = None,
    now: Optional[Callable[[], float]] = None,
    stdin_bytes: Optional[bytes] = None,
    extra_argv: Optional[List[str]] = None,
    environ: Optional[dict] = None,
) -> Tuple[int, dict]:
    stdout = io.StringIO()
    argv = ["app-update-helper.py", "--config", str(config_path)]
    if extra_argv:
        argv.extend(extra_argv)
    raw = stdin_bytes if stdin_bytes is not None else (json.dumps(payload) + "\n").encode("utf-8")
    code = module.main(
        argv=argv,
        stdin=io.BytesIO(raw),
        stdout=stdout,
        effects=effects or RecordingEffects(),
        now=now or (lambda: 1_000_000.0),
        environ=environ or {},
    )
    text = stdout.getvalue()
    body = json.loads(text) if text else {}
    assert_closed_host_output(module, body)
    return code, body


def _ensure_fresh_app_api_schemas() -> None:
    global _SCHEMA_BUILT
    if _SCHEMA_BUILT:
        return
    completed = subprocess.run(
        [PNPM_BIN, "--filter", "@openkit/app-api-schemas...", "build"],
        cwd=str(REPO_ROOT),
        env=HOST_ENV,
        capture_output=True,
        text=True,
        check=False,
    )
    if completed.returncode != 0:
        raise AssertionError(
            "failed to build @openkit/app-api-schemas: %s"
            % ((completed.stderr or completed.stdout).strip(),)
        )
    _SCHEMA_BUILT = True


def assert_operation_contract(url: str, request_body: Any, response_body: Any) -> None:
    """Validate a helper request and its simulated response against the named NanoCore operation."""
    path = urllib.parse.urlsplit(url).path
    if not path.startswith(OPERATIONS_PATH):
        raise AssertionError("not an App operation path: %s" % path)
    payload = {
        "operationId": path[len(OPERATIONS_PATH):],
        "input": request_body,
        "output": response_body,
        "retired": ["token.list", "token.revoke"],
    }
    key = json.dumps(payload, sort_keys=True)
    if key in _CHECKED_CONTRACTS:
        return
    _ensure_fresh_app_api_schemas()
    completed = subprocess.run(
        [NODE_BIN, "--input-type=module", "-e", OPERATION_CONTRACT_PARSE],
        input=json.dumps(payload),
        cwd=str(REPO_ROOT),
        env=HOST_ENV,
        capture_output=True,
        text=True,
        check=False,
    )
    if completed.returncode != 0:
        raise AssertionError("operation contract mismatch: %s" % (completed.stderr.strip() or completed.stdout.strip()))
    _CHECKED_CONTRACTS.add(key)


def assert_closed_host_output(module, body: dict) -> None:
    if "okt_" in json.dumps(body):
        raise AssertionError("host output leaked a raw secret shape")
    _ensure_fresh_app_api_schemas()
    completed = subprocess.run(
        [NODE_BIN, "--input-type=module", "-e", HOST_OUTPUT_SCHEMA_PARSE],
        input=json.dumps(body),
        cwd=str(REPO_ROOT),
        env=HOST_ENV,
        capture_output=True,
        text=True,
        check=False,
    )
    if completed.returncode != 0:
        raise AssertionError(
            "host output failed AppUpdateHostOutputSchema: %s body=%s"
            % (completed.stderr.strip() or completed.stdout.strip(), body)
        )
    if isinstance(body.get("error"), dict) and "stage" not in body:
        if set(body) != {"error", "helperSha256"}:
            raise AssertionError("coded error requires exactly error and helperSha256")
        return
    expected = "running" if body["stage"] in module.IN_PROGRESS_STAGES else body["stage"]
    if body["outcome"] != expected:
        raise AssertionError("outcome %s does not collapse from %s" % (body["outcome"], body["stage"]))
    if body["stage"] in {"prepared", "launching", "applying"} and body.get("predicates") is not None:
        raise AssertionError("predicates must be JSON null before verification: %s" % body.get("predicates"))


def _prepare_parent_receipt(module, root: Path):
    """Read the retained base-version fixture without requiring Git history in CI."""
    config_path = write_config(root)
    effects = RecordingEffects()
    effects.bind(root)
    raw = HELPER_PATH.with_name("app-update-parent-receipt.fixture.json").read_bytes()
    request_id = json.loads(raw)["requestId"]
    (root / "receipts" / (request_id + ".json")).write_bytes(raw)
    code, body = invoke(module, {"op": "status", "requestId": request_id}, config_path, effects=effects)
    return config_path, effects, code, body


def complete_issue_history(payload: bytes) -> bytes:
    """Build a complete on-disk history fixture without receipt host effects."""
    digest = hashlib.sha256(b"complete\n" + payload).hexdigest().encode("ascii")
    return payload + b"# issued-ids-v1 complete " + digest + b"\n"


def _prepare(module, root: Path, source=None, expected=DIGEST, now=None, effects=None, **config):
    source = source or RELEASE_SOURCE
    config.setdefault(
        "compatibility",
        {
            "appliedMigrations": ["core_0000_setup"],
            "candidate": source,
            "currentImageId": expected,
        },
    )
    config_path = write_config(root, **config)
    effects = effects or RecordingEffects()
    effects.bind(root)
    code, body = invoke(
        module,
        {
            "expectedCurrentImageId": expected,
            "op": "prepare",
            "source": source,
        },
        config_path,
        effects=effects,
        now=now,
    )
    return config_path, effects, code, body


class StageTargetTests(unittest.TestCase):
    def stage_target(self, module, path, effects):
        stdout = io.StringIO()
        with patch.object(module, "PRODUCTION_CONFIG_PATH", str(path)):
            code = module.main(argv=[str(HELPER_PATH), "--stage-target"], stdin=io.BytesIO(), stdout=stdout, effects=effects)
        return code, json.loads(stdout.getvalue())

    def test_fresh_root_refuses_staging_before_any_effect(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.bind(root)
            source = pin_series(effects, "v0.1.0", "v0.2.0")
            path = write_config(root, compatibility={
                "appliedMigrations": ["core_0000_setup"],
                "candidate": source,
                "currentImageId": DIGEST,
            })
            code, result = self.stage_target(module, path, effects)
            self.assertNotEqual(code, 0)
            assert_fresh_root(self, result)
            self.assertFalse(any(call[:2] == ["docker", "pull"] for call in effects.calls))
            assert_no_replacement(self, effects)
            self.assertEqual(list((root / "receipts").glob("*.json")), [])

    def test_absent_prerelease_tag_refuses_staging_before_pull(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.bind(root)
            effects.release_identities[DIGEST] = release_identity("v0.1.2")
            effects.absent_images.add(OTHER_DIGEST)
            source = {
                "appDigest": OTHER_DIGEST,
                "sourceCommit": OTHER_COMMIT,
                "tag": "v0.2.0-rc.1",
            }
            path = write_config(root, compatibility={
                "appliedMigrations": ["core_0000_setup"],
                "candidate": source,
                "currentImageId": DIGEST,
            })
            code, result = self.stage_target(module, path, effects)
            self.assertNotEqual(code, 0)
            assert_fresh_root(self, result)
            self.assertFalse(any(call[:2] == ["docker", "pull"] for call in effects.calls))
            assert_no_replacement(self, effects)

    def test_pulled_image_identity_overrides_a_lower_tag(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.bind(root)
            effects.release_identities[DIGEST] = release_identity("v0.1.0", COMMIT)
            effects.release_identities[OTHER_DIGEST] = release_identity("v0.2.0", OTHER_COMMIT)
            effects.absent_images.add(OTHER_DIGEST)
            effects.release_tag_digest = OTHER_DIGEST
            effects.release_version_digest = OTHER_DIGEST
            effects.release_sha_digest = OTHER_DIGEST
            effects.ls_remote_commit = OTHER_COMMIT
            source = {
                "appDigest": OTHER_DIGEST,
                "sourceCommit": OTHER_COMMIT,
                "tag": "v0.1.0",
            }
            path = write_config(root, compatibility={
                "appliedMigrations": ["core_0000_setup"],
                "candidate": source,
                "currentImageId": DIGEST,
            })
            code, result = self.stage_target(module, path, effects)
            self.assertNotEqual(code, 0)
            assert_fresh_root(self, result)
            self.assertTrue(any(call[:2] == ["docker", "pull"] for call in effects.calls))
            assert_no_replacement(self, effects)
            self.assertEqual(list((root / "receipts").glob("*.json")), [])

    def test_each_filesystem_shortage_refuses_before_the_first_pull(self) -> None:
        module = load_helper()
        required = 3 * 1024 ** 3
        for filesystem in ("Docker data root", "receipt directory"):
            with self.subTest(filesystem=filesystem), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                path = write_config(root)
                effects = RecordingEffects()
                effects.bind(root)
                low_path = root if filesystem == "Docker data root" else root / "receipts"

                def statvfs(observed_path):
                    available = required - 4096 if Path(observed_path) == low_path else required
                    return SimpleNamespace(f_bavail=available // 4096, f_frsize=4096)

                with patch.object(module.os, "statvfs", side_effect=statvfs):
                    code, result = self.stage_target(module, path, effects)

                self.assertEqual(code, 1, result)
                self.assertEqual(result["error"]["code"], "app_update_capacity", result)
                self.assertIn(filesystem, result["error"]["message"])
                self.assertIn(str(required - 4096), result["error"]["message"])
                self.assertIn(str(required), result["error"]["message"])
                self.assertFalse(any(call[:2] == ["docker", "pull"] for call in effects.calls))
                self.assertFalse(list((root / "receipts").iterdir()))
                self.assertEqual(effects.running, {CONTAINER})

    def test_stages_exact_configured_digest_after_both_capacity_observations(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            path = write_config(root)
            effects = RecordingEffects()
            effects.bind(root)
            observed = []

            def statvfs(observed_path):
                observed.append(Path(observed_path))
                return SimpleNamespace(f_bavail=(3 * 1024 ** 3) // 4096, f_frsize=4096)

            run = effects.run

            def assert_pull(argv, timeout=None):
                if list(argv)[:2] == ["docker", "pull"]:
                    self.assertEqual(observed, [root, root / "receipts"])
                return run(argv, timeout)

            effects.run = assert_pull
            with patch.object(module.os, "statvfs", side_effect=statvfs):
                code, result = self.stage_target(module, path, effects)

            self.assertEqual(code, 0, result)
            self.assertEqual(result, {"staged": True, "appDigest": DIGEST})
            self.assertEqual([call for call in effects.calls if call[:2] == ["docker", "pull"]], [
                ["docker", "pull", "ghcr.io/example/openkit-app@" + DIGEST],
            ])
            self.assertFalse(any(call[:2] in (["docker", "run"], ["docker", "stop"]) for call in effects.calls))
            self.assertTrue(all(
                "--pull" in call and "never" in call
                for call in effects.calls
                if call[:2] == ["docker", "create"]
            ))
            self.assertFalse(list((root / "receipts").iterdir()))
            self.assertEqual(effects.running, {CONTAINER})


class ReleaseOnlyRegressionTests(unittest.TestCase):
    def test_config_ignores_unknown_fields_and_old_commit_only_keys(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            path = write_config(Path(tmp), futureAnnotation=True, sourceBranch="main", sourceWorkDir="old-cache", stagedSourceDir="old-staging")
            config = module.load_config(str(path))
            authored = json.loads(path.read_text())
            authored["compatibility"]["candidate"]["kind"] = "release"
            authored["compatibility"]["futureAnnotation"] = True
            path.write_text(json.dumps(authored))
            self.assertEqual(module.load_config(str(path))["compatibility"], config["compatibility"])
            self.assertNotIn("futureAnnotation", config)
            for key in ("sourceBranch", "sourceWorkDir", "stagedSourceDir"):
                self.assertNotIn(key, config)

    def test_release_capacity_refuses_each_filesystem_before_pull_or_app_effect(self) -> None:
        module = load_helper()
        required = 3 * 1024 ** 3
        for low_filesystem in ("docker", "receipts"):
            with self.subTest(filesystem=low_filesystem), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                config_path, effects, _, prepared = _prepare(module, root)
                docker_root = str(root / "docker-data")
                original_run = effects.run
                def run(argv, timeout=None):
                    if list(argv)[:2] == ["docker", "info"]:
                        effects._record_command(list(argv))
                        return 0, docker_root + "\n", ""
                    return original_run(argv, timeout)
                effects.run = run
                observed = []
                def statvfs(path):
                    observed.append(str(path))
                    low = (str(path) == docker_root) if low_filesystem == "docker" else (str(path) == str(root / "receipts"))
                    return SimpleNamespace(f_bavail=required // 4096 - 1 if low else required // 4096, f_frsize=4096)
                with patch.object(module.os, "statvfs", side_effect=statvfs):
                    _, body = invoke(module, {}, config_path, effects=effects,
                                     extra_argv=["--apply", prepared["requestId"]])
                self.assertEqual((body.get("error") or {}).get("code"), "app_update_capacity", body)
                self.assertIn(str(required - 4096), body["error"]["message"])
                self.assertIn(str(required), body["error"]["message"])
                self.assertFalse(any(call[:2] == ["docker", "pull"] for call in effects.calls))
                self.assertFalse(any(call[:2] in (["docker", "stop"], ["docker", "rename"]) for call in effects.calls))
                self.assertEqual(effects.running, {CONTAINER})
                self.assertIn(docker_root if low_filesystem == "docker" else str(root / "receipts"), observed)
                stored = json.loads((root / "receipts" / (prepared["requestId"] + ".json")).read_text())
                self.assertEqual(stored["stage"], "failed")
                self.assertFalse(stored["appStopped"])

    def test_capacity_threshold_allows_pull_only_after_both_observations(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config_path, effects, _, prepared = _prepare(module, root)
            observed = []
            def statvfs(path):
                observed.append(str(path))
                return SimpleNamespace(f_bavail=3 * 1024 ** 3 // 4096, f_frsize=4096)
            run = effects.run
            def assert_pull(argv, timeout=None):
                if list(argv)[:2] == ["docker", "pull"]:
                    self.assertEqual(observed, [str(root), str(root / "receipts")])
                return run(argv, timeout)
            effects.run = assert_pull
            with patch.object(module.os, "statvfs", side_effect=statvfs):
                _, body = invoke(module, {}, config_path, effects=effects,
                                 extra_argv=["--apply", prepared["requestId"]])
            self.assertEqual(body["stage"], "succeeded", body)
            self.assertTrue(any(call[:2] == ["docker", "pull"] for call in effects.calls))

    def test_unobservable_free_space_refuses_before_pull(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config_path, effects, _, prepared = _prepare(module, root)
            with patch.object(module.os, "statvfs", side_effect=OSError(errno.EACCES, "Cannot inspect")):
                _, body = invoke(module, {}, config_path, effects=effects,
                                 extra_argv=["--apply", prepared["requestId"]])
            self.assertEqual(body["stage"], "failed", body)
            self.assertIn("free bytes could not be observed", body["error"])
            self.assertFalse(any(call[:2] == ["docker", "pull"] for call in effects.calls))
            self.assertEqual(effects.running, {CONTAINER})

    def test_source_commands_refuse_removed_discriminator_and_commit_only_shape(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            path = write_config(Path(tmp))
            for source in ({**RELEASE_SOURCE, "kind": "release"}, {"kind": "commit", "sourceCommit": COMMIT}):
                _, body = invoke(module, {"op": "prepare", "source": source, "expectedCurrentImageId": DIGEST}, path)
                self.assertEqual(body["error"]["code"], "app_update_invalid_request", body)
            self.assertEqual(list((Path(tmp) / "receipts").iterdir()), [])

    def test_receipt_write_enospc_retains_original_code_and_redacted_message(self) -> None:
        module = load_helper()
        for cause in ("pull", "apply"):
            with self.subTest(cause=cause), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                config_path, effects, _, prepared = _prepare(module, root)
                original = module.AppUpdateHelper._write_receipt
                def write(helper, receipt, exclusive=False):
                    if receipt["stage"] in {"failed", "recovery_required"}:
                        raise OSError(errno.ENOSPC, "No space left on device")
                    return original(helper, receipt, exclusive)
                code = "app_update_invalid_request" if cause == "apply" else "app_update_unavailable"
                def fail(*args, **kwargs):
                    raise module.HelperError(code, "Original %s failure okt_FAKE_noleak" % cause)
                if cause == "pull":
                    effects.pull_error = "Original pull failure okt_FAKE_noleak"
                target = "_replacement_command"
                replacement = fail if cause == "apply" else module.AppUpdateHelper._replacement_command
                with patch.object(module.AppUpdateHelper, "_write_receipt", write), patch.object(module.AppUpdateHelper, target, replacement):
                    _, body = invoke(module, {}, config_path, effects=effects,
                                     extra_argv=["--apply", prepared["requestId"]])
                self.assertEqual(body["error"]["code"], code, body)
                self.assertEqual(body["error"]["message"], "Original %s failure [redacted]" % cause)
                stored = json.loads((root / "receipts" / (prepared["requestId"] + ".json")).read_text())
                self.assertEqual(stored["stage"], "applying")
                self.assertNotIn("stage", body)

    def test_old_release_kind_and_unknown_receipt_fields_are_ignored(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config_path, effects, _, prepared = _prepare(module, root)
            path = root / "receipts" / (prepared["requestId"] + ".json")
            stored = json.loads(path.read_text())
            stored["futureAnnotation"] = True
            stored["source"]["kind"] = "release"
            stored["source"]["futureAnnotation"] = True
            path.write_text(json.dumps(stored))
            _, status = invoke(module, {"op": "status", "requestId": prepared["requestId"]}, config_path, effects=effects)
            self.assertEqual(status["source"], RELEASE_SOURCE)
            self.assertNotIn("futureAnnotation", status)

    def test_old_commit_receipt_requires_recovery_without_blocking_new_release(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config_path, effects, _, old = _prepare(module, root)
            path = root / "receipts" / (old["requestId"] + ".json")
            stored = json.loads(path.read_text())
            stored["source"] = {"kind": "commit", "sourceCommit": COMMIT}
            stored["stage"] = "launching"
            stored["outcome"] = "running"
            stored["startedAt"] = old["preparedAt"]
            path.write_text(json.dumps(stored))
            for op in ("status", "start"):
                payload = {"op": op, "requestId": old["requestId"]}
                if op == "start":
                    payload["maintenanceConsent"] = True
                _, body = invoke(module, payload, config_path, effects=effects)
                self.assertEqual((body.get("error") or {}).get("code"), "app_update_recovery_required", body)
            _, newer = invoke(module, {"op": "prepare", "expectedCurrentImageId": DIGEST, "source": RELEASE_SOURCE}, config_path, effects=effects)
            _, status = invoke(module, {"op": "status", "requestId": newer["requestId"]}, config_path, effects=effects)
            self.assertEqual(status["stage"], "prepared")
            _, started = invoke(module, {"op": "start", "maintenanceConsent": True, "requestId": newer["requestId"]}, config_path, effects=effects)
            self.assertEqual(started["stage"], "launching")
            self.assertEqual(json.loads(path.read_text()), stored)
            helper = module.AppUpdateHelper(module.load_config(str(config_path)), effects, lambda: 1_000_000.0)
            self.assertEqual(len(helper._receipt_files()), 2)


def idle_preflight() -> dict:
    """Content-free instantaneous deployment observation."""
    return {
        "observedAt": "2026-10-14T00:00:00.000Z",
        "workspaceCount": 2,
        "state": "idle",
        "counts": {key: 0 for key in (
            "runningTurns", "pendingTurns", "queuedAdmissions",
            "openAttempts", "closingAttempts", "inFlightCommands",
        )},
    }


class ReceiptDiagnosticsTests(unittest.TestCase):
    """Receipt inspection must not depend on a current mutation assessment."""

    def test_status_reads_receipt_with_stale_missing_or_malformed_assessment(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config_path, effects, _, prepared = _prepare(module, root)
            authored = json.loads(config_path.read_text())
            stale = dict(authored["compatibility"], candidate={"kind": "commit", "sourceCommit": COMMIT})
            for assessment in (stale, None, "invalid", {"candidate": RELEASE_SOURCE}):
                with self.subTest(assessment=assessment):
                    changed = dict(authored)
                    if assessment is None:
                        changed.pop("compatibility")
                    else:
                        changed["compatibility"] = assessment
                    config_path.write_text(json.dumps(changed))
                    effects.calls.clear()
                    body = invoke(module, {"op": "status", "requestId": prepared["requestId"]}, config_path, effects=effects)[1]
                    self.assertEqual(body, prepared)
                    for payload in (
                        {"op": "prepare", "source": RELEASE_SOURCE, "expectedCurrentImageId": DIGEST},
                        {"op": "start", "requestId": prepared["requestId"], "maintenanceConsent": True},
                    ):
                        refused = invoke(module, payload, config_path, effects=effects)[1]
                        self.assertEqual(refused["error"]["code"], "app_update_unconfigured")
                    self.assertEqual(effects.calls, [])

    def test_status_still_requires_receipt_location_outside_data_root(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config_path = write_config(root, receiptDir=str(root / "data"))
            authored = json.loads(config_path.read_text())
            authored.pop("compatibility")
            config_path.write_text(json.dumps(authored))
            effects = RecordingEffects()
            body = invoke(module, {"op": "status", "requestId": str(uuid.uuid4())}, config_path, effects=effects)[1]
            self.assertEqual(body["error"]["code"], "app_update_unconfigured")
            self.assertIn("outside Data Root", body["error"]["message"])
            self.assertEqual(effects.calls, [])

    def test_old_receipt_reaches_recovery_while_mutations_refuse_stale_assessment(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config_path, effects, _, prepared = _prepare(module, root)
            receipt_path = root / "receipts" / (prepared["requestId"] + ".json")
            receipt = json.loads(receipt_path.read_text())
            receipt["source"] = {"kind": "commit", "sourceCommit": COMMIT}
            receipt_path.write_text(json.dumps(receipt))
            authored = json.loads(config_path.read_text())
            authored["compatibility"]["candidate"] = receipt["source"]
            config_path.write_text(json.dumps(authored))
            effects.calls.clear()
            original = receipt_path.read_bytes()

            body = invoke(module, {"op": "status", "requestId": prepared["requestId"]}, config_path, effects=effects)[1]
            self.assertEqual(body["error"]["code"], "app_update_recovery_required")
            for payload, argv in (
                ({"op": "prepare", "source": RELEASE_SOURCE, "expectedCurrentImageId": DIGEST}, None),
                ({"op": "start", "requestId": prepared["requestId"], "maintenanceConsent": True}, None),
                ({}, ["--apply", prepared["requestId"]]),
            ):
                body = invoke(module, payload, config_path, effects=effects, extra_argv=argv)[1]
                self.assertEqual(body["error"]["code"], "app_update_unconfigured")
                self.assertIn("compatibility assessment", body["error"]["message"])
                self.assertIn("re-authored for a release candidate", body["error"]["message"])
            self.assertEqual(effects.calls, [])
            self.assertEqual(receipt_path.read_bytes(), original)


class RC6RegressionTests(unittest.TestCase):
    """Accepted update safety, environment and review regressions."""

    def test_prepare_refuses_active_work_without_receipt_or_interruption(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.preflight = idle_preflight()
            effects.preflight["counts"]["runningTurns"] = 1
            effects.preflight["state"] = "busy"
            _path, effects, code, body = _prepare(module, root, effects=effects)
            self.assertEqual(code, 0)
            self.assertIsInstance(body["error"], dict)
            self.assertEqual(body["error"]["code"], "app_update_work_active")
            self.assertEqual(list((root / "receipts").glob("*.json")), [])
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))

    def test_missing_preflight_names_older_running_app(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            effects = RecordingEffects()
            effects.preflight_http = (404, None)
            _path, effects, code, body = _prepare(module, Path(tmp), effects=effects)
            self.assertEqual(code, 0)
            self.assertIsInstance(body["error"], dict)
            self.assertEqual(body["error"]["code"], "app_update_preflight_unsupported")
            self.assertIn("predates", body["error"]["message"])
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))

    def test_apply_rechecks_work_under_lock_immediately_before_stop(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            path, effects, _code, prepared = _prepare(module, root)
            effects.containers.add(PREVIOUS)
            names_before = set(effects.containers)
            web = root / "web"
            files_before = {str(p.relative_to(web)): p.read_bytes() for p in web.rglob("*") if p.is_file()}
            entries_before = {str(p.relative_to(web)) for p in web.rglob("*")}
            current_before = os.readlink(web / "current")
            original = effects.run
            def run(argv, timeout=None):
                result = original(argv, timeout)
                if argv[:2] == ["docker", "cp"] and argv[2].endswith(":/srv/web/."):
                    effects.preflight = idle_preflight()
                    effects.preflight["counts"]["inFlightCommands"] = 1
                    effects.preflight["state"] = "busy"
                return result
            effects.run = run
            original_http = effects.http_json
            def http_json(url, **kwargs):
                if url.endswith("/api/app/operations/app-update.preflight"):
                    lock_path = json.loads(path.read_text())["lockPath"]
                    with open(lock_path, "a+") as probe:
                        with self.assertRaises(BlockingIOError):
                            fcntl.flock(probe.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                return original_http(url, **kwargs)
            effects.http_json = http_json
            code, body = invoke(module, {}, path, effects=effects, extra_argv=["--apply", prepared["requestId"]])
            self.assertEqual(code, 0)
            self.assertIsInstance(body["error"], dict)
            self.assertEqual(body["error"]["code"], "app_update_work_active")
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))
            self.assertEqual(effects.containers, names_before)
            self.assertEqual(os.readlink(web / "current"), current_before)
            self.assertEqual({str(p.relative_to(web)) for p in web.rglob("*")}, entries_before)
            self.assertEqual({str(p.relative_to(web)): p.read_bytes() for p in web.rglob("*") if p.is_file()}, files_before)
            receipt = json.loads((root / "receipts" / (prepared["requestId"] + ".json")).read_text())
            self.assertEqual(receipt["stage"], "failed")
            self.assertFalse(receipt["appStopped"])

    def test_prepare_summary_and_status_identify_exact_helper_bytes(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            path, effects, code, prepared = _prepare(module, Path(tmp))
            self.assertEqual(code, 0)
            expected = hashlib.sha256(HELPER_PATH.read_bytes()).hexdigest()
            self.assertIn("helperSha256", prepared)
            self.assertEqual(prepared["helperSha256"], expected)
            self.assertEqual(prepared["preparedHelperSha256"], expected)
            summary = prepared["approvalSummary"]
            self.assertEqual(summary["targetRelease"], RELEASE_SOURCE)
            self.assertEqual(summary["expectedCurrentImageId"], DIGEST)
            self.assertEqual(summary["observedCurrentImageId"], DIGEST)
            self.assertEqual(summary["safetyEvidence"]["preflight"], idle_preflight())
            self.assertTrue(summary["safetyEvidence"]["deploymentBindings"])
            self.assertIn("No automatic rollback across data migrations.", summary["recoveryLimitations"])
            _code, status = invoke(module, {"op": "status", "requestId": prepared["requestId"]}, path, effects=effects)
            self.assertEqual(status["approvalSummary"], summary)
            self.assertEqual(status["helperSha256"], expected)

    def test_retained_receipt_without_new_preparation_fields_remains_readable(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            path, effects, _code, prepared = _prepare(module, root)
            receipt_path = root / "receipts" / (prepared["requestId"] + ".json")
            receipt = json.loads(receipt_path.read_text())
            receipt.pop("approvalSummary")
            receipt.pop("preparedHelperSha256")
            receipt_path.write_text(json.dumps(receipt))
            _code, status = invoke(module, {"op": "status", "requestId": prepared["requestId"]}, path, effects=effects)
            self.assertEqual(status["stage"], "prepared")
            self.assertIsNone(status["approvalSummary"])
            self.assertIsNone(status["preparedHelperSha256"])
            self.assertEqual(status["helperSha256"], hashlib.sha256(HELPER_PATH.read_bytes()).hexdigest())

    def test_retained_summary_discards_annotations_but_refuses_a_changed_binding(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            path, effects, _code, prepared = _prepare(module, root)
            receipt_path = root / "receipts" / (prepared["requestId"] + ".json")
            receipt = json.loads(receipt_path.read_text())
            summary = receipt["approvalSummary"]
            summary["annotation"] = "private canary must not be forwarded"
            summary["safetyEvidence"]["annotation"] = "private canary"
            summary["safetyEvidence"]["preflight"]["annotation"] = "private canary"
            receipt_path.write_text(json.dumps(receipt))
            _code, status = invoke(module, {"op": "status", "requestId": prepared["requestId"]}, path, effects=effects)
            self.assertEqual(status["approvalSummary"], prepared["approvalSummary"])
            self.assertNotIn("private canary", json.dumps(status))
            summary["targetRelease"]["appDigest"] = "sha256:" + "f" * 64
            receipt_path.write_text(json.dumps(receipt))
            _code, body = invoke(module, {"op": "status", "requestId": prepared["requestId"]}, path, effects=effects)
            self.assertEqual(body["error"]["code"], "app_update_recovery_required")

    def test_known_summary_content_cannot_leak_retained_credentials(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            path, effects, _code, prepared = _prepare(module, root)
            receipt_path = root / "receipts" / (prepared["requestId"] + ".json")
            receipt = json.loads(receipt_path.read_text())
            receipt["approvalSummary"]["recoveryLimitations"].append("Corrupt record contains okt_FAKE_corrupt")
            receipt_path.write_text(json.dumps(receipt))
            _code, body = invoke(module, {"op": "status", "requestId": prepared["requestId"]}, path, effects=effects)
            self.assertEqual(body["error"]["code"], "app_update_recovery_required")
            self.assertNotIn("okt_FAKE_corrupt", json.dumps(body))

    def test_malformed_or_contradictory_preflight_does_not_create_a_receipt(self) -> None:
        module = load_helper()
        for change in ("negative", "false-idle", "missing-count", "invalid-time"):
            with self.subTest(change=change), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                effects = RecordingEffects()
                effects.preflight = idle_preflight()
                if change == "negative":
                    effects.preflight["counts"]["runningTurns"] = -1
                elif change == "false-idle":
                    effects.preflight["counts"]["openAttempts"] = 1
                elif change == "invalid-time":
                    effects.preflight["observedAt"] = "2026-10-14"
                else:
                    effects.preflight["counts"].pop("closingAttempts")
                _path, _effects, _code, body = _prepare(module, root, effects=effects)
                self.assertEqual(body["error"]["code"], "app_update_unavailable")
                self.assertEqual(list((root / "receipts").glob("*.json")), [])

    def test_status_without_a_receipt_still_identifies_installed_helper(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            path = write_config(root)
            _code, body = invoke(module, {"op": "status", "requestId": str(uuid.uuid4())}, path)
            self.assertEqual(body["error"]["code"], "app_update_not_found")
            self.assertEqual(body["helperSha256"], hashlib.sha256(HELPER_PATH.read_bytes()).hexdigest())

    def test_ci_runs_the_helper_suite_in_the_required_l0_l2_root_shard(self) -> None:
        script = """
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { shardPlan } from './scripts/ci-l0-l2.mjs';
const workflow = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
const aggregate = workflow.jobs['l0-l2'];
const shard = workflow.jobs['l0-l2-shards'];
console.log(JSON.stringify({ push: workflow.on.push, aggregate, shard, plan: shardPlan(), runner: readFileSync('scripts/ci-l0-l2.mjs', 'utf8'), prSteps: workflow.jobs['pr-check'].steps }));
"""
        result = subprocess.run(["node", "--input-type=module", "-e", script], cwd=REPO_ROOT, check=True, capture_output=True, text=True)
        workflow = json.loads(result.stdout)
        condition = "github.event_name == 'push' || (github.event_name == 'workflow_dispatch' && contains(fromJSON('[\"l0-l2\",\"release-gate\",\"full\"]'), inputs.gate))"
        direct_stable_candidate = "(!startsWith(github.ref, 'refs/tags/') || contains(github.ref_name, '-'))"
        self.assertIn("v0.[2-9].*", workflow["push"]["tags"])
        self.assertEqual(workflow["shard"]["if"], f"{direct_stable_candidate} && ({condition})")
        self.assertEqual(workflow["aggregate"]["if"], f"{direct_stable_candidate} && (always() && ({condition}))")
        self.assertEqual(workflow["aggregate"]["needs"], ["l0-l2-plan", "l0-l2-shards", "l0-l2-coverage", "l0-l2-latency"])
        pr_commands = [step.get("run", "") for step in workflow["prSteps"] if "app-update-helper.test.py" in step.get("run", "")]
        self.assertEqual(len(pr_commands), 1)
        self.assertIn("pnpm -w check:repo && python3 -I -B scripts/docker/app-update-helper.test.py", pr_commands[0])
        self.assertEqual(len([shard for shard in workflow["plan"] if shard["kind"] == "root" and shard["id"] == "root"]), 1)
        helper_command = "execute(['python3', '-I', '-B', 'scripts/docker/app-update-helper.test.py'], root);"
        self.assertEqual(workflow["runner"].count(helper_command), 1)
        self.assertIn("rootSuite({ root });\n    " + helper_command, workflow["runner"])
        matching = [step for step in workflow["shard"]["steps"] if 'node scripts/ci-l0-l2.mjs --run "${SHARD_ID}"' in step.get("run", "")]
        self.assertEqual(len(matching), 1)
        self.assertNotIn("continue-on-error", matching[0])
        self.assertEqual(matching[0].get("if"), "steps.reuse.outputs.reused != 'true'")

    def _replacement_run_index(self, effects: RecordingEffects) -> int:
        indexes = [
            index for index, call in enumerate(effects.calls)
            if call[:2] == ["docker", "run"] and "--detach" in call
        ]
        self.assertEqual(len(indexes), 1)
        return indexes[0]

    def _captured_env_file(self, effects: RecordingEffects, call_index: int) -> Dict[str, Any]:
        matches = [item for item in effects.env_file_calls if item["callIndex"] == call_index]
        self.assertEqual(len(matches), 1)
        return matches[0]

    def test_replacement_replays_overrides_but_not_old_image_defaults(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            path, effects, _code, _prepared = _prepare(module, root)
            payload = effects._container_payload()
            payload["Config"]["Env"].extend(["PATH=/old/image/bin", "RELEASE_DEFAULT=old", "OVERRIDE=operator", "NEW_SETTING=authored"])
            original = effects._image_payload
            def image_payload():
                image = original()
                image["Config"]["Env"] = ["PATH=/old/image/bin", "RELEASE_DEFAULT=old", "OVERRIDE=image"]
                return image
            effects._image_payload = image_payload
            helper = module.AppUpdateHelper(module.load_config(str(path)), effects, lambda: 1_000_000.0)
            with helper._replacement_execution(payload, "candidate", COMMIT) as argv:
                env_file = argv[argv.index("--env-file") + 1]
                lines = parse_docker_kvfile(Path(env_file).read_bytes())
                self.assertNotIn("PATH=/old/image/bin", lines)
                self.assertNotIn("RELEASE_DEFAULT=old", lines)
                self.assertIn("OVERRIDE=operator", lines)
                self.assertIn("NEW_SETTING=authored", lines)
            self.assertFalse(os.path.lexists(env_file))
            self.assertFalse(os.path.lexists(os.path.dirname(env_file)))

    def test_update_run_passes_env_values_only_through_private_env_file(self) -> None:
        module = load_helper()
        marker = "app-update-env-marker-7f3a9c"
        helper_env = {"PATH": "/usr/bin", "HOME": "/home/helper"}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            image_env = list(effects._container_payload()["Config"]["Env"])
            effects.image_env = image_env
            effects.container_env_extra = [
                "APP_UPDATE_SECRET=" + marker,
                "APP_UPDATE_EMPTY=",
                "APP_UPDATE_REMOVED",
            ]
            with patch.dict(os.environ, helper_env, clear=True):
                _path, effects, prepared, body = _start_apply(
                    module,
                    root,
                    effects=effects,
                )
            self.assertEqual(prepared["stage"], "prepared", prepared)
            self.assertEqual(body["stage"], "succeeded", body)
            self.assertFalse(
                any(marker in arg for call in effects.calls for arg in call),
                "environment value appeared in a process argument",
            )
            run_index = self._replacement_run_index(effects)
            run_argv = effects.calls[run_index]
            self.assertEqual(effects.env_calls[run_index], helper_env)
            env_args = [run_argv[i + 1] for i, arg in enumerate(run_argv[:-1]) if arg == "--env"]
            self.assertEqual(env_args, ["APP_UPDATE_REMOVED"])
            captured = self._captured_env_file(effects, run_index)
            self.assertEqual(captured["mode"], 0o600)
            self.assertEqual(captured["directoryMode"], 0o700)
            self.assertEqual(
                parse_docker_kvfile(captured["data"]),
                ["APP_UPDATE_SECRET=" + marker, "APP_UPDATE_EMPTY="],
            )
            self.assertFalse(os.path.lexists(captured["path"]))
            self.assertFalse(os.path.lexists(captured["directory"]))

    def test_update_run_env_file_does_not_rebind_host_cli_environment(self) -> None:
        module = load_helper()
        helper_env = {
            "PATH": "/usr/bin",
            "HOME": "/home/helper",
            "DOCKER_HOST": "unix:///helper-docker.sock",
        }
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.image_env = list(effects._container_payload()["Config"]["Env"]) + ["PATH=/image-default/bin"]
            effects.container_env_extra = [
                "PATH=/container-only/bin",
                "LD_PRELOAD=/container-only/inject.so",
                "APP_UPDATE_EQUALS=a=b",
            ]
            with patch.dict(os.environ, helper_env, clear=True):
                _path, effects, prepared, body = _start_apply(
                    module,
                    root,
                    effects=effects,
                )
            self.assertEqual(prepared["stage"], "prepared", prepared)
            self.assertEqual(body["stage"], "succeeded", body)
            run_index = self._replacement_run_index(effects)
            run_argv = effects.calls[run_index]
            self.assertEqual(run_argv[0], "docker")
            self.assertEqual(effects.env_calls[run_index], helper_env)
            env_args = [run_argv[i + 1] for i, arg in enumerate(run_argv[:-1]) if arg == "--env"]
            self.assertEqual(env_args, [])
            lines = parse_docker_kvfile(self._captured_env_file(effects, run_index)["data"])
            self.assertIn("PATH=/container-only/bin", lines)
            self.assertIn("LD_PRELOAD=/container-only/inject.so", lines)
            self.assertIn("APP_UPDATE_EQUALS=a=b", lines)

    def test_update_run_refuses_multiline_env_before_replacement_effects(self) -> None:
        module = load_helper()
        secret_value = "first-line-secret\nsecond-line-secret"
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.image_env = list(effects._container_payload()["Config"]["Env"])
            effects.container_env_extra = ["APP_UPDATE_MULTILINE=" + secret_value]
            _path, effects, prepared, body = _start_apply(module, root, effects=effects)
            self.assertEqual(prepared["stage"], "prepared", prepared)
            self.assertEqual(body["stage"], "failed", body)
            self.assertEqual(body["errorCode"], "app_update_invalid_request", body)
            self.assertIn("APP_UPDATE_MULTILINE", body["error"])
            self.assertNotIn("first-line-secret", json.dumps(body))
            self.assertFalse(any(call[:2] in (["docker", "stop"], ["docker", "rename"]) for call in effects.calls))
            self.assertFalse(
                any(call[:2] == ["docker", "run"] and "--detach" in call for call in effects.calls)
            )

    def test_env_file_preserves_parser_boundary_entries_through_update(self) -> None:
        module = load_helper()
        for bom_entry in ("\ufeffKEY=bom-prefixed", "\ufeff=bom-only"):
            with self.subTest(bom_entry=bom_entry), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                effects = RecordingEffects()
                effects.image_env = list(effects._container_payload()["Config"]["Env"])
                entries = [
                    bom_entry,
                    "\ufeff#BOM_HASH=kept",
                    "EMPTY=",
                    "EQUALS=a=b=c \"'$PATH #not-a-comment  \t",
                    "UNIT\x1cSEP=ascii-us",
                    "MAX=" + ("x" * (DOCKER_ENV_FILE_MAX_RECORD_BYTES - len("MAX="))),
                ]
                effects.container_env_extra = list(entries)
                _path, effects, prepared, body = _start_apply(module, root, effects=effects)
                self.assertEqual(prepared["stage"], "prepared", prepared)
                self.assertEqual(body["stage"], "succeeded", body)
                run_index = self._replacement_run_index(effects)
                captured = self._captured_env_file(effects, run_index)
                self.assertTrue(captured["data"].startswith(b"#\n"))
                self.assertEqual(parse_docker_kvfile(captured["data"]), entries)

    def test_env_file_parser_rejects_boundary_entries_before_update_interruption(self) -> None:
        module = load_helper()
        oversized = "OVER=" + ("a" * (DOCKER_ENV_FILE_MAX_RECORD_BYTES + 1 - len("OVER=")))
        long_key = "LONGK" * 20
        cases = [
            ("unicode-space", "\u2028KEY=unicode-space-marker", "\\u2028KEY"),
            ("oversized-record", oversized, "OVER"),
            ("bounded-key", long_key + "=bounded-secret\nnext", long_key[:64]),
        ]
        for label, entry, expected_key in cases:
            with self.subTest(label=label), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                effects = RecordingEffects()
                effects.image_env = list(effects._container_payload()["Config"]["Env"])
                effects.container_env_extra = [entry]
                _path, effects, prepared, body = _start_apply(module, root, effects=effects)
                self.assertEqual(prepared["stage"], "prepared", prepared)
                self.assertEqual(body["stage"], "failed", body)
                self.assertEqual(body["errorCode"], "app_update_invalid_request", body)
                self.assertIn(expected_key, body["error"])
                self.assertNotIn("unicode-space-marker", json.dumps(body))
                self.assertNotIn("bounded-secret", json.dumps(body))
                if label == "bounded-key":
                    self.assertNotIn(long_key, body["error"])
                    self.assertIn("length 100", body["error"])
                self.assertFalse(effects.env_file_calls)
                self.assertFalse(any(call[:2] in (["docker", "stop"], ["docker", "rename"]) for call in effects.calls))
                self.assertFalse(any(call[:2] == ["docker", "run"] and "--detach" in call for call in effects.calls))

    def test_update_run_failure_never_persists_cli_stderr_values(self) -> None:
        module = load_helper()
        marker = "plain-secret-value-9c41e8"
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.image_env = list(effects._container_payload()["Config"]["Env"])
            effects.container_env_extra = ["CUSTOM_SECRET=" + marker]
            effects.fail_candidate_run = True
            effects.candidate_run_stderr = "docker: invalid environment variable: CUSTOM_SECRET=" + marker
            _path, effects, prepared, body = _start_apply(module, root, effects=effects)
            self.assertEqual(prepared["stage"], "prepared", prepared)
            self.assertEqual(body["stage"], "failed", body)
            self.assertNotIn(marker, json.dumps(body))
            self.assertNotIn(marker, json.dumps(effects.calls))
            persisted = "\n".join(path.read_text(encoding="utf-8", errors="replace") for path in root.rglob("*.json"))
            self.assertNotIn(marker, persisted)
            self.assertIn("exit code 1", body["error"])

    def test_every_update_docker_call_uses_the_helper_environment(self) -> None:
        module = load_helper()
        helper_env = {
            "PATH": "/usr/bin",
            "HOME": "/home/helper",
            "DOCKER_HOST": "unix:///helper-docker.sock",
            "LD_PRELOAD": "/helper/preload.so",
        }
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.image_env = list(effects._container_payload()["Config"]["Env"])
            effects.container_env_extra = [
                "PATH=/container-only/bin",
                "HOME=/container-only/home",
                "DOCKER_HOST=tcp://127.0.0.1:9",
                "LD_PRELOAD=/container-only/preload.so",
            ]
            with patch.dict(os.environ, helper_env, clear=True):
                _path, effects, prepared, body = _start_apply(module, root, effects=effects)
            self.assertEqual(prepared["stage"], "prepared", prepared)
            self.assertEqual(body["stage"], "succeeded", body)
            docker_indexes = [index for index, call in enumerate(effects.calls) if call[:1] == ["docker"]]
            self.assertTrue(docker_indexes)
            for index in docker_indexes:
                self.assertEqual(effects.env_calls[index], helper_env, effects.calls[index])

    def test_update_env_file_is_removed_after_success_and_failed_run(self) -> None:
        module = load_helper()
        for fail_run in (False, True):
            with self.subTest(fail_run=fail_run), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                effects = RecordingEffects()
                effects.image_env = list(effects._container_payload()["Config"]["Env"])
                effects.container_env_extra = ["APP_UPDATE_SECRET=app-update-env-marker-7f3a9c"]
                effects.fail_candidate_run = fail_run
                _path, effects, prepared, body = _start_apply(module, root, effects=effects)
                self.assertEqual(prepared["stage"], "prepared", prepared)
                self.assertEqual(body["stage"], "failed" if fail_run else "succeeded", body)
                self.assertEqual(len(effects.env_file_calls), 1)
                captured = effects.env_file_calls[0]
                self.assertFalse(os.path.lexists(captured["path"]))
                self.assertFalse(os.path.lexists(captured["directory"]))


class DoctorReadinessTests(unittest.TestCase):
    """Packaged administrator diagnostics retain unknown evidence and independent state dimensions."""

    def test_doctor_distinguishes_availability_readiness_and_maintenance(self) -> None:
        protocol_version = subprocess.check_output(
            ["node", "--input-type=module", "-e", "import { PROTOCOL_VERSION } from './packages/protocol/dist/index.js'; process.stdout.write(PROTOCOL_VERSION);"],
            cwd=REPO_ROOT, text=True, timeout=30,
        )
        observation = idle_preflight()
        observation["state"] = "busy"
        observation["counts"]["runningTurns"] = 1
        readiness = {
            "serviceAvailability": "available", "productWork": "blocked",
            "update": {"state": "configured", "qualification": "prepare-required"},
            "maintenanceSafety": {"state": "busy", "observation": observation},
            "executionHost": {"state": "ready", "observedAt": "2026-10-11T00:00:00.000Z", "observationAgeMs": 259200000, "freshEmpty": True, "liveProbe": False},
        }
        diagnostics = {
            "service": "nanocore", "boot": {"bootId": PREVIOUS_BOOT_ID, "overall": "failed", "acceptingProductWork": False, "subsystems": ready_boot_subsystems(storage={"state": "failed", "reasons": [{"code": "storage.unavailable", "message": "Storage unavailable.", "blocks": ["product_work"]}]})},
            "process": {"observedAt": "2026-10-14T00:00:00.000Z", "uptimeSeconds": 1, "nodeVersion": "v24.18.0", "memory": {"rssBytes": 1, "heapUsedBytes": 1, "heapTotalBytes": 1}, "telemetry": {"enabled": False, "exportConfigured": False}},
            "build": {"releaseTag": None, "sourceCommit": None},
            "gateway": {"status": "ok", "endpoints": ["/health"], "defaultModelId": None, "titleModelId": None, "models": []},
            "providers": {"diagnostics": [], "registry": []}, "capabilities": [],
            "runtimeConfig": {"currentVersion": 1, "loadedAt": "2026-10-14T00:00:00.000Z", "lastReload": None, "lastFailedReload": None, "pendingRestart": []},
            "readiness": readiness,
        }
        class Handler(BaseHTTPRequestHandler):
            reject_reads = False
            def log_message(self, *_args):
                pass
            def respond(self, body):
                encoded = json.dumps(body).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)
            def do_GET(self):
                self.respond({"protocolVersion": protocol_version, "capabilities": [], "eventFamilies": []})
            def do_POST(self):
                self.rfile.read(int(self.headers.get("Content-Length", 0)))
                if self.reject_reads:
                    encoded = json.dumps({"protocolVersion": protocol_version, "code": "deployment_admin_required", "message": "Administrator authority required."}).encode()
                    self.send_response(403)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(encoded)))
                    self.end_headers()
                    self.wfile.write(encoded)
                else:
                    self.respond(observation if self.path.endswith("app-update.preflight") else diagnostics)
        server = HTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            env = dict(os.environ, OPENKIT_NANOCORE_URL="http://127.0.0.1:%s" % server.server_port, OPENKIT_NANOCORE_TOKEN="okt_FAKE_doctor")
            result = subprocess.run(["node", str(REPO_ROOT / "skills/openkit-ops/scripts/openkit"), "doctor"], env=env, capture_output=True, text=True, timeout=30)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            body = json.loads(result.stdout)
            self.assertTrue(body["ok"])
            state = body["data"]["nanocore"]
            self.assertEqual(state["serviceAvailability"], "available")
            self.assertEqual(state["productWorkReadiness"], "blocked")
            self.assertEqual(state["maintenanceSafety"]["state"], "busy")
            self.assertEqual(state["executionHost"]["observationAgeMs"], 259200000)
            self.assertFalse(state["executionHost"]["liveProbe"])
            self.assertNotIn("ready", state)
            self.assertNotIn("okt_FAKE_doctor", result.stdout + result.stderr)
            Handler.reject_reads = True
            denied = subprocess.run(["node", str(REPO_ROOT / "skills/openkit-ops/scripts/openkit"), "doctor"], env=env, capture_output=True, text=True, timeout=30)
            self.assertEqual(denied.returncode, 0)
            unknown = json.loads(denied.stdout)["data"]["nanocore"]
            self.assertEqual(unknown["serviceAvailability"], "available")
            self.assertEqual(unknown["productWorkReadiness"], "unknown")
            self.assertEqual(unknown["maintenanceSafety"], {"state": "unknown", "observation": None})
            self.assertEqual(unknown["executionHost"]["state"], "unknown")
            self.assertNotIn("okt_FAKE_doctor", denied.stdout + denied.stderr)
        finally:
            server.shutdown()
            thread.join(timeout=5)
            server.server_close()


def release_identity(tag: str, commit: str = COMMIT) -> dict:
    return {"releaseTag": tag, "sourceCommit": commit}


def pin_series(
    effects: RecordingEffects,
    running_tag: str,
    target_tag: str,
    running_commit: str = COMMIT,
    target_commit: str = OTHER_COMMIT,
) -> dict:
    """Install verified image identities and return the digest-pinned target release."""
    effects.release_identities[DIGEST] = release_identity(running_tag, running_commit)
    effects.release_identities[OTHER_DIGEST] = release_identity(target_tag, target_commit)
    return {
        "appDigest": OTHER_DIGEST,
        "sourceCommit": target_commit,
        "tag": target_tag,
    }


def assert_fresh_root(test: unittest.TestCase, result: dict) -> None:
    error = result.get("error") or {}
    test.assertEqual(error.get("code"), "app_update_invalid_request", result)
    test.assertIn("fresh Data Root", error.get("message", ""))
    test.assertNotIn("paired predecessor recovery", error.get("message", ""))


def assert_digest_refusal(test: unittest.TestCase, result: dict) -> None:
    error = result.get("error") or {}
    test.assertEqual(error.get("code"), "app_update_invalid_request", result)
    test.assertIn("RepoDigest", error.get("message", ""))


def assert_no_replacement(test: unittest.TestCase, effects: RecordingEffects) -> None:
    test.assertFalse(any(call[:1] == ["systemd-run"] for call in effects.calls))
    test.assertFalse(
        any(call[:2] in (["docker", "stop"], ["docker", "rename"], ["docker", "run"]) for call in effects.calls)
    )
    test.assertEqual(effects.running, {CONTAINER})
    test.assertEqual(effects.containers, {CONTAINER})


def journal_scopes(effects: RecordingEffects) -> List[str]:
    scopes = []
    for call in effects.calls:
        if call[:2] == ["docker", "cp"] and "/drizzle/" in call[2] and call[2].endswith("/meta/_journal.json"):
            scopes.append(call[2].split("/drizzle/")[1].rsplit("/meta/_journal.json", 1)[0])
    return scopes


class MigrationJournalTests(unittest.TestCase):
    def test_v020_fresh_root_refuses_equal_journals_before_receipt_or_effect(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            source = pin_series(effects, "v0.1.0", "v0.2.0")
            _path, effects, _, result = _prepare(module, root, source=source, effects=effects)
            assert_fresh_root(self, result)
            self.assertEqual(list((root / "receipts").glob("*.json")), [])
            assert_no_replacement(self, effects)
            self.assertIn(DIGEST, [call[-1] for call in effects.calls if call[:2] == ["docker", "create"]])
            self.assertIn(OTHER_DIGEST, [call[-1] for call in effects.calls if call[:2] == ["docker", "create"]])
            self.assertTrue(any(call[:2] == ["docker", "cp"] and call[2].endswith(RELEASE_IDENTITY_FILE) for call in effects.calls))
            self.assertIn(["docker", "rm", "-v", JOURNAL_CONTAINER_ID], effects.calls)

            with patch.object(module.AppUpdateHelper, "_refuse_fresh_root_release", return_value=OTHER_DIGEST):
                path, effects, _, prepared = _prepare(module, root, source=source, effects=effects)
            request_id = prepared["requestId"]
            receipt = root / "receipts" / (request_id + ".json")
            original = receipt.read_bytes()
            effects.calls.clear()
            _, result = invoke(module, {"op": "start", "requestId": request_id, "maintenanceConsent": True}, path, effects)
            assert_fresh_root(self, result)
            self.assertEqual(receipt.read_bytes(), original)
            assert_no_replacement(self, effects)

    def test_queued_apply_refuses_fresh_root_before_receipt_change_or_effect(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            source = pin_series(effects, "v0.1.0", "v0.2.0")
            # Create the queued receipt using the historical behavior.
            with patch.object(module.AppUpdateHelper, "_refuse_fresh_root_release", return_value=OTHER_DIGEST):
                path, effects, _, prepared = _prepare(module, root, source=source, effects=effects)
                request_id = prepared["requestId"]
                _, started = invoke(module, {"op": "start", "requestId": request_id, "maintenanceConsent": True}, path, effects)
            self.assertEqual(started["stage"], "launching")
            receipt = root / "receipts" / (request_id + ".json")
            original = receipt.read_bytes()
            effects.calls.clear()
            _, result = invoke(module, {}, path, effects, extra_argv=["--apply", request_id], stdin_bytes=b"")
            assert_fresh_root(self, result)
            self.assertEqual(receipt.read_bytes(), original)
            assert_no_replacement(self, effects)

    def test_lower_tag_cannot_clear_an_unproved_target_before_effects(self) -> None:
        """A v0.1.x tag does not make an unread digest-pinned image safe."""
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.release_identities[DIGEST] = release_identity("v0.1.0", COMMIT)
            effects.release_identities[OTHER_DIGEST] = release_identity("v0.2.0", OTHER_COMMIT)
            effects.transient_target_inspect_failures = 1
            source = {"appDigest": OTHER_DIGEST, "sourceCommit": OTHER_COMMIT, "tag": "v0.1.0"}
            _path, effects, _, result = _prepare(module, root, source=source, effects=effects)
            assert_fresh_root(self, result)
            self.assertEqual(effects.transient_target_inspect_failures, 0)
            self.assertEqual(list((root / "receipts").glob("*.json")), [])
            self.assertFalse(any(call[:2] == ["docker", "pull"] for call in effects.calls))
            assert_no_replacement(self, effects)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.release_identities[DIGEST] = release_identity("v0.1.0", COMMIT)
            effects.release_identities[OTHER_DIGEST] = release_identity("v0.2.0", OTHER_COMMIT)
            source = {"appDigest": OTHER_DIGEST, "sourceCommit": OTHER_COMMIT, "tag": "v0.1.0"}
            with patch.object(module.AppUpdateHelper, "_refuse_fresh_root_release", return_value=OTHER_DIGEST):
                path, effects, _, prepared = _prepare(module, root, source=source, effects=effects)
            request_id = prepared["requestId"]
            receipt = root / "receipts" / (request_id + ".json")
            original = receipt.read_bytes()
            effects.calls.clear()
            effects.transient_target_inspect_failures = 1
            _, result = invoke(
                module,
                {"op": "start", "requestId": request_id, "maintenanceConsent": True},
                path,
                effects,
            )
            assert_fresh_root(self, result)
            self.assertEqual(effects.transient_target_inspect_failures, 0)
            self.assertEqual(receipt.read_bytes(), original)
            assert_no_replacement(self, effects)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.release_identities[DIGEST] = release_identity("v0.1.0", COMMIT)
            effects.release_identities[OTHER_DIGEST] = release_identity("v0.2.0", OTHER_COMMIT)
            source = {"appDigest": OTHER_DIGEST, "sourceCommit": OTHER_COMMIT, "tag": "v0.1.0"}
            with patch.object(module.AppUpdateHelper, "_refuse_fresh_root_release", return_value=OTHER_DIGEST):
                path, effects, _, prepared = _prepare(module, root, source=source, effects=effects)
                request_id = prepared["requestId"]
                _, started = invoke(
                    module,
                    {"op": "start", "requestId": request_id, "maintenanceConsent": True},
                    path,
                    effects,
                )
            self.assertEqual(started["stage"], "launching")
            receipt = root / "receipts" / (request_id + ".json")
            original = receipt.read_bytes()
            effects.calls.clear()
            effects.absent_images.add(OTHER_DIGEST)
            _, result = invoke(module, {}, path, effects, extra_argv=["--apply", request_id], stdin_bytes=b"")
            assert_fresh_root(self, result)
            self.assertEqual(receipt.read_bytes(), original)
            self.assertFalse(any(call[:2] == ["docker", "pull"] for call in effects.calls))
            assert_no_replacement(self, effects)

    def test_first_lookup_digest_mismatch_refuses_before_effects(self) -> None:
        """A first RepoDigest miss refuses, and the next admission still proves the series."""
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.release_identities[DIGEST] = release_identity("v0.1.0", COMMIT)
            effects.release_identities[OTHER_DIGEST] = release_identity("v0.2.0", OTHER_COMMIT)
            effects.target_repo_digest_misses = 1
            source = {"appDigest": OTHER_DIGEST, "sourceCommit": OTHER_COMMIT, "tag": "v0.2.0"}
            _path, effects, _, result = _prepare(module, root, source=source, effects=effects)
            assert_digest_refusal(self, result)
            self.assertEqual(effects.target_repo_digest_misses, 0)
            self.assertEqual(list((root / "receipts").glob("*.json")), [])
            self.assertEqual(journal_scopes(effects), [])
            self.assertFalse(any(call[:2] == ["docker", "pull"] for call in effects.calls))
            assert_no_replacement(self, effects)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            source = pin_series(effects, "v0.1.0", "v0.2.0")
            _path, effects, _, result = _prepare(module, root, source=source, effects=effects)
            assert_fresh_root(self, result)
            self.assertEqual(list((root / "receipts").glob("*.json")), [])
            self.assertEqual(journal_scopes(effects), [])
            self.assertTrue(
                any(call[:2] == ["docker", "cp"] and str(call[2]).endswith(RELEASE_IDENTITY_FILE) for call in effects.calls)
            )
            assert_no_replacement(self, effects)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.release_identities[DIGEST] = release_identity("v0.1.0", COMMIT)
            effects.release_identities[OTHER_DIGEST] = release_identity("v0.2.0", OTHER_COMMIT)
            source = {"appDigest": OTHER_DIGEST, "sourceCommit": OTHER_COMMIT, "tag": "v0.2.0"}
            with patch.object(module.AppUpdateHelper, "_refuse_fresh_root_release", return_value=OTHER_DIGEST):
                path, effects, _, prepared = _prepare(module, root, source=source, effects=effects)
            request_id = prepared["requestId"]
            receipt = root / "receipts" / (request_id + ".json")
            original = receipt.read_bytes()
            effects.calls.clear()
            effects.target_repo_digest_misses = 1
            _, result = invoke(
                module,
                {"op": "start", "requestId": request_id, "maintenanceConsent": True},
                path,
                effects,
            )
            assert_digest_refusal(self, result)
            self.assertEqual(effects.target_repo_digest_misses, 0)
            self.assertEqual(receipt.read_bytes(), original)
            self.assertEqual(journal_scopes(effects), [])
            assert_no_replacement(self, effects)

    def test_persistent_digest_mismatch_refuses_before_effects(self) -> None:
        """A RepoDigest that never matches refuses before a receipt write, pull, or launch."""
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.repo_digests = ["ghcr.io/example/openkit-app@" + OTHER_DIGEST]
            _path, effects, _, result = _prepare(module, root, effects=effects)
            assert_digest_refusal(self, result)
            self.assertEqual(list((root / "receipts").glob("*.json")), [])
            self.assertEqual(journal_scopes(effects), [])
            self.assertFalse(any(call[:2] == ["docker", "pull"] for call in effects.calls))
            assert_no_replacement(self, effects)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            path, effects, _, prepared = _prepare(module, root, effects=effects)
            request_id = prepared["requestId"]
            _, started = invoke(
                module,
                {"op": "start", "requestId": request_id, "maintenanceConsent": True},
                path,
                effects,
            )
            self.assertEqual(started["stage"], "launching", started)
            receipt = root / "receipts" / (request_id + ".json")
            original = receipt.read_bytes()
            effects.calls.clear()
            effects.repo_digests = ["ghcr.io/example/openkit-app@" + OTHER_DIGEST]
            _, result = invoke(module, {}, path, effects, extra_argv=["--apply", request_id], stdin_bytes=b"")
            assert_digest_refusal(self, result)
            self.assertEqual(receipt.read_bytes(), original)
            self.assertFalse(any(call[:2] == ["docker", "pull"] for call in effects.calls))
            self.assertEqual(journal_scopes(effects), [])
            assert_no_replacement(self, effects)

    def test_prerelease_crossing_refuses_before_prepare_effects(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            source = pin_series(effects, "v0.1.2", "v0.2.0-rc.1")
            _path, effects, _, result = _prepare(module, root, source=source, effects=effects)
            assert_fresh_root(self, result)
            self.assertEqual(list((root / "receipts").glob("*.json")), [])
            assert_no_replacement(self, effects)
            self.assertEqual(os.readlink(root / "web" / "current"), PREV_COMMIT)

    def test_unprovable_identity_holds_before_effects(self) -> None:
        module = load_helper()
        cases = (
            {"running": None, "target": release_identity("v0.2.0", OTHER_COMMIT)},
            {"running": release_identity("v0.1.0"), "target": None},
            {"running": {"releaseTag": None, "sourceCommit": COMMIT}, "target": release_identity("v0.2.0", OTHER_COMMIT)},
        )
        for case in cases:
            with self.subTest(case=case), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                effects = RecordingEffects()
                effects.release_identities[DIGEST] = case["running"]
                effects.release_identities[OTHER_DIGEST] = case["target"]
                source = {
                    "appDigest": OTHER_DIGEST,
                    "sourceCommit": OTHER_COMMIT,
                    "tag": "v0.2.0",
                }
                _path, effects, _, result = _prepare(module, root, source=source, effects=effects)
                assert_fresh_root(self, result)
                self.assertEqual(list((root / "receipts").glob("*.json")), [])
                assert_no_replacement(self, effects)

    def test_env_alias_and_receipt_tag_cannot_hide_a_crossing(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.inspect_image = "ghcr.io/example/openkit-app:v0.2.0"
            effects.repo_tags = ["ghcr.io/example/openkit-app:v0.2.0"]
            effects.image_env = ["OPENKIT_RELEASE_TAG=v0.2.0"]
            effects.container_env_extra = ["OPENKIT_RELEASE_TAG=v0.2.0"]
            effects.release_identities[DIGEST] = release_identity("v0.1.0", COMMIT)
            effects.release_identities[OTHER_DIGEST] = release_identity("v0.2.0", OTHER_COMMIT)
            source = {
                "appDigest": OTHER_DIGEST,
                "sourceCommit": OTHER_COMMIT,
                "tag": "v0.1.0",
            }
            _path, effects, _, result = _prepare(module, root, source=source, effects=effects)
            assert_fresh_root(self, result)
            self.assertEqual(list((root / "receipts").glob("*.json")), [])
            assert_no_replacement(self, effects)
            self.assertIn(DIGEST, [call[-1] for call in effects.calls if call[:2] == ["docker", "create"]])

    def test_env_alias_and_receipt_tag_cannot_invent_a_crossing(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.inspect_image = "ghcr.io/example/openkit-app:v0.1.0"
            effects.repo_tags = ["ghcr.io/example/openkit-app:v0.1.0"]
            effects.image_env = ["OPENKIT_RELEASE_TAG=v0.1.0"]
            effects.container_env_extra = ["OPENKIT_RELEASE_TAG=v0.1.0"]
            effects.candidate_journal_entries["workspace"] = ["0000_setup", "0001_append"]
            source = pin_series(effects, "v0.2.0", "v0.2.1")
            source["tag"] = "v0.1.0"
            _path, effects, _, result = _prepare(module, root, source=source, effects=effects)
            error = result.get("error") or {}
            self.assertEqual(error.get("code"), "app_update_invalid_request", result)
            self.assertIn("workspace migration journal", error.get("message", ""))
            self.assertIn("stopped-App", error.get("message", ""))
            self.assertNotIn("fresh Data Root", error.get("message", ""))
            self.assertEqual(list((root / "receipts").glob("*.json")), [])
            assert_no_replacement(self, effects)

    def test_same_series_reaches_four_journal_check_and_stopped_operator_path(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.candidate_journal_entries["core"] = ["0000_setup", "0001_append"]
            source = pin_series(effects, "v0.2.0", "v0.2.1")
            _path, effects, _, result = _prepare(module, root, source=source, effects=effects)
            error = result.get("error") or {}
            self.assertEqual(error.get("code"), "app_update_invalid_request", result)
            self.assertIn("core migration journal", error.get("message", ""))
            self.assertIn("stopped-App", error.get("message", ""))
            self.assertIn("verified cold", error.get("message", ""))
            self.assertNotIn("fresh Data Root", error.get("message", ""))
            # The check refuses at the first differing scope, after comparing app and core.
            self.assertGreaterEqual(journal_scopes(effects).count("app"), 2)
            self.assertGreaterEqual(journal_scopes(effects).count("core"), 2)
            self.assertEqual(list((root / "receipts").glob("*.json")), [])
            assert_no_replacement(self, effects)
            self.assertEqual(os.readlink(root / "web" / "current"), PREV_COMMIT)

    def test_nested_nanohost_journal_difference_refuses_before_change(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.candidate_journal_entries["extensions/nanohost"] = ["0000_setup", "0006_rename_last_used_entry"]
            source = pin_series(effects, "v0.2.0", "v0.2.1")
            _path, effects, _, result = _prepare(module, root, source=source, effects=effects)
            error = result.get("error") or {}
            self.assertEqual(error.get("code"), "app_update_invalid_request", result)
            self.assertIn("extensions/nanohost migration journal", error.get("message", ""))
            self.assertIn("stopped-App", error.get("message", ""))
            self.assertNotIn("fresh Data Root", error.get("message", ""))
            self.assertEqual(list((root / "receipts").glob("*.json")), [])
            assert_no_replacement(self, effects)

    def test_rc7_journal_difference_requires_fresh_installation(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.candidate_journal_entries["core"] = ["0000_setup", "0001_append"]
            source = pin_series(effects, "v0.2.0-rc.7", "v0.2.0-rc.9")
            _path, effects, _, result = _prepare(module, root, source=source, effects=effects)
            error = result.get("error") or {}
            self.assertEqual(error.get("code"), "app_update_invalid_request", result)
            self.assertIn("fresh Data Root", error.get("message", ""))
            self.assertNotIn("stopped-App", error.get("message", ""))
            self.assertEqual(list((root / "receipts").glob("*.json")), [])
            assert_no_replacement(self, effects)

    def test_rc8_journal_difference_requires_fresh_installation(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.candidate_journal_entries["extensions/nanohost"] = ["0000_setup", "0006_rename_last_used_entry"]
            source = pin_series(effects, "v0.2.0-rc.8", "v0.2.0-rc.9")
            _path, effects, _, result = _prepare(module, root, source=source, effects=effects)
            error = result.get("error") or {}
            self.assertEqual(error.get("code"), "app_update_invalid_request", result)
            self.assertIn("fresh Data Root", error.get("message", ""))
            self.assertIn("up to rc.8", error.get("message", ""))
            self.assertNotIn("stopped-App", error.get("message", ""))
            self.assertEqual(list((root / "receipts").glob("*.json")), [])
            assert_no_replacement(self, effects)

    def test_same_series_prerelease_prepares_after_four_journal_check(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            source = pin_series(effects, "v0.2.0-rc.1", "v0.2.0")
            _path, effects, _, prepared = _prepare(module, root, source=source, effects=effects)
            self.assertEqual(prepared.get("stage"), "prepared", prepared)
            self.assertCountEqual(
                set(journal_scopes(effects)),
                {"app", "core", "user", "workspace", "extensions/nanohost", "services/server-knowledge"},
            )
            self.assertNotIn("fresh Data Root", json.dumps(prepared))

    def test_start_and_apply_refuse_legacy_receipt_for_workspace_migration(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.candidate_journal_entries["workspace"] = ["0000_setup", "0001_append"]
            with patch.object(module.AppUpdateHelper, "_assert_migration_free"):
                path, effects, _, prepared = _prepare(module, root, effects=effects)
            request_id = prepared["requestId"]
            receipt = root / "receipts" / (request_id + ".json")
            original = receipt.read_bytes()

            _, start = invoke(module, {"op": "start", "requestId": request_id, "maintenanceConsent": True}, path, effects)
            self.assertEqual(start["error"]["code"], "app_update_invalid_request", start)
            self.assertIn("workspace migration journal", start["error"]["message"])
            self.assertEqual(receipt.read_bytes(), original)
            self.assertFalse(any(call[:1] == ["systemd-run"] for call in effects.calls))

            _, apply = invoke(module, {}, path, effects, extra_argv=["--apply", request_id], stdin_bytes=b"")
            self.assertEqual(apply["stage"], "failed", apply)
            self.assertEqual(apply["errorCode"], "app_update_invalid_request", apply)
            self.assertEqual(effects.running, {CONTAINER})
            self.assertEqual(effects.containers, {CONTAINER})
            self.assertEqual(os.readlink(root / "web" / "current"), PREV_COMMIT)
            self.assertFalse(any(call[:2] in (["docker", "stop"], ["docker", "rename"], ["docker", "run"]) for call in effects.calls))

    def test_prepare_refuses_missing_target_journal_and_removes_inspection_container(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.missing_candidate_journal = "user"
            _, effects, _, result = _prepare(module, root, effects=effects)

            self.assertEqual(result["error"]["code"], "app_update_unavailable", result)
            self.assertIn("user migration journal", result["error"]["message"])
            self.assertIn(["docker", "rm", "-v", JOURNAL_CONTAINER_ID], effects.calls)
            self.assertEqual(list((root / "receipts").glob("*.json")), [])
            self.assertEqual(effects.running, {CONTAINER})

    def test_formatting_only_journal_change_still_matches(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            effects = RecordingEffects()
            run = effects.run

            def reformat_target_journal(argv, timeout=None):
                result = run(argv, timeout)
                if (
                    argv[:2] == ["docker", "cp"]
                    and argv[2].startswith(JOURNAL_CONTAINER_ID + ":")
                    and argv[2].endswith("/meta/_journal.json")
                ):
                    path = Path(argv[-1])
                    journal = json.loads(path.read_text(encoding="utf-8"))
                    entry = dict(reversed(list(journal["entries"][0].items())))
                    entry["idx"] = -0.0
                    journal["entries"][0] = entry
                    path.write_text(json.dumps(journal, indent=2) + "\n", encoding="utf-8")
                return result

            effects.run = reformat_target_journal
            _, _, _, prepared = _prepare(module, Path(tmp), effects=effects)
            self.assertEqual(prepared.get("stage"), "prepared", prepared)

    def test_apply_reads_live_migrations_from_layout_report(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            _config_path, effects, _prepared, body = _start_apply(module, Path(tmp))
            self.assertEqual(body["stage"], "succeeded", body)
            self.assertTrue(
                any(url.endswith("/api/app/operations/storage.layout-report") for url in effects.http_calls)
            )
            self.assertFalse(any(url.endswith("/api/diagnostics") for url in effects.http_calls))

    def test_smoke_failure_keeps_the_real_target_error(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            config_path, effects, _code, prepared = _prepare(module, root, effects=effects)
            invoke(
                module,
                {"maintenanceConsent": True, "op": "start", "requestId": prepared["requestId"]},
                config_path,
                effects=effects,
            )
            run = effects.run

            def smoke_fail(argv, timeout=None):
                if argv[:2] == ["docker", "run"] and "openkit-app-smoke" in argv:
                    return 1, "", "Missing required restore flag: --backup-root\nCaddy failed to bind\n"
                return run(argv, timeout)

            effects.run = smoke_fail
            body = invoke(
                module,
                {},
                config_path,
                effects=effects,
                extra_argv=["--apply", prepared["requestId"]],
                stdin_bytes=b"",
            )[1]
            self.assertEqual(body["stage"], "failed", body)
            self.assertIn("Caddy failed to bind", body.get("error") or body.get("message") or "")
            self.assertNotIn("Missing required restore flag", json.dumps(body))
            self.assertEqual(effects.running, {CONTAINER})


class PrepareReceiptTests(unittest.TestCase):
    def test_prepare_writes_host_uuid_receipt_pinning_source_and_current_image(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            config_path = write_config(root)
            effects = RecordingEffects()
            effects.bind(root)
            code, body = invoke(
                module,
                {
                    "expectedCurrentImageId": DIGEST,
                    "op": "prepare",
                    "source": RELEASE_SOURCE,
                },
                config_path,
                effects=effects,
            )

            self.assertEqual(code, 0)
            self.assertEqual(body["stage"], "prepared")
            self.assertEqual(body["outcome"], "prepared")
            self.assertEqual(body["source"], RELEASE_SOURCE)
            self.assertEqual(body["expectedCurrentImageId"], DIGEST)
            self.assertIsNone(body["jobId"])
            uuid.UUID(body["requestId"])
            receipt = root / "receipts" / (body["requestId"] + ".json")
            self.assertTrue(receipt.is_file())
            self.assertFalse(receipt.is_symlink())
            stored = json.loads(receipt.read_text(encoding="utf-8"))
            self.assertEqual(stored["schemaVersion"], 1)
            self.assertEqual(stored["source"], RELEASE_SOURCE)
            self.assertEqual(stored["expectedCurrentImageId"], DIGEST)
            self.assertEqual(
                effects.calls[:3],
                [
                    ["docker", "inspect", "--format", "{{json .}}", CONTAINER],
                    ["docker", "image", "inspect", "--format", "{{json .}}", DIGEST],
                    ["docker", "image", "inspect", "--format", "{{json .}}", "ghcr.io/example/openkit-app@" + DIGEST],
                ],
            )
            self.assertFalse(any(call[:2] == ["docker", "pull"] for call in effects.calls))


class ClosedStdinTests(unittest.TestCase):
    def test_rejects_unknown_fields_shell_fragments_and_stage_verb(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            config_path = write_config(Path(tmp))
            cases = [
                {
                    "command": "docker restart",
                    "expectedCurrentImageId": DIGEST,
                    "op": "prepare",
                    "source": {"kind": "commit", "sourceCommit": COMMIT},
                },
                {"op": "stage", "sourceCommit": COMMIT},
                {"op": "apply", "requestId": "11111111-1111-4111-8111-111111111111"},
                {"op": "start", "requestId": "11111111-1111-4111-8111-111111111111"},
                {"op": "status", "requestId": "req_not_a_host_uuid"},
            ]
            for payload in cases:
                _code, body = invoke(module, payload, config_path)
                self.assertEqual(body["error"]["code"], "app_update_invalid_request", payload)

    def test_ignores_ssh_original_command_and_rejects_oversized_stdin(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            config_path = write_config(root)
            effects = RecordingEffects()
            effects.bind(root)
            _code, body = invoke(
                module,
                {
                    "expectedCurrentImageId": DIGEST,
                    "op": "prepare",
                    "source": RELEASE_SOURCE,
                },
                config_path,
                effects=effects,
                environ={"SSH_ORIGINAL_COMMAND": "rm -rf /; docker restart"},
            )
            self.assertEqual(body["stage"], "prepared")
            oversized = b"{" + (b"x" * (16 * 1024))
            _code, body = invoke(module, {}, config_path, stdin_bytes=oversized)
            self.assertEqual(body["error"]["code"], "app_update_invalid_request")
            self.assertRegex(body["error"]["message"], r"16 KiB")

    def test_stdin_deadline_expires_before_a_closed_object_arrives(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            ticks = {"n": 0}

            def now() -> float:
                ticks["n"] += 1
                return 0.0 if ticks["n"] == 1 else 20.0

            _code, body = invoke(
                module,
                {},
                write_config(Path(tmp)),
                stdin_bytes=b"",
                now=now,
            )
            self.assertEqual(body["error"]["code"], "app_update_invalid_request")
            self.assertRegex(body["error"]["message"], r"10 second")


class ReceiptLifecycleTests(unittest.TestCase):
    def test_unknown_job_explanation_uses_the_configured_deadline(self) -> None:
        """Status persists the same missing-job deadline that controls the transition."""
        module = load_helper()
        for configured_deadline in (None, 75, 75.5):
            with self.subTest(deadline=configured_deadline), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                clock = {"t": 1_000_000.0}
                config = (
                    {} if configured_deadline is None
                    else {"launchUnknownAfterSeconds": configured_deadline}
                )
                deadline = 30 if configured_deadline is None else configured_deadline
                path, effects, _, prepared = _prepare(
                    module, root, now=lambda: clock["t"], **config
                )
                request_id = prepared["requestId"]
                code, started = invoke(
                    module,
                    {"op": "start", "requestId": request_id, "maintenanceConsent": True},
                    path, effects, now=lambda: clock["t"],
                )
                self.assertEqual(code, 0, started)
                self.assertEqual(started["stage"], "launching")
                effects.active_units.clear()
                clock["t"] += deadline - 0.5
                code, waiting = invoke(
                    module, {"op": "status", "requestId": request_id},
                    path, effects, now=lambda: clock["t"],
                )
                self.assertEqual(code, 0, waiting)
                self.assertEqual(waiting["stage"], "launching")
                clock["t"] += 0.5
                code, unknown = invoke(
                    module, {"op": "status", "requestId": request_id},
                    path, effects, now=lambda: clock["t"],
                )
                self.assertEqual(code, 0, unknown)
                self.assertEqual(unknown["stage"], "unknown")
                self.assertEqual(unknown["outcome"], "unknown")
                expected_error = "Launch intent has no live job after %s seconds." % deadline
                self.assertEqual(unknown["error"], expected_error)
                receipt = root / "receipts" / (request_id + ".json")
                saved = json.loads(receipt.read_text(encoding="utf-8"))
                self.assertEqual(saved["error"], expected_error)

    def test_missing_status_is_not_found_and_start_refuses_without_new_effects(self) -> None:
        module = load_helper()
        missing = "11111111-1111-4111-8111-111111111111"
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            config_path = write_config(root)
            effects = RecordingEffects()
            _code, start_body = invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": missing,
                },
                config_path,
                effects=effects,
            )
            _code, status_body = invoke(
                module, {"op": "status", "requestId": missing}, config_path, effects=effects
            )
            self.assertEqual(effects.calls, [])
            self.assertEqual(effects.http_calls, [])
            self.assertEqual(list((root / "receipts").iterdir()), [])
            self.assertEqual(start_body["error"]["code"], "app_update_recovery_required")
            self.assertEqual(status_body["error"]["code"], "app_update_not_found")

    def test_status_distinguishes_never_issued_id_from_removed_receipt(self) -> None:
        module = load_helper()
        never_issued = "11111111-1111-4111-8111-111111111111"
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            config_path, effects, _code, prepared = _prepare(module, root)
            issued = prepared["requestId"]
            receipt = root / "receipts" / (issued + ".json")
            self.assertTrue(receipt.is_file())
            receipt.unlink()
            effects.calls.clear()
            effects.http_calls.clear()
            _code, removed = invoke(
                module, {"op": "status", "requestId": issued}, config_path, effects=effects
            )
            _code, unknown = invoke(
                module, {"op": "status", "requestId": never_issued}, config_path, effects=effects
            )
            _code, started = invoke(
                module,
                {"maintenanceConsent": True, "op": "start", "requestId": never_issued},
                config_path,
                effects=effects,
            )
            _code, removed_start = invoke(
                module,
                {"maintenanceConsent": True, "op": "start", "requestId": issued},
                config_path,
                effects=effects,
            )
            self.assertEqual(effects.calls, [])
            self.assertEqual(effects.http_calls, [])
            self.assertFalse(receipt.exists())
            self.assertFalse((root / "receipts" / (never_issued + ".json")).exists())
            self.assertEqual(removed["error"]["code"], "app_update_recovery_required")
            self.assertEqual(
                removed["error"]["message"],
                "Receipt removed or commit-only: recovery needed.",
            )
            self.assertEqual(unknown["error"]["code"], "app_update_not_found")
            self.assertEqual(
                unknown["error"]["message"],
                "No receipt was ever created for this request ID here.",
            )
            self.assertEqual(started["error"]["code"], "app_update_recovery_required")
            self.assertEqual(started["error"]["message"], "App-update receipt is missing.")
            self.assertEqual(removed_start["error"]["code"], "app_update_recovery_required")
            self.assertEqual(removed_start["error"]["message"], "App-update receipt is missing.")
            self.assertFalse(receipt.exists())

    def test_lost_receipt_directory_stays_uncertain_after_start_or_prepare(self) -> None:
        """Recreating a missing store must not turn old issued IDs into negatives."""
        for action in ("start", "prepare"):
            with self.subTest(action=action), tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
                module = load_helper()
                root = Path(tmp)
                config_path, effects, code, old = _prepare(module, root)
                self.assertEqual(code, 0, old)
                old_id = old["requestId"]
                _code, read = invoke(load_helper(), {"op": "status", "requestId": old_id}, config_path, effects=effects)
                self.assertEqual(read["stage"], "prepared")
                receipts = root / "receipts"
                saved = root / "saved-receipts"
                receipts.rename(saved)
                old_bytes = (saved / (old_id + ".json")).read_bytes()
                _code, missing = invoke(load_helper(), {"op": "status", "requestId": old_id}, config_path, effects=effects)
                self.assertEqual(missing["error"]["code"], "app_update_recovery_required")
                self.assertFalse(receipts.exists())
                prepare = {"op": "prepare", "source": RELEASE_SOURCE, "expectedCurrentImageId": DIGEST}
                if action == "start":
                    effects.calls.clear()
                    effects.http_calls.clear()
                    _code, refused = invoke(load_helper(), {"op": "start", "requestId": old_id,
                                                           "maintenanceConsent": True}, config_path, effects=effects)
                    self.assertEqual(refused["error"]["code"], "app_update_recovery_required")
                    self.assertEqual(effects.calls, [])
                    self.assertEqual(effects.http_calls, [])
                    _code, reopened = invoke(load_helper(), {"op": "status", "requestId": old_id}, config_path, effects=effects)
                    self.assertEqual(reopened["error"]["code"], "app_update_recovery_required")
                _code, fresh = invoke(load_helper(), prepare, config_path, effects=effects)
                self.assertEqual(fresh["stage"], "prepared")
                _code, reread = invoke(load_helper(), {"op": "status", "requestId": fresh["requestId"]}, config_path, effects=effects)
                self.assertEqual(reread["stage"], "prepared")
                _code, reopened = invoke(load_helper(), {"op": "status", "requestId": old_id}, config_path, effects=effects)
                self.assertEqual(reopened["error"]["code"], "app_update_recovery_required")
                _code, unknown = invoke(load_helper(), {"op": "status", "requestId": str(uuid.uuid4())}, config_path, effects=effects)
                self.assertEqual(unknown["error"]["code"], "app_update_recovery_required")
                self.assertEqual((saved / (old_id + ".json")).read_bytes(), old_bytes)

    def test_store_publication_stays_uncertain_at_loss_and_staging_pause_points(self) -> None:
        """Observe status while initialization pauses after a check and before staging."""
        module = load_helper()
        cases = [(pause, action, suffix) for pause in ("checked", "staging")
                 for action in ("start", "prepare") for suffix in ("", "/", "//", "/.")]
        for pause, action, suffix in cases:
            with self.subTest(pause=pause, action=action, suffix=suffix), tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
                root = Path(tmp)
                receipts = root / "receipts"
                saved = root / "saved-receipts"
                config_path, effects, code, old = _prepare(module, root, receiptDir=str(receipts) + suffix)
                self.assertEqual(code, 0, old)
                old_id = old["requestId"]
                _code, read = invoke(load_helper(), {"op": "status", "requestId": old_id}, config_path, effects=effects)
                self.assertEqual(read["stage"], "prepared")
                old_bytes = (receipts / (old_id + ".json")).read_bytes()
                observed = []
                staging_parents = []
                real_exists = os.path.lexists
                real_mkdtemp = tempfile.mkdtemp
                real_rename = os.rename
                lost = False

                def observe(label: str) -> None:
                    """Use the public status path while the mutating request is paused."""
                    _code, body = invoke(load_helper(), {"op": "status", "requestId": old_id}, config_path, effects=effects)
                    observed.append((label, (body.get("error") or {}).get("code")))

                def lose_store() -> None:
                    """Retain the original store and observe its loss without deleting bytes."""
                    nonlocal lost
                    real_rename(receipts, saved)
                    lost = True
                    observe("lost")

                def checked(path) -> bool:
                    """Lose the target after a positive existence result but before return."""
                    exists = real_exists(path)
                    if pause == "checked" and not lost and os.path.realpath(path) == str(receipts) and exists:
                        lose_store()
                    return exists

                def staging(*args, **kwargs):
                    """Inspect status and the selected parent before staging can create anything."""
                    if kwargs.get("prefix") == ".tmp-receipts-":
                        staging_parents.append(os.path.realpath(kwargs["dir"]))
                        observe("before-staging")
                    return real_mkdtemp(*args, **kwargs)

                def publish(source, target, *args, **kwargs):
                    """Observe the target at its first visible moment after publication."""
                    result = real_rename(source, target, *args, **kwargs)
                    if os.path.realpath(target) == str(receipts):
                        observe("published")
                    return result

                if pause == "staging":
                    lose_store()
                command = {"op": "prepare", "source": RELEASE_SOURCE, "expectedCurrentImageId": DIGEST}
                if action == "start":
                    command = {"op": "start", "requestId": old_id, "maintenanceConsent": True}
                effects.calls.clear()
                effects.http_calls.clear()
                with patch.object(module.os.path, "lexists", side_effect=checked), \
                     patch.object(module.tempfile, "mkdtemp", side_effect=staging), \
                     patch.object(module.os, "rename", side_effect=publish):
                    _code, result = invoke(module, command, config_path, effects=effects)
                self.assertTrue(lost)
                observe("reopened")
                for label, observed_code in observed:
                    self.assertEqual(observed_code, "app_update_recovery_required", label)
                self.assertEqual(staging_parents, [str(root)])
                self.assertEqual([label for label, _code in observed], ["lost", "before-staging", "published", "reopened"])
                if action == "start":
                    self.assertEqual(result["error"]["code"], "app_update_recovery_required")
                    self.assertEqual(effects.calls, [])
                    self.assertEqual(effects.http_calls, [])
                    _code, result = invoke(load_helper(), {"op": "prepare", "source": RELEASE_SOURCE,
                                                          "expectedCurrentImageId": DIGEST}, config_path, effects=effects)
                self.assertEqual(result["stage"], "prepared")
                _code, reread = invoke(load_helper(), {"op": "status", "requestId": result["requestId"]}, config_path, effects=effects)
                self.assertEqual(reread["stage"], "prepared")
                _code, old_status = invoke(load_helper(), {"op": "status", "requestId": old_id}, config_path, effects=effects)
                self.assertEqual(old_status["error"]["code"], "app_update_recovery_required")
                self.assertEqual((saved / (old_id + ".json")).read_bytes(), old_bytes)

    def test_unavailable_birth_time_fails_closed_without_blocking_issuance(self) -> None:
        """A libc or filesystem without birth time cannot prove a fresh store empty."""
        for libc in (SimpleNamespace(), SimpleNamespace(statx=lambda *args: 0)):
            with self.subTest(libc=libc), tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
                module = load_helper()
                root = Path(tmp)
                config_path = write_config(root)
                effects = RecordingEffects()
                with patch.object(module.ctypes, "CDLL", return_value=libc):
                    _code, unknown = invoke(module, {"op": "status", "requestId": str(uuid.uuid4())}, config_path, effects=effects)
                    self.assertEqual(unknown["error"]["code"], "app_update_recovery_required")
                    config_path, effects, code, fresh = _prepare(module, root, effects=effects)
                    self.assertEqual(code, 0, fresh)
                    self.assertEqual(fresh["stage"], "prepared")
                    _code, read = invoke(module, {"op": "status", "requestId": fresh["requestId"]}, config_path, effects=effects)
                    self.assertEqual(read["stage"], "prepared")
                    _code, uncertain = invoke(module, {"op": "status", "requestId": str(uuid.uuid4())}, config_path, effects=effects)
                    self.assertEqual(uncertain["error"]["code"], "app_update_recovery_required")

    def test_upgrade_leftover_deleted_receipt_requires_recovery(self) -> None:
        parent = load_helper()
        candidate = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            config_path, effects, code, prepared = _prepare_parent_receipt(parent, root)
            self.assertEqual(code, 0, prepared)
            self.assertEqual(prepared["stage"], "prepared")
            issued = prepared["requestId"]
            receipt = root / "receipts" / (issued + ".json")
            self.assertTrue(receipt.is_file())
            _code, reread = invoke(
                parent, {"op": "status", "requestId": issued}, config_path, effects=effects
            )
            self.assertEqual(reread["stage"], "prepared")
            receipt.unlink()
            self.assertFalse((root / "receipts" / "issued-ids").exists())
            effects.calls.clear()
            effects.http_calls.clear()
            _code, body = invoke(
                candidate, {"op": "status", "requestId": issued}, config_path, effects=effects
            )
            _code, started = invoke(
                candidate,
                {"maintenanceConsent": True, "op": "start", "requestId": issued},
                config_path,
                effects=effects,
            )
            self.assertEqual(effects.calls, [])
            self.assertEqual(effects.http_calls, [])
            self.assertFalse(receipt.exists())
            self.assertEqual(body["error"]["code"], "app_update_recovery_required")
            self.assertEqual(
                body["error"]["message"],
                "Receipt removed or commit-only: recovery needed.",
            )
            self.assertEqual(started["error"]["code"], "app_update_recovery_required")
            self.assertEqual(started["error"]["message"], "App-update receipt is missing.")

    def test_lost_or_truncated_issue_record_requires_recovery(self) -> None:
        module = load_helper()
        unknown = "44444444-4444-4444-8444-444444444444"
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            config_path, effects, _code, prepared = _prepare(module, root)
            issued = prepared["requestId"]
            receipt = root / "receipts" / (issued + ".json")
            ledger = root / "receipts" / "issued-ids"
            receipt.unlink()
            ledger.write_bytes(ledger.read_bytes()[:-2])
            effects.calls.clear()
            effects.http_calls.clear()
            _code, truncated = invoke(
                module, {"op": "status", "requestId": issued}, config_path, effects=effects
            )
            _code, hidden = invoke(
                module, {"op": "status", "requestId": unknown}, config_path, effects=effects
            )
            self.assertEqual(truncated["error"]["code"], "app_update_recovery_required")
            self.assertEqual(
                truncated["error"]["message"],
                "Receipt removed or commit-only: recovery needed.",
            )
            self.assertEqual(hidden["error"]["code"], "app_update_recovery_required")
            ledger.unlink()
            _code, lost = invoke(
                module, {"op": "status", "requestId": issued}, config_path, effects=effects
            )
            self.assertEqual(lost["error"]["code"], "app_update_recovery_required")
            self.assertEqual(
                lost["error"]["message"],
                "Receipt removed or commit-only: recovery needed.",
            )
            self.assertFalse(receipt.exists())
            self.assertEqual(effects.calls, [])

    def test_whole_record_truncation_cannot_prove_never_issued(self) -> None:
        """Losing zero or one whole UUID line must not establish a negative."""
        module = load_helper()
        for cut in (0, 37):
            with self.subTest(cut=cut), tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
                root = Path(tmp)
                config_path, effects, code, first = _prepare(module, root)
                self.assertEqual(code, 0, first)
                config_path, effects, code, second = _prepare(module, root, effects=effects)
                self.assertEqual(code, 0, second)
                ids = [first["requestId"], second["requestId"]]
                for request_id in ids:
                    _code, read = invoke(module, {"op": "status", "requestId": request_id}, config_path, effects=effects)
                    self.assertEqual(read["stage"], "prepared")
                    (root / "receipts" / (request_id + ".json")).unlink()
                history = root / "receipts" / "issued-ids"
                # Two UUID records occupy 74 bytes, independent of the completeness trailer.
                records = b"".join((request_id + "\n").encode("ascii") for request_id in sorted(ids))
                self.assertEqual(len(records), 74)
                history.write_bytes(records[:cut])
                for request_id in ids + [str(uuid.uuid4())]:
                    _code, body = invoke(load_helper(), {"op": "status", "requestId": request_id}, config_path, effects=effects)
                    self.assertEqual(body["error"]["code"], "app_update_recovery_required")
                # Issuance remains possible, but must not erase the uncertainty.
                config_path, effects, code, fresh = _prepare(module, root, effects=effects)
                self.assertEqual(code, 0, fresh)
                self.assertIsNone(fresh.get("error"), fresh)
                _code, read = invoke(load_helper(), {"op": "status", "requestId": fresh["requestId"]}, config_path, effects=effects)
                self.assertEqual(read["stage"], "prepared")
                _code, lost = invoke(module, {"op": "status", "requestId": ids[-1]}, config_path, effects=effects)
                self.assertEqual(lost["error"]["code"], "app_update_recovery_required")

    def test_cumulative_history_past_eight_mib_does_not_limit_issuance(self) -> None:
        """Only extant receipt count, not historical UUID count, bounds prepare."""
        module = load_helper()
        payload = b"".join((str(uuid.UUID(int=index + 1)) + "\n").encode("ascii") for index in range(226719))
        self.assertEqual(len(payload), 8388603)
        for sealed in (False, True):
            with self.subTest(sealed=sealed), tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
                root = Path(tmp)
                config_path = write_config(root)
                history = root / "receipts" / "issued-ids"
                history.write_bytes(complete_issue_history(payload) if sealed else payload)
                if not sealed:
                    self.assertEqual(history.stat().st_size, 8388603)
                old_id = str(uuid.UUID(int=1))
                effects = RecordingEffects()
                for _ in range(2):
                    self.assertEqual(list((root / "receipts").glob("*.json")), [])
                    config_path, effects, code, fresh = _prepare(module, root, effects=effects)
                    self.assertEqual(code, 0, fresh)
                    self.assertIsNone(fresh.get("error"), fresh)
                    _code, read = invoke(load_helper(), {"op": "status", "requestId": fresh["requestId"]}, config_path, effects=effects)
                    self.assertEqual(read["stage"], "prepared")
                    (root / "receipts" / (fresh["requestId"] + ".json")).unlink()
                    _code, removed = invoke(module, {"op": "status", "requestId": fresh["requestId"]}, config_path, effects=effects)
                    self.assertEqual(removed["error"]["code"], "app_update_recovery_required")
                self.assertGreater(history.stat().st_size, 8 * 1024 * 1024)
                _code, unknown = invoke(module, {"op": "status", "requestId": str(uuid.uuid4())}, config_path, effects=effects)
                expected = "app_update_not_found" if sealed else "app_update_recovery_required"
                self.assertEqual(unknown["error"]["code"], expected)
                _code, removed = invoke(module, {"op": "status", "requestId": old_id}, config_path, effects=effects)
                self.assertEqual(removed["error"]["code"], "app_update_recovery_required")

    def test_lost_unsealed_or_modified_history_stays_uncertain_after_issuance(self) -> None:
        """Whole-record loss and syntactically valid edits cannot prove a negative."""
        module = load_helper()
        for damage in ("lost", "unsealed", "record-loss", "record-change"):
            with self.subTest(damage=damage), tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
                root = Path(tmp)
                config_path, effects, code, first = _prepare(module, root)
                self.assertEqual(code, 0, first)
                config_path, effects, code, second = _prepare(module, root, effects=effects)
                self.assertEqual(code, 0, second)
                ids = [first["requestId"], second["requestId"]]
                for request_id in ids:
                    (root / "receipts" / (request_id + ".json")).unlink()
                history = root / "receipts" / "issued-ids"
                raw = history.read_bytes()
                if damage == "lost":
                    history.unlink()
                elif damage == "unsealed":
                    history.write_bytes(b"".join((request_id + "\n").encode("ascii") for request_id in ids))
                elif damage == "record-loss":
                    history.write_bytes(raw[37:])
                else:
                    history.write_bytes(raw.replace(ids[0].encode("ascii"), str(uuid.uuid4()).encode("ascii")))
                for request_id in ids + [str(uuid.uuid4())]:
                    _code, body = invoke(load_helper(), {"op": "status", "requestId": request_id}, config_path, effects=effects)
                    self.assertEqual(body["error"]["code"], "app_update_recovery_required")
                config_path, effects, code, fresh = _prepare(module, root, effects=effects)
                self.assertEqual(code, 0, fresh)
                self.assertIsNone(fresh.get("error"), fresh)
                _code, read = invoke(load_helper(), {"op": "status", "requestId": fresh["requestId"]}, config_path, effects=effects)
                self.assertEqual(read["stage"], "prepared")
                _code, uncertain = invoke(module, {"op": "status", "requestId": str(uuid.uuid4())}, config_path, effects=effects)
                self.assertEqual(uncertain["error"]["code"], "app_update_recovery_required")

    def test_concurrent_prepares_preserve_all_issued_ids(self) -> None:
        """Atomic snapshot replacement must not lose another writer's UUID."""
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            config_path, effects, code, first = _prepare(module, root)
            self.assertEqual(code, 0, first)
            results = []
            errors = []
            barrier = threading.Barrier(4)

            def prepare() -> None:
                try:
                    local_effects = RecordingEffects()
                    local_effects.bind(root)
                    barrier.wait(timeout=10)
                    results.append(invoke(module, {"op": "prepare", "source": RELEASE_SOURCE,
                                                  "expectedCurrentImageId": DIGEST}, config_path, effects=local_effects)[1])
                except Exception as error:
                    errors.append(error)

            threads = [threading.Thread(target=prepare) for _ in range(4)]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(timeout=30)
            self.assertTrue(all(not thread.is_alive() for thread in threads))
            self.assertEqual(errors, [])
            self.assertEqual(len(results), 4)
            ids = [first["requestId"]]
            for body in results:
                self.assertIsNone(body.get("error"), body)
                self.assertEqual(body["stage"], "prepared")
                ids.append(body["requestId"])
            self.assertEqual(len(set(ids)), 5)
            for request_id in ids:
                (root / "receipts" / (request_id + ".json")).unlink()
                _code, removed = invoke(load_helper(), {"op": "status", "requestId": request_id}, config_path, effects=effects)
                self.assertEqual(removed["error"]["code"], "app_update_recovery_required")
            _code, unknown = invoke(module, {"op": "status", "requestId": str(uuid.uuid4())}, config_path, effects=effects)
            self.assertEqual(unknown["error"]["code"], "app_update_not_found")

    def test_upgrade_uncertainty_does_not_block_new_receipts(self) -> None:
        """A deleted pre-history receipt stays uncertain after successful new issuance."""
        parent = load_helper()
        candidate = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            config_path, effects, code, old = _prepare_parent_receipt(parent, root)
            self.assertEqual(code, 0, old)
            _code, read = invoke(parent, {"op": "status", "requestId": old["requestId"]}, config_path, effects=effects)
            self.assertEqual(read["stage"], "prepared")
            (root / "receipts" / (old["requestId"] + ".json")).unlink()
            config_path, effects, code, fresh = _prepare(candidate, root, effects=effects)
            self.assertEqual(code, 0, fresh)
            self.assertIsNone(fresh.get("error"), fresh)
            _code, read = invoke(load_helper(), {"op": "status", "requestId": fresh["requestId"]}, config_path, effects=effects)
            self.assertEqual(read["stage"], "prepared")
            _code, uncertain = invoke(candidate, {"op": "status", "requestId": old["requestId"]}, config_path, effects=effects)
            self.assertEqual(uncertain["error"]["code"], "app_update_recovery_required")

    def test_issue_history_beyond_receipt_byte_limit_still_queries_and_writes(self) -> None:
        module = load_helper()
        old_id = "55555555-5555-4555-8555-555555555555"
        lines = [old_id]
        index = 0
        payload = (old_id + "\n").encode("ascii")
        while len(payload) <= 64 * 1024:
            index += 1
            lines.append("66666666-6666-4666-8666-%012x" % index)
            payload = ("\n".join(lines) + "\n").encode("ascii")
        self.assertGreater(len(payload), 64 * 1024)
        self.assertGreaterEqual(len(lines), 1772)
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            config_path = write_config(root)
            ledger = root / "receipts" / "issued-ids"
            # Seed the same complete history using the current committed format.
            ledger.write_bytes(complete_issue_history(payload))
            os.chmod(ledger, 0o600)
            fresh = "77777777-7777-4777-8777-777777777777"
            effects = RecordingEffects()
            _code, queried = invoke(
                module, {"op": "status", "requestId": fresh}, config_path, effects=effects
            )
            _code, removed = invoke(
                module, {"op": "status", "requestId": old_id}, config_path, effects=effects
            )
            self.assertEqual(queried["error"]["code"], "app_update_not_found")
            self.assertEqual(
                queried["error"]["message"],
                "No receipt was ever created for this request ID here.",
            )
            self.assertEqual(removed["error"]["code"], "app_update_recovery_required")
            self.assertEqual(
                removed["error"]["message"],
                "Receipt removed or commit-only: recovery needed.",
            )
            self.assertEqual(effects.calls, [])
            self.assertEqual(list((root / "receipts").glob("*.json")), [])
            config_path, effects, code, prepared = _prepare(module, root, effects=effects)
            self.assertEqual(code, 0, prepared)
            self.assertEqual(prepared["stage"], "prepared")
            self.assertGreater(ledger.stat().st_size, 64 * 1024)
            self.assertEqual(len(list((root / "receipts").glob("*.json"))), 1)
            effects.calls.clear()
            effects.http_calls.clear()
            _code, still_removed = invoke(
                module, {"op": "status", "requestId": old_id}, config_path, effects=effects
            )
            _code, written = invoke(
                module,
                {"op": "status", "requestId": prepared["requestId"]},
                config_path,
                effects=effects,
            )
            self.assertEqual(still_removed["error"]["code"], "app_update_recovery_required")
            self.assertEqual(written["stage"], "prepared")
            self.assertEqual(effects.calls, [])
            self.assertEqual(effects.http_calls, [])

    def test_status_without_the_configured_receipt_directory_requires_recovery(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config = write_config(root, receiptDir=str(root / "unavailable-receipts"))
            effects = RecordingEffects()
            _, body = invoke(module, {"op": "status", "requestId": str(uuid.uuid4())}, config, effects)
            self.assertEqual(body["error"]["code"], "app_update_recovery_required")
            self.assertFalse((root / "unavailable-receipts").exists())
            self.assertEqual(effects.calls, [])
            self.assertEqual(effects.http_calls, [])

    def test_expired_prepare_cannot_start_and_does_not_recreate_a_receipt(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            clock = {"t": 1_000_000.0}
            config_path, effects, _code, prepared = _prepare(module, root, now=lambda: clock["t"])
            clock["t"] += 601
            receipt = root / "receipts" / (prepared["requestId"] + ".json")
            original = receipt.read_bytes()
            effects.calls.clear()
            _code, body = invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": prepared["requestId"],
                },
                config_path,
                effects=effects,
                now=lambda: clock["t"],
            )
            self.assertEqual(body["error"]["code"], "app_update_expired")
            self.assertEqual(receipt.read_bytes(), original)
            self.assertFalse(any(call[:1] == ["systemd-run"] for call in effects.calls))

    def test_prepare_expiring_during_start_journal_reads_cannot_launch(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            clock = {"t": 1_000_000.0}
            path, effects, _, prepared = _prepare(module, root, now=lambda: clock["t"])
            request_id = prepared["requestId"]
            receipt = root / "receipts" / (request_id + ".json")
            original = receipt.read_bytes()
            clock["t"] += 599
            run = effects.run

            def slow_journal_reads(argv, timeout=None):
                if (
                    argv[:2] == ["docker", "cp"]
                    and argv[2].startswith(JOURNAL_CONTAINER_ID + ":")
                    and argv[2].endswith("/meta/_journal.json")
                ):
                    clock["t"] += 1
                return run(argv, timeout)

            effects.run = slow_journal_reads
            _, started = invoke(
                module, {"op": "start", "requestId": request_id, "maintenanceConsent": True},
                path, effects, now=lambda: clock["t"],
            )
            self.assertEqual(clock["t"], 1_000_605.0)
            self.assertEqual((started.get("error") or {}).get("code"), "app_update_expired", started)
            self.assertEqual(receipt.read_bytes(), original)
            self.assertFalse(any(call[:1] == ["systemd-run"] for call in effects.calls))

    def test_start_launches_systemd_job_and_repeat_does_not_recreate_it(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            config_path, effects, _code, prepared = _prepare(module, root)
            first = invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": prepared["requestId"],
                },
                config_path,
                effects=effects,
            )[1]
            self.assertEqual(first["stage"], "launching")
            self.assertEqual(first["outcome"], "running")
            self.assertTrue(first["jobId"].startswith("openkit-app-update-"))
            self.assertTrue(any(call[:1] == ["systemd-run"] for call in effects.calls))
            self.assertTrue(any("--apply" in call for call in effects.calls))
            receipt = root / "receipts" / (prepared["requestId"] + ".json")
            original = receipt.read_bytes()
            second = invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": prepared["requestId"],
                },
                config_path,
                effects=effects,
            )[1]
            self.assertEqual(second["requestId"], first["requestId"])
            self.assertEqual(second["stage"], "launching")
            self.assertEqual(receipt.read_bytes(), original)
            self.assertEqual(sum(1 for call in effects.calls if call[:1] == ["systemd-run"]), 1)

    def test_launch_intent_without_a_live_job_becomes_terminal_unknown(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            clock = {"t": 1_000_000.0}
            config_path, effects, _code, prepared = _prepare(module, root, now=lambda: clock["t"])
            invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": prepared["requestId"],
                },
                config_path,
                effects=effects,
                now=lambda: clock["t"],
            )
            effects.active_units.clear()
            clock["t"] += 31
            body = invoke(
                module,
                {"op": "status", "requestId": prepared["requestId"]},
                config_path,
                effects=effects,
                now=lambda: clock["t"],
            )[1]
            self.assertEqual(body["stage"], "unknown")
            self.assertEqual(body["outcome"], "unknown")
            resume = invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": prepared["requestId"],
                },
                config_path,
                effects=effects,
                now=lambda: clock["t"],
            )[1]
            self.assertEqual(resume["stage"], "unknown")
            self.assertEqual(sum(1 for call in effects.calls if call[:1] == ["systemd-run"]), 1)

    def test_stale_launch_retry_with_digest_mismatch_keeps_the_receipt(self) -> None:
        """A Start retry proves the target before it can mark a stale launch unknown."""
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            clock = {"t": 1_000_000.0}
            effects = RecordingEffects()
            path, effects, _, prepared = _prepare(module, root, effects=effects, now=lambda: clock["t"])
            request_id = prepared["requestId"]
            _, started = invoke(
                module,
                {"op": "start", "requestId": request_id, "maintenanceConsent": True},
                path,
                effects,
                now=lambda: clock["t"],
            )
            self.assertEqual(started["stage"], "launching", started)
            receipt = root / "receipts" / (request_id + ".json")
            original = receipt.read_bytes()
            effects.active_units.clear()
            effects.calls.clear()
            effects.repo_digests = ["ghcr.io/example/openkit-app@" + OTHER_DIGEST]
            clock["t"] += 31
            _, result = invoke(
                module,
                {"op": "start", "requestId": request_id, "maintenanceConsent": True},
                path,
                effects,
                now=lambda: clock["t"],
            )
            assert_digest_refusal(self, result)
            self.assertEqual(receipt.read_bytes(), original)
            assert_no_replacement(self, effects)

    def test_symlink_corrupt_and_contradictory_receipts_require_recovery(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            config_path, _effects, _code, prepared = _prepare(module, root)
            receipt = root / "receipts" / (prepared["requestId"] + ".json")
            payload = json.loads(receipt.read_text(encoding="utf-8"))
            payload["stage"] = "succeeded"
            payload["outcome"] = "succeeded"
            payload["candidateBoot"] = None
            receipt.write_text(json.dumps(payload), encoding="utf-8")
            body = invoke(
                module,
                {"op": "status", "requestId": prepared["requestId"]},
                config_path,
            )[1]
            self.assertEqual(body["error"]["code"], "app_update_recovery_required")

            other = "22222222-2222-4222-8222-222222222222"
            target = root / "receipts" / "outside.txt"
            target.write_text("nope", encoding="utf-8")
            link = root / "receipts" / (other + ".json")
            link.symlink_to(target)
            body = invoke(module, {"op": "status", "requestId": other}, config_path)[1]
            self.assertEqual(body["error"]["code"], "app_update_recovery_required")

    def test_prepare_refuses_a_full_receipt_directory(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            config_path = write_config(root)
            receipts = root / "receipts"
            for index in range(1000):
                (receipts / ("%s.json" % index)).write_text("{}", encoding="utf-8")
            body = invoke(
                module,
                {
                    "expectedCurrentImageId": DIGEST,
                    "op": "prepare",
                    "source": RELEASE_SOURCE,
                },
                config_path,
            )[1]
            self.assertEqual(body["error"]["code"], "app_update_capacity")

    def test_unconfigured_helper_reports_unconfigured(self) -> None:
        module = load_helper()
        stdout = io.StringIO()
        code = module.main(
            argv=["app-update-helper.py", "--config", "/tmp/missing-openkit-helper.json"],
            stdin=io.BytesIO(
                b'{"op":"status","requestId":"11111111-1111-4111-8111-111111111111"}\n'
            ),
            stdout=stdout,
            effects=RecordingEffects(),
            now=lambda: 1.0,
            environ={},
        )
        body = json.loads(stdout.getvalue())
        self.assertEqual(code, 0)
        self.assertEqual(body["error"]["code"], "app_update_unconfigured")


class ApplyJobTests(unittest.TestCase):
    def test_same_release_equal_web_tree_succeeds_without_replacing_live_assets(self) -> None:
        """A repeated release preserves the already matching live Web tree and pointer."""
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            source = RELEASE_SOURCE
            config_path, effects, _code, prepared = _prepare(module, root, source=source)
            live = root / "web" / COMMIT
            (root / "web" / PREV_COMMIT).rename(live)
            (live / "index.html").write_text('<div id="root"></div>\n', encoding="utf-8")
            current = root / "web" / "current"
            current.unlink()
            current.symlink_to(COMMIT)
            pointer_before = current.lstat()
            live_before = live.stat()
            file_before = (live / "index.html").stat()
            invoke(
                module,
                {"maintenanceConsent": True, "op": "start", "requestId": prepared["requestId"]},
                config_path,
                effects=effects,
            )
            body = invoke(
                module, {}, config_path, effects=effects,
                extra_argv=["--apply", prepared["requestId"]], stdin_bytes=b"",
            )[1]
            self.assertEqual(body["stage"], "succeeded", body)
            self.assertEqual(body["outcome"], "succeeded")
            self.assertTrue(body["predicates"]["webAssets"])
            self.assertEqual(current.readlink(), Path(COMMIT))
            self.assertEqual(current.lstat().st_ino, pointer_before.st_ino)
            self.assertEqual(current.lstat().st_mtime_ns, pointer_before.st_mtime_ns)
            self.assertEqual(live.stat().st_ino, live_before.st_ino)
            self.assertEqual((live / "index.html").stat().st_ino, file_before.st_ino)
            self.assertEqual((live / "index.html").read_text(), '<div id="root"></div>\n')
            self.assertFalse((root / "web" / (".%s.partial" % COMMIT)).exists())
            stored = json.loads((root / "receipts" / (prepared["requestId"] + ".json")).read_text())
            self.assertEqual(stored["stage"], "succeeded")
            self.assertEqual(stored["webLiveDigest"], stored["webStagedDigest"])

    def test_same_release_different_web_tree_refuses_before_stop(self) -> None:
        """A repeated release cannot replace different bytes at the live Web identity."""
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            source = RELEASE_SOURCE
            config_path, effects, _code, prepared = _prepare(module, root, source=source)
            live = root / "web" / COMMIT
            (root / "web" / PREV_COMMIT).rename(live)
            current = root / "web" / "current"
            current.unlink()
            current.symlink_to(COMMIT)
            pointer_before = current.lstat()
            invoke(
                module,
                {"maintenanceConsent": True, "op": "start", "requestId": prepared["requestId"]},
                config_path,
                effects=effects,
            )
            body = invoke(
                module, {}, config_path, effects=effects,
                extra_argv=["--apply", prepared["requestId"]], stdin_bytes=b"",
            )[1]
            self.assertFalse(any(
                call[:2] == ["docker", "stop"] and call[-1] == CONTAINER for call in effects.calls
            ))
            self.assertEqual(body["stage"], "failed", body)
            self.assertEqual(body["outcome"], "failed")
            self.assertEqual(
                body["error"],
                "Candidate Web directory is the live current target but its staged digest differs.",
            )
            self.assertFalse(body["previousAppRestored"])
            stored = json.loads((root / "receipts" / (prepared["requestId"] + ".json")).read_text())
            self.assertFalse(stored["appStopped"])
            self.assertEqual(effects.running, {CONTAINER})
            self.assertEqual(effects.containers, {CONTAINER})
            self.assertEqual(current.readlink(), Path(COMMIT))
            self.assertEqual(current.lstat().st_ino, pointer_before.st_ino)
            self.assertEqual(current.lstat().st_mtime_ns, pointer_before.st_mtime_ns)
            self.assertEqual((live / "index.html").read_text(), "previous-web\n")

    def test_candidate_run_failure_without_container_restores_previous_app(self) -> None:
        """A failed candidate launch with no container still restores the retained App."""
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.fail_candidate_run = True
            _config_path, effects, prepared, body = _start_apply(module, root, effects=effects)
            self.assertEqual(body["stage"], "failed", body)
            self.assertTrue(body["previousAppRestored"])
            self.assertRegex(body["error"], "Candidate App failed to start: container runtime exit code 1\\.")
            self.assertEqual(effects.containers, {CONTAINER})
            self.assertEqual(effects.running, {CONTAINER})
            self.assertFalse(effects.replaced)
            self.assertIn(["docker", "rename", CONTAINER, PREVIOUS], effects.calls)
            self.assertIn(["docker", "rename", PREVIOUS, CONTAINER], effects.calls)
            self.assertIn(["docker", "start", CONTAINER], effects.calls)
            self.assertEqual(
                [call for call in effects.calls if call[:2] == ["docker", "stop"]],
                [["docker", "stop", "--time", "60", CONTAINER]],
            )
            self.assertFalse(any(
                call[:3] == ["docker", "rename", CONTAINER] and ".failed-" in call[-1]
                for call in effects.calls
            ))
            self.assertEqual((root / "web" / "current").readlink(), Path(PREV_COMMIT))
            self.assertEqual((root / "web" / PREV_COMMIT / "index.html").read_text(), "previous-web\n")
            stored = json.loads((root / "receipts" / (prepared["requestId"] + ".json")).read_text())
            self.assertTrue(stored["appStopped"])
            self.assertTrue(stored["previousAppRestored"])

    def test_restoration_refuses_another_running_data_root_writer(self) -> None:
        """Candidate absence never permits starting the retained App beside another writer."""
        module = load_helper()
        for candidate_exists in (False, True):
            with self.subTest(candidate_exists=candidate_exists):
                with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
                    root = Path(tmp)
                    config_path = write_config(root)
                    effects = RecordingEffects()
                    effects.bind(root)
                    effects.containers = {PREVIOUS, "another-writer"}
                    effects.running = {"another-writer"}
                    if candidate_exists:
                        effects.containers.add(CONTAINER)
                        effects.running.add(CONTAINER)
                    helper = module.AppUpdateHelper(module.load_config(str(config_path)), effects, lambda: 1_000_000.0)
                    with self.assertRaisesRegex(module.HelperError, "Active writable Data Root users"):
                        helper._restore_previous({"retainedContainerName": PREVIOUS})
                    self.assertFalse(any(call[:2] == ["docker", "start"] for call in effects.calls))
                    self.assertFalse(any(call[:2] == ["docker", "rename"] for call in effects.calls))
                    self.assertIn(PREVIOUS, effects.containers)
                    self.assertEqual(effects.running, {"another-writer"})

    def test_missing_candidate_recovery_refuses_unavailable_writer_inspection(self) -> None:
        """A listed writer with failed or non-JSON inspection cannot admit retained-App start."""
        module = load_helper()
        for observation in ((1, "", "writer inspect failed"), (0, "not-json", "")):
            with self.subTest(observation=observation):
                with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
                    root = Path(tmp)
                    effects = RecordingEffects()
                    effects.fail_candidate_run = True
                    original_run = effects.run
                    inspected_writers = []

                    def run(argv, timeout=None):
                        result = original_run(argv, timeout=timeout)
                        if argv[:2] == ["docker", "run"] and "--detach" in argv:
                            effects.containers.add("another-writer")
                            effects.running.add("another-writer")
                        if argv == ["docker", "inspect", "--format", "{{json .}}", "another-writer"]:
                            inspected_writers.append(argv[-1])
                            return observation
                        return result

                    effects.run = run
                    _config_path, effects, _prepared, body = _start_apply(module, root, effects=effects)
                    self.assertEqual(body["stage"], "recovery_required", body)
                    self.assertFalse(body["previousAppRestored"])
                    self.assertRegex(body["error"], "Candidate App failed to start: container runtime exit code 1\\.")
                    self.assertEqual(inspected_writers, ["another-writer"])
                    self.assertEqual(effects.running, {"another-writer"})
                    self.assertEqual(effects.containers, {PREVIOUS, "another-writer"})
                    self.assertFalse(any(call[:2] == ["docker", "start"] for call in effects.calls))
                    self.assertNotIn(["docker", "rename", PREVIOUS, CONTAINER], effects.calls)

    def test_unavailable_writer_inspection_refuses_before_app_stop(self) -> None:
        """Unavailable running-container evidence refuses the maintenance window unchanged."""
        module = load_helper()
        for observation in ((1, "", "writer inspect failed"), (0, "not-json", "")):
            with self.subTest(observation=observation):
                with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
                    root = Path(tmp)
                    effects = RecordingEffects()
                    original_run = effects.run
                    scanning_writers = False
                    inspected_writers = []

                    def run(argv, timeout=None):
                        nonlocal scanning_writers
                        result = original_run(argv, timeout=timeout)
                        if argv[:2] == ["docker", "ps"] and "status=running" in argv:
                            scanning_writers = True
                        if scanning_writers and argv == ["docker", "inspect", "--format", "{{json .}}", CONTAINER]:
                            inspected_writers.append(argv[-1])
                            return observation
                        return result

                    effects.run = run
                    _config_path, effects, prepared, body = _start_apply(module, root, effects=effects)
                    self.assertEqual(body["stage"], "failed", body)
                    self.assertRegex(body["error"], "Running container.*inspect|Running container.*JSON")
                    self.assertEqual(inspected_writers, [CONTAINER])
                    self.assertEqual(effects.running, {CONTAINER})
                    self.assertEqual(effects.containers, {CONTAINER})
                    self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))
                    stored = json.loads((root / "receipts" / (prepared["requestId"] + ".json")).read_text())
                    self.assertFalse(stored["appStopped"])

    def test_stopped_candidate_existence_probe_failure_restores_previous_app(self) -> None:
        """An indeterminate existence probe keeps the candidate stop-and-rename recovery path."""
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.accepting_product_work_after = False
            original_run = effects.run
            failed_probes = []

            def run(argv, timeout=None):
                result = original_run(argv, timeout=timeout)
                if argv[:2] == ["docker", "run"] and "--detach" in argv:
                    effects.running.discard(CONTAINER)
                # Inject the same one-shot operational error at the old or revised existence probe.
                if effects.replaced and not failed_probes and argv in (
                    ["docker", "inspect", CONTAINER],
                    ["docker", "ps", "-a", "--format", "{{.Names}}"],
                ):
                    self.assertIn(CONTAINER, effects.containers)
                    self.assertNotIn(CONTAINER, effects.running)
                    failed_probes.append(list(argv))
                    return 1, "", "existence probe failed"
                return result

            effects.run = run
            _config_path, effects, prepared, body = _start_apply(module, root, effects=effects)
            self.assertEqual(body["stage"], "failed", body)
            self.assertTrue(body["previousAppRestored"])
            self.assertEqual(len(failed_probes), 1)
            failed = "%s.failed-%s" % (CONTAINER, prepared["requestId"].split("-")[0])
            self.assertIn(["docker", "stop", "--time", "30", CONTAINER], effects.calls)
            self.assertIn(["docker", "rename", CONTAINER, failed], effects.calls)
            self.assertIn(["docker", "rename", PREVIOUS, CONTAINER], effects.calls)
            self.assertIn(["docker", "start", CONTAINER], effects.calls)
            self.assertEqual(effects.containers, {CONTAINER, failed})
            self.assertEqual(effects.running, {CONTAINER})

    def test_release_apply_uses_deployment_bindings_stages_web_before_stop_and_leaves_config(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            config_path, effects, _code, prepared = _prepare(module, root)
            config_before = (root / "data" / "config" / "server.jsonc").read_text(encoding="utf-8")
            start = invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": prepared["requestId"],
                },
                config_path,
                effects=effects,
            )[1]
            effects.status_probe = {"requestId": prepared["requestId"]}
            body = invoke(
                module,
                {},
                config_path,
                effects=effects,
                extra_argv=["--apply", prepared["requestId"]],
                stdin_bytes=b"",
            )[1]
            self.assertEqual(body["stage"], "succeeded", body)
            self.assertEqual(body["outcome"], "succeeded")
            self.assertEqual(body["candidateImageId"], DIGEST)
            self.assertEqual(body["previousAppRestored"], False)
            self.assertEqual(body["candidateBoot"]["sourceCommit"], COMMIT)
            self.assertTrue(body["predicates"]["imageMatch"])
            self.assertTrue(body["predicates"]["sourceMatch"])
            self.assertTrue(body["predicates"]["webAssets"])
            self.assertTrue(body["predicates"]["nanohostReady"])
            docker = [call for call in effects.calls if call and call[0] == "docker"]
            self.assertTrue(any(call[:2] == ["docker", "pull"] and DIGEST in call[2] for call in docker))
            create_index = next(i for i, call in enumerate(docker) if call == ["docker", "create", "ghcr.io/example/openkit-app@" + DIGEST])
            cp_index = next(i for i, call in enumerate(docker) if call[:2] == ["docker", "cp"] and call[2].endswith(":/srv/web/."))
            stop_index = next(
                i for i, call in enumerate(docker) if call[:2] == ["docker", "stop"] and CONTAINER in call
            )
            run = [call for call in docker if call[:2] == ["docker", "run"] and "--detach" in call][0]
            run_index = docker.index(run)
            self.assertLess(create_index, stop_index)
            self.assertLess(cp_index, stop_index)
            self.assertLess(stop_index, run_index)
            self.assertIn("--network", run)
            self.assertIn("host", run)
            self.assertTrue(any(item.startswith(effects.data_root + ":/data/openkit") for item in run))
            self.assertTrue(
                any(item.startswith(effects.data_root + ".backups:/data/openkit.backups") for item in run)
            )
            self.assertTrue(
                any(item.startswith(effects.data_root + ".telemetry:/data/openkit.telemetry") for item in run)
            )
            self.assertTrue(any("/run/secrets/openkit-vault.key" in item for item in run))
            self.assertTrue(any("/run/nanohost-credentials" in item for item in run))
            self.assertIn(
                "type=bind,src=%s,dst=%s,readonly" % (effects.ssh_identity, APP_UPDATE_IDENTITY_DEST),
                run,
            )
            self.assertIn(
                "type=bind,src=%s,dst=%s,readonly" % (effects.ssh_known_hosts, APP_UPDATE_KNOWN_HOSTS_DEST),
                run,
            )
            self.assertFalse(any("dst=/srv/repos" in item for item in run))
            self.assertIn("--log-opt", run)
            self.assertIn("--runtime", run)
            self.assertEqual(run[run.index("--runtime") + 1], "runc")
            self.assertFalse(any(call[:1] == ["systemctl"] and "nanohost" in " ".join(call).lower() for call in effects.calls))
            self.assertEqual(str((root / "web" / "current").readlink()), COMMIT)
            self.assertTrue((root / "web" / COMMIT / "index.html").is_file())
            self.assertEqual(
                (root / "data" / "config" / "server.jsonc").read_text(encoding="utf-8"),
                config_before,
            )
            self.assertIn(HTTPS_SAMPLE, config_before)
            self.assertEqual(start["jobId"], body["jobId"])
            self.assertTrue(any(url.endswith("/api/app/operations/credential.list") for url in effects.http_calls))
            self.assertFalse(any(url.endswith("/api/app/operations/workspace.list") for url in effects.http_calls))
            self.assertTrue(body["predicates"]["retainedAuthRead"])
            self.assertFalse(any(url.endswith("/api/app/operations/token.list") for url in effects.http_calls))

    def test_app_update_ssh_rw_or_missing_refuses_before_stop(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            config_path, effects, _code, prepared = _prepare(module, root, effects=effects)
            effects.omit_app_update_ssh = True
            invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": prepared["requestId"],
                },
                config_path,
                effects=effects,
            )
            body = invoke(
                module,
                {},
                config_path,
                effects=effects,
                extra_argv=["--apply", prepared["requestId"]],
                stdin_bytes=b"",
            )[1]
            self.assertEqual(body["stage"], "failed", body)
            self.assertRegex(body["error"] or "", r"App-update SSH")
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))

        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            config_path, effects, _code, prepared = _prepare(module, root, effects=effects)
            effects.ssh_rw = True
            invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": prepared["requestId"],
                },
                config_path,
                effects=effects,
            )
            body = invoke(
                module,
                {},
                config_path,
                effects=effects,
                extra_argv=["--apply", prepared["requestId"]],
                stdin_bytes=b"",
            )[1]
            self.assertEqual(body["stage"], "failed", body)
            self.assertRegex(body["error"] or "", r"readonly")
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))

    def test_configured_repository_directory_preserves_exact_srv_repos_bind(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            repos = root / "workspaces-repos"
            repos.mkdir()
            effects = RecordingEffects()
            effects.extra_mounts = [
                {"Destination": "/srv/repos", "RW": True, "Source": str(repos), "Type": "bind"}
            ]
            _config_path, effects, _prepared, body = _start_apply(
                module, root, effects=effects, repositoryDirectory=str(repos)
            )
            self.assertEqual(body["stage"], "succeeded", body)
            run = [call for call in effects.calls if call[:2] == ["docker", "run"] and "--detach" in call][0]
            self.assertIn("type=bind,src=%s,dst=/srv/repos" % repos, run)
            self.assertFalse(any(item.endswith(",dst=/srv/repos,readonly") for item in run))

    def test_missing_mismatched_or_undeclared_repository_bind_refuses_before_stop(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            repos = root / "workspaces-repos"
            repos.mkdir()
            effects = RecordingEffects()
            effects.extra_mounts = [
                {"Destination": "/srv/repos", "RW": True, "Source": str(repos), "Type": "bind"}
            ]
            _config_path, effects, _prepared, body = _start_apply(
                module,
                root,
                effects=effects,
                repositoryDirectory=str(repos),
                after_prepare=lambda bound: bound.__setattr__("extra_mounts", []),
            )
            self.assertEqual(body["stage"], "failed", body)
            self.assertRegex(body["error"] or "", r"do not match the configured deployment set")
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))

        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            repos = root / "workspaces-repos"
            repos.mkdir()
            other = root / "other-repos"
            other.mkdir()
            effects = RecordingEffects()
            effects.extra_mounts = [
                {"Destination": "/srv/repos", "RW": True, "Source": str(repos), "Type": "bind"}
            ]
            _config_path, effects, _prepared, body = _start_apply(
                module,
                root,
                effects=effects,
                repositoryDirectory=str(repos),
                after_prepare=lambda bound: bound.__setattr__(
                    "extra_mounts",
                    [{"Destination": "/srv/repos", "RW": True, "Source": str(other), "Type": "bind"}],
                ),
            )
            self.assertEqual(body["stage"], "failed", body)
            self.assertRegex(body["error"] or "", r"does not match helper config")
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))

        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            repos = root / "workspaces-repos"
            repos.mkdir()
            effects = RecordingEffects()
            _config_path, effects, _prepared, body = _start_apply(
                module,
                root,
                effects=effects,
                after_prepare=lambda bound: bound.__setattr__(
                    "extra_mounts",
                    [{"Destination": "/srv/repos", "RW": True, "Source": str(repos), "Type": "bind"}],
                ),
            )
            self.assertEqual(body["stage"], "failed", body)
            self.assertRegex(body["error"] or "", r"do not match the configured deployment set")
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))

        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            repos = root / "workspaces-repos"
            repos.mkdir()
            effects = RecordingEffects()
            effects.extra_mounts = [
                {"Destination": "/srv/repos", "RW": True, "Source": str(repos), "Type": "bind"}
            ]
            _config_path, effects, _prepared, body = _start_apply(
                module,
                root,
                effects=effects,
                repositoryDirectory=str(repos),
                after_prepare=lambda bound: bound.__setattr__(
                    "extra_mounts",
                    [
                        {"Destination": "/srv/repos", "RW": True, "Source": str(repos), "Type": "bind"},
                        {"Destination": "/opt/extra", "RW": True, "Source": str(repos), "Type": "bind"},
                    ],
                ),
            )
            self.assertEqual(body["stage"], "failed", body)
            self.assertRegex(body["error"] or "", r"do not match the configured deployment set")
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))

        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            repos = root / "workspaces-repos"
            repos.mkdir()
            effects = RecordingEffects()
            effects.extra_mounts = [
                {"Destination": "/srv/repos", "RW": True, "Source": str(repos), "Type": "bind"}
            ]
            _config_path, effects, _prepared, body = _start_apply(
                module,
                root,
                effects=effects,
                repositoryDirectory=str(repos),
                after_prepare=lambda bound: bound.__setattr__(
                    "extra_mounts",
                    [{"Destination": "/srv/repos", "RW": True, "Source": str(repos), "Type": "volume"}],
                ),
            )
            self.assertEqual(body["stage"], "failed", body)
            self.assertRegex(body["error"] or "", r"must be a bind")
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))

        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            repos = root / "workspaces-repos"
            repos.mkdir()
            effects = RecordingEffects()
            effects.extra_mounts = [
                {"Destination": "/srv/repos", "RW": True, "Source": str(repos), "Type": "bind"}
            ]
            _config_path, effects, _prepared, body = _start_apply(
                module,
                root,
                effects=effects,
                repositoryDirectory=str(repos),
                after_prepare=lambda bound: bound.__setattr__(
                    "extra_mounts",
                    [{"Destination": "/srv/repos", "RW": False, "Source": str(repos), "Type": "bind"}],
                ),
            )
            self.assertEqual(body["stage"], "failed", body)
            self.assertRegex(body["error"] or "", r"does not match helper config")
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))

    def test_repository_directory_config_rejects_delimiters_symlink_and_non_directory(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            _code, body = invoke(
                module,
                {
                    "expectedCurrentImageId": DIGEST,
                    "op": "prepare",
                    "source": RELEASE_SOURCE,
                },
                write_config(root, repositoryDirectory="/tmp/openkit-repos,dst=/evil"),
            )
            self.assertEqual(body["error"]["code"], "app_update_unconfigured")
            self.assertRegex(body["error"]["message"], r"delimiter")

        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            link = root / "linked-repos"
            link.mkdir()
            effects = RecordingEffects()
            effects.extra_mounts = [
                {"Destination": "/srv/repos", "RW": True, "Source": str(link), "Type": "bind"}
            ]

            def become_symlink(_bound: RecordingEffects) -> None:
                moved = root / "real-repos"
                link.rename(moved)
                link.symlink_to(moved)

            _config_path, effects, _prepared, body = _start_apply(
                module,
                root,
                effects=effects,
                repositoryDirectory=str(link),
                after_prepare=become_symlink,
            )
            self.assertEqual(body["stage"], "failed", body)
            self.assertRegex(body["error"] or "", r"non-linked directory")
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))

        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            file_path = root / "not-a-directory"
            file_path.mkdir()
            effects = RecordingEffects()
            effects.extra_mounts = [
                {"Destination": "/srv/repos", "RW": True, "Source": str(file_path), "Type": "bind"}
            ]

            def become_file(_bound: RecordingEffects) -> None:
                file_path.rmdir()
                file_path.write_text("nope\n", encoding="utf-8")

            _config_path, effects, _prepared, body = _start_apply(
                module,
                root,
                effects=effects,
                repositoryDirectory=str(file_path),
                after_prepare=become_file,
            )
            self.assertEqual(body["stage"], "failed", body)
            self.assertRegex(body["error"] or "", r"non-linked directory")
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))


    def test_verify_failure_restores_previous_app_and_exact_web_assets(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            config_path, effects, _code, prepared = _prepare(module, root)
            invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": prepared["requestId"],
                },
                config_path,
                effects=effects,
            )
            effects.accepting_product_work_after = False
            body = invoke(
                module,
                {},
                config_path,
                effects=effects,
                extra_argv=["--apply", prepared["requestId"]],
                stdin_bytes=b"",
            )[1]
            self.assertEqual(body["stage"], "failed")
            self.assertEqual(body["previousAppRestored"], True)
            self.assertTrue(
                any(call[:2] == ["docker", "start"] and call[-1] == CONTAINER for call in effects.calls)
            )
            self.assertEqual(str((root / "web" / "current").readlink()), PREV_COMMIT)

    def test_assessment_mismatch_refuses_before_stop(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            config_path, effects, _code, prepared = _prepare(module, root)
            invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": prepared["requestId"],
                },
                config_path,
                effects=effects,
            )
            effects.applied_migrations = ["core_0000_setup", "core_0001_extra"]
            body = invoke(
                module,
                {},
                config_path,
                effects=effects,
                extra_argv=["--apply", prepared["requestId"]],
                stdin_bytes=b"",
            )[1]
            self.assertEqual(body["stage"], "failed")
            self.assertNotEqual(body.get("previousAppRestored"), True)
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))
            self.assertEqual(str((root / "web" / "current").readlink()), PREV_COMMIT)

    def test_privileged_or_device_hostconfig_refuses_before_stop(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            config_path, effects, _code, prepared = _prepare(module, root, effects=effects)
            effects.privileged = True
            invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": prepared["requestId"],
                },
                config_path,
                effects=effects,
            )
            body = invoke(
                module,
                {},
                config_path,
                effects=effects,
                extra_argv=["--apply", prepared["requestId"]],
                stdin_bytes=b"",
            )[1]
            self.assertEqual(body["stage"], "failed")
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))

    def test_standard_runc_is_admitted_and_custom_runtime_refuses_before_stop(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.runtime = "runc"
            _config_path, effects, _prepared, body = _start_apply(module, root, effects=effects)
            self.assertEqual(body["stage"], "succeeded", body)
            run = [call for call in effects.calls if call[:2] == ["docker", "run"] and "--detach" in call][0]
            self.assertIn("--runtime", run)
            self.assertEqual(run[run.index("--runtime") + 1], "runc")

        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            config_path, effects, _code, prepared = _prepare(module, root, effects=effects)
            effects.runtime = "sysbox-runc"
            invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": prepared["requestId"],
                },
                config_path,
                effects=effects,
            )
            body = invoke(
                module,
                {},
                config_path,
                effects=effects,
                extra_argv=["--apply", prepared["requestId"]],
                stdin_bytes=b"",
            )[1]
            self.assertEqual(body["stage"], "failed", body)
            self.assertRegex(body["error"] or "", r"runtime is unsupported")
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))

        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            config_path, effects, _code, prepared = _prepare(module, root, effects=effects)
            effects.runtime = ""
            invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": prepared["requestId"],
                },
                config_path,
                effects=effects,
            )
            body = invoke(
                module,
                {},
                config_path,
                effects=effects,
                extra_argv=["--apply", prepared["requestId"]],
                stdin_bytes=b"",
            )[1]
            self.assertEqual(body["stage"], "failed", body)
            self.assertRegex(body["error"] or "", r"runtime is unsupported")
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))

    def test_empty_web_extract_refuses_before_stop(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.extract_empty = True
            config_path, effects, _code, prepared = _prepare(module, root, effects=effects)
            invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": prepared["requestId"],
                },
                config_path,
                effects=effects,
            )
            body = invoke(
                module,
                {},
                config_path,
                effects=effects,
                extra_argv=["--apply", prepared["requestId"]],
                stdin_bytes=b"",
            )[1]
            self.assertEqual(body["stage"], "failed")
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))
            self.assertEqual(str((root / "web" / "current").readlink()), PREV_COMMIT)

    def test_os_lock_reports_busy_instead_of_stacking_jobs(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            config_path, effects, _code, first = _prepare(module, root)
            second = invoke(
                module,
                {
                    "expectedCurrentImageId": DIGEST,
                    "op": "prepare",
                    "source": RELEASE_SOURCE,
                },
                config_path,
                effects=effects,
            )[1]
            invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": first["requestId"],
                },
                config_path,
                effects=effects,
            )
            lock = open(root / "update.lock", "a+b")
            self.addCleanup(lock.close)
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
            body = invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": second["requestId"],
                },
                config_path,
                effects=effects,
            )[1]
            self.assertEqual(body["error"]["code"], "app_update_busy")

    def test_published_digest_and_current_image_mismatches_leave_the_app_running(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            config_path, effects, _code, prepared = _prepare(module, root, effects=effects)
            invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": prepared["requestId"],
                },
                config_path,
                effects=effects,
            )
            receipt = root / "receipts" / (prepared["requestId"] + ".json")
            original = receipt.read_bytes()
            effects.calls.clear()
            effects.repo_digests = ["ghcr.io/example/openkit-app@" + OTHER_DIGEST]
            body = invoke(
                module,
                {},
                config_path,
                effects=effects,
                extra_argv=["--apply", prepared["requestId"]],
                stdin_bytes=b"",
            )[1]
            assert_digest_refusal(self, body)
            self.assertEqual(receipt.read_bytes(), original)
            self.assertFalse(any(call[:2] in (["docker", "pull"], ["docker", "stop"]) for call in effects.calls))
            self.assertEqual(effects.running, {CONTAINER})

        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.inspect_image = OTHER_DIGEST
            effects.image_id = OTHER_DIGEST
            config_path, effects, _code, prepared = _prepare(module, root, effects=effects)
            invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": prepared["requestId"],
                },
                config_path,
                effects=effects,
            )
            receipt = root / "receipts" / (prepared["requestId"] + ".json")
            original = receipt.read_bytes()
            effects.calls.clear()
            effects.repo_digests = ["ghcr.io/example/openkit-app@" + OTHER_DIGEST]
            body = invoke(
                module,
                {},
                config_path,
                effects=effects,
                extra_argv=["--apply", prepared["requestId"]],
                stdin_bytes=b"",
            )[1]
            assert_digest_refusal(self, body)
            self.assertEqual(receipt.read_bytes(), original)
            self.assertFalse(any(call[:2] in (["docker", "pull"], ["docker", "stop"]) for call in effects.calls))
            self.assertEqual(effects.running, {CONTAINER})

    def test_redacts_secret_shaped_command_errors_in_receipts(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            config_path, effects, _code, prepared = _prepare(module, root)
            invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": prepared["requestId"],
                },
                config_path,
                effects=effects,
            )
            effects.pull_error = "registry denied okt_FAKE_registry"
            body = invoke(
                module,
                {},
                config_path,
                effects=effects,
                extra_argv=["--apply", prepared["requestId"]],
                stdin_bytes=b"",
            )[1]
            self.assertEqual(body["stage"], "failed")
            self.assertNotIn("okt_", body["error"] or "")
            self.assertIn("[redacted]", body["error"] or "")
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))


def _start_apply(module, root: Path, source=None, effects=None, after_prepare=None, **config):
    config_path, effects, _code, prepared = _prepare(module, root, source=source, effects=effects, **config)
    if after_prepare is not None:
        after_prepare(effects)
    invoke(
        module,
        {
            "maintenanceConsent": True,
            "op": "start",
            "requestId": prepared["requestId"],
        },
        config_path,
        effects=effects,
    )
    effects.status_probe = {"requestId": prepared["requestId"]}
    body = invoke(
        module,
        {},
        config_path,
        effects=effects,
        extra_argv=["--apply", prepared["requestId"]],
        stdin_bytes=b"",
    )[1]
    return config_path, effects, prepared, body


class ContractCorrectionTests(unittest.TestCase):
    def test_succeeded_source_commit_is_verified_acquisition_not_diagnostics(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            _config_path, effects, _prepared, body = _start_apply(module, root)
            self.assertEqual(body["stage"], "succeeded", body)
            self.assertTrue(effects.diagnostics_payloads)
            for payload in effects.diagnostics_payloads:
                self.assertNotIn("sourceCommit", payload)
                self.assertNotIn("sourceCommit", payload.get("boot") or {})
            self.assertTrue(any("ls-remote" in call for call in effects.calls))
            self.assertTrue(any(call[:3] == ["docker", "buildx", "imagetools"] for call in effects.calls))
            self.assertEqual(body["candidateBoot"]["sourceCommit"], effects.ls_remote_commit)
            self.assertEqual(body["candidateBoot"]["imageId"], DIGEST)
            receipt = json.loads(
                (root / "receipts" / (body["requestId"] + ".json")).read_text(encoding="utf-8")
            )
            self.assertEqual(receipt["sourceImageMap"]["sourceCommit"], effects.ls_remote_commit)
            self.assertEqual(receipt["sourceImageMap"]["imageId"], DIGEST)

    def test_release_sha_tag_mismatch_is_not_tag_self_equality(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.release_sha_digest = OTHER_DIGEST
            _config_path, effects, _prepared, body = _start_apply(module, root, effects=effects)
            self.assertEqual(body["stage"], "failed")
            self.assertRegex(body["error"] or "", r"attribution|source-revision|sha-")
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))


    def test_running_previous_dataroot_user_refuses_before_stop(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            config_path, effects, _code, prepared = _prepare(module, root, effects=effects)
            effects.containers.add(PREVIOUS)
            effects.running.add(PREVIOUS)
            invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": prepared["requestId"],
                },
                config_path,
                effects=effects,
            )
            body = invoke(
                module,
                {},
                config_path,
                effects=effects,
                extra_argv=["--apply", prepared["requestId"]],
                stdin_bytes=b"",
            )[1]
            self.assertEqual(body["stage"], "failed")
            self.assertRegex(body["error"] or "", r"Data Root|writable")
            self.assertFalse(
                any(call[:2] == ["docker", "stop"] and call[-1] == CONTAINER for call in effects.calls)
            )

    def test_aside_name_collision_refuses_before_rename(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            config_path, effects, _code, prepared = _prepare(module, root, effects=effects)
            aside = "%s-pre-%s" % (PREVIOUS, prepared["requestId"].split("-")[0])
            effects.containers.update({PREVIOUS, aside})
            invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": prepared["requestId"],
                },
                config_path,
                effects=effects,
            )
            body = invoke(
                module,
                {},
                config_path,
                effects=effects,
                extra_argv=["--apply", prepared["requestId"]],
                stdin_bytes=b"",
            )[1]
            self.assertEqual(body["stage"], "failed")
            self.assertRegex(body["error"] or "", r"aside|already exists|collision")
            self.assertFalse(any(call[:2] == ["docker", "rename"] for call in effects.calls))
            self.assertFalse(
                any(call[:2] == ["docker", "stop"] and call[-1] == CONTAINER for call in effects.calls)
            )

    def test_failed_candidate_stop_requires_recovery_without_second_writer(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.fail_restore_stop = True
            effects.accepting_product_work_after = False
            _config_path, effects, _prepared, body = _start_apply(module, root, effects=effects)
            self.assertEqual(body["stage"], "recovery_required")
            self.assertNotEqual(body.get("previousAppRestored"), True)
            self.assertFalse(any(call[:2] == ["docker", "start"] for call in effects.calls))

    def test_retained_auth_uses_token_metadata_not_workspaces(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.tokens_after = credential_inventory(
                token_record(tokenId=TOKEN_B, ownerUserId=USER_OTHER),
                token_record(tokenId=TOKEN_A),
            )
            _config_path, effects, _prepared, body = _start_apply(module, root, effects=effects)
            self.assertEqual(body["stage"], "failed")
            self.assertRegex(body["error"] or "", r"retained")
            self.assertIn("retainedAuthRead", (body.get("predicates") or {}))
            self.assertIs(body["predicates"]["retainedAuthRead"], False)
            self.assertTrue(any(url.endswith("/api/app/operations/credential.list") for url in effects.http_calls))
            self.assertFalse(any(url.endswith("/api/app/operations/workspace.list") for url in effects.http_calls))

        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.tokens_after = credential_inventory(
                token_record(
                    lastUsedAt="2026-09-10T01:00:00.000Z",
                    lastUsedEntry="app-api",
                    lastUsedSource="127.0.0.1",
                    tokenId=TOKEN_B,
                ),
                token_record(
                    lastUsedAt="2026-09-10T01:02:00.000Z",
                    lastUsedEntry="app-api",
                    lastUsedSource="127.0.0.1",
                    tokenId=TOKEN_A,
                ),
            )
            _config_path, effects, _prepared, body = _start_apply(module, root, effects=effects)
            self.assertEqual(body["stage"], "succeeded", body)
            self.assertTrue(body["predicates"]["retainedAuthRead"])
            self.assertTrue(any(url.endswith("/api/app/operations/credential.list") for url in effects.http_calls))
            self.assertFalse(any(url.endswith("/api/app/operations/workspace.list") for url in effects.http_calls))

        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.tokens = credential_inventory()
            config_path, effects, _code, prepared = _prepare(module, root, effects=effects)
            invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": prepared["requestId"],
                },
                config_path,
                effects=effects,
            )
            body = invoke(
                module,
                {},
                config_path,
                effects=effects,
                extra_argv=["--apply", prepared["requestId"]],
                stdin_bytes=b"",
            )[1]
            self.assertEqual(body["stage"], "failed", body)
            self.assertRegex(body["error"] or "", r"empty")
            self.assertTrue(any(url.endswith("/api/app/operations/credential.list") for url in effects.http_calls))
            self.assertFalse(any(url.endswith("/api/app/operations/workspace.list") for url in effects.http_calls))
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))

        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            malformed = token_record(tokenId=TOKEN_A)
            del malformed["ownerUserId"]
            effects.tokens_contract_invalid = True
            effects.tokens = credential_inventory(malformed, token_record(tokenId=TOKEN_B))
            config_path, effects, _code, prepared = _prepare(module, root, effects=effects)
            invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": prepared["requestId"],
                },
                config_path,
                effects=effects,
            )
            body = invoke(
                module,
                {},
                config_path,
                effects=effects,
                extra_argv=["--apply", prepared["requestId"]],
                stdin_bytes=b"",
            )[1]
            self.assertEqual(body["stage"], "failed", body)
            self.assertRegex(body["error"] or "", r"public Token")
            self.assertTrue(any(url.endswith("/api/app/operations/credential.list") for url in effects.http_calls))
            self.assertFalse(any(url.endswith("/api/app/operations/workspace.list") for url in effects.http_calls))
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))

        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.tokens = credential_inventory(token_record(tokenId=TOKEN_A), administrator=False)
            config_path, effects, _code, prepared = _prepare(module, root, effects=effects)
            invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": prepared["requestId"],
                },
                config_path,
                effects=effects,
            )
            body = invoke(
                module,
                {},
                config_path,
                effects=effects,
                extra_argv=["--apply", prepared["requestId"]],
                stdin_bytes=b"",
            )[1]
            self.assertEqual(body["stage"], "failed", body)
            self.assertRegex(body["error"] or "", r"administrator credential inventory")
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))

    def test_retained_auth_request_matches_credential_operation_contract(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            effects = RecordingEffects()
            _config_path, effects, _prepared, body = _start_apply(module, Path(tmp), effects=effects)
            self.assertEqual(body["stage"], "succeeded", body)
        requested = [url for url in effects.http_calls if url.endswith(module.CREDENTIAL_LIST_PATH)]
        self.assertTrue(requested)
        assert_operation_contract(requested[0], {}, RETAINED_TOKENS)
        # Negative control: the bridge refuses ids the real schema would refuse.
        stale = credential_inventory(token_record(tokenId="tok_admin", ownerUserId="user_admin"))
        with self.assertRaisesRegex(AssertionError, "operation contract mismatch"):
            assert_operation_contract(requested[0], {}, stale)

    def test_retained_auth_comparison_survives_added_delegation_fields(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.tokens_after = credential_inventory_current(
                token_record(tokenId=TOKEN_B), token_record(tokenId=TOKEN_A)
            )
            _config_path, effects, _prepared, body = _start_apply(module, root, effects=effects)
            self.assertEqual(body["stage"], "succeeded", body)
            self.assertTrue(body["predicates"]["retainedAuthRead"])

    def test_retained_auth_comparison_survives_unknown_kinds_and_last_use_evolution(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.tokens_contract_invalid = True
            renamed = token_record(tokenId=TOKEN_B)
            for key in ("lastUsedAt", "lastUsedEntry", "lastUsedSource"):
                del renamed[key]
            renamed["lastUsedEndpoint"] = "channel-general"
            bare = token_record(tokenId=TOKEN_A)
            for key in ("lastUsedAt", "lastUsedEntry", "lastUsedSource"):
                del bare[key]
            future = credential_inventory_current(renamed, bare)
            future["items"].append(
                {
                    "kind": "channel-program-key",
                    "id": "cpk_future",
                    "issuedAt": "2026-09-10T00:00:00.000Z",
                    "expiresAt": "2099-09-10T00:00:00.000Z",
                }
            )
            future["extensionKeysUnavailable"] = False
            effects.tokens_after = future
            _config_path, effects, _prepared, body = _start_apply(module, root, effects=effects)
            self.assertEqual(body["stage"], "succeeded", body)
            self.assertTrue(body["predicates"]["retainedAuthRead"])

    def test_annotated_tag_peels_to_commit_and_refuses_mismatch(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            origin = root / "origin.git"
            peeled, tag_object = _init_annotated_release_repo(origin, "v0.1.0")
            self.assertNotEqual(peeled, tag_object)
            suppressed = subprocess.run(
                ["git", "ls-remote", "--refs", str(origin), "refs/tags/v0.1.0^{}"],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(suppressed.stdout.strip(), "")
            source = {
                "appDigest": DIGEST,
                "sourceCommit": peeled,
                "tag": "v0.1.0",
            }
            effects = RecordingEffects()
            effects.real_ls_remote = True
            _config_path, effects, _prepared, matched = _start_apply(
                module,
                root,
                source=source,
                effects=effects,
                sourceRepository=str(origin),
            )
            self.assertEqual(matched["stage"], "succeeded", matched)
            self.assertEqual(matched["candidateBoot"]["sourceCommit"], peeled)
            self.assertTrue(
                any(call[:2] == ["git", "ls-remote"] and "--refs" not in call for call in effects.calls)
            )
            self.assertFalse(any("--refs" in call for call in effects.calls if "ls-remote" in call))

            mismatch_source = dict(source)
            mismatch_source["sourceCommit"] = OTHER_COMMIT
            effects_mismatch = RecordingEffects()
            effects_mismatch.real_ls_remote = True
            _config_path, effects_mismatch, _prepared, mismatched = _start_apply(
                module,
                root,
                source=mismatch_source,
                effects=effects_mismatch,
                sourceRepository=str(origin),
            )
            self.assertEqual(mismatched["stage"], "failed")
            self.assertRegex(mismatched["error"] or "", r"commit|source")
            self.assertEqual(mismatched.get("candidateBoot", {}).get("sourceCommit") if mismatched.get("candidateBoot") else None, None)
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects_mismatch.calls))
            self.assertFalse(any(call[:2] == ["docker", "pull"] for call in effects_mismatch.calls))


class OwnerAmendmentTests(unittest.TestCase):
    def test_missing_previous_boot_refuses_before_stop(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.boot_payload_before = {}
            _config_path, effects, _prepared, body = _start_apply(module, root, effects=effects)
            self.assertEqual(body["stage"], "failed", body)
            self.assertRegex(body["error"] or "", r"Previous App boot")
            self.assertFalse(body.get("previousBoot"))
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))

    def test_malformed_previous_boot_refuses_before_stop(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.boot_payload_before = {
                "acceptingProductWork": True,
                "bootId": PREVIOUS_BOOT_ID,
                "overall": "ready",
                "subsystems": {
                    "storage": {
                        "reasons": [{"code": "storage.index-rebuilt", "message": "Rebuilt."}],
                        "state": "ready",
                    }
                },
            }
            _config_path, effects, _prepared, body = _start_apply(module, root, effects=effects)
            self.assertEqual(body["stage"], "failed", body)
            self.assertRegex(body["error"] or "", r"Previous App boot")
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))

    def test_nonempty_blocks_fail_closed_and_retain_reason_code(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.nanohost_generation_after = 8
            effects.boot_payload_after = typed_boot(
                CANDIDATE_BOOT_ID,
                vault={
                    "reasons": [
                        boot_reason("vault.locked", "Vault is locked.", ["vault.read"]),
                    ],
                    "state": "degraded",
                },
            )
            _config_path, effects, _prepared, body = _start_apply(module, root, effects=effects)
            self.assertEqual(body["stage"], "failed", body)
            self.assertIs(body["predicates"]["noBlockingReadiness"], False)
            self.assertIn("vault.locked", body["candidateBoot"]["blockingReasons"])
            self.assertNotIn("blocks", body["candidateBoot"])
            self.assertTrue(any(call[:2] == ["docker", "stop"] for call in effects.calls))

    def test_gateway_readiness_compares_each_block_with_the_previous_boot(self) -> None:
        module = load_helper()
        for before, after, candidate_state, expected in (
            (["llm.inference"], ["llm.inference"], "degraded", "succeeded"),
            (["llm.inference"], ["llm.inference", "llm.other"], "degraded", "failed"),
            ([], ["llm.inference"], "degraded", "failed"),
            (["llm.inference"], ["llm.inference"], "failed", "failed"),
        ):
            with self.subTest(before=before, after=after, state=candidate_state), tempfile.TemporaryDirectory() as tmp:
                effects = RecordingEffects()
                effects.boot_payload_before = typed_boot(
                    PREVIOUS_BOOT_ID,
                    llmGateway={
                        "state": "degraded",
                        "reasons": [boot_reason("llm.gateway_unavailable", "Previous observation.", before)],
                    },
                )
                effects.boot_payload_after = typed_boot(
                    CANDIDATE_BOOT_ID,
                    llmGateway={
                        "state": candidate_state,
                        "reasons": [boot_reason("llm.gateway_unavailable", "Candidate observation.", after)],
                    },
                )
                _config_path, effects, _prepared, body = _start_apply(module, Path(tmp), effects=effects)
                self.assertEqual(body["stage"], expected, body)
                self.assertEqual(body["predicates"]["noBlockingReadiness"], expected == "succeeded")
                self.assertEqual(body["previousAppRestored"], expected == "failed")
                self.assertIn("llm.gateway_unavailable", body["candidateBoot"]["blockingReasons"])

    def test_malformed_candidate_reasons_fail_closed(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.nanohost_generation_after = 8
            effects.boot_payload_after = typed_boot(CANDIDATE_BOOT_ID)
            effects.boot_payload_after["subsystems"]["scheduler"] = {
                "reasons": ["scheduler.checkpoint_recovery_required"],
                "state": "degraded",
            }
            effects.boot_payload_after["overall"] = "degraded"
            _config_path, effects, _prepared, body = _start_apply(module, root, effects=effects)
            self.assertEqual(body["stage"], "failed", body)
            self.assertRegex(body["error"] or "", r"boot observation is missing|noBlockingReadiness|malformed")
            self.assertTrue(any(call[:2] == ["docker", "stop"] for call in effects.calls))

    def test_nonblocking_warning_is_retained_without_admitted_codes(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.nanohost_generation_after = 8
            effects.boot_payload_after = typed_boot(
                CANDIDATE_BOOT_ID,
                scheduler={
                    "reasons": [
                        boot_reason(
                            "scheduler.checkpoint_recovery_required",
                            "Scheduler checkpoint recovery is required.",
                        )
                    ],
                    "state": "degraded",
                },
                storage={
                    "reasons": [boot_reason("storage.index-rebuilt", "Storage index was rebuilt.")],
                    "state": "degraded",
                },
            )
            _config_path, effects, _prepared, body = _start_apply(module, root, effects=effects)
            self.assertEqual(body["stage"], "succeeded", body)
            self.assertTrue(body["predicates"]["noBlockingReadiness"])
            self.assertTrue(body["predicates"]["acceptingProductWork"])
            self.assertEqual(
                body["candidateBoot"]["blockingReasons"],
                ["storage.index-rebuilt", "scheduler.checkpoint_recovery_required"],
            )
            self.assertNotIn("overall", body["candidateBoot"])
            self.assertNotIn("blocks", body["candidateBoot"])

    def test_critical_failed_cannot_pass(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.nanohost_generation_after = 8
            effects.boot_payload_after = typed_boot(
                CANDIDATE_BOOT_ID,
                accepting=True,
                overall="ready",
                storage={
                    "reasons": [
                        boot_reason(
                            "storage.migration_failed",
                            "Storage migration failed.",
                            ["product_work"],
                        )
                    ],
                    "state": "failed",
                },
            )
            _config_path, effects, _prepared, body = _start_apply(module, root, effects=effects)
            self.assertEqual(body["stage"], "failed", body)
            self.assertTrue(any(call[:2] == ["docker", "stop"] for call in effects.calls))
            predicates = body.get("predicates") or {}
            self.assertFalse(
                predicates.get("noBlockingReadiness") is True and predicates.get("acceptingProductWork") is True
            )

    def test_nanohost_equal_generation_fails(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.nanohost_generation_after = 7
            _config_path, effects, _prepared, body = _start_apply(module, root, effects=effects)
            self.assertEqual(body["stage"], "failed", body)
            self.assertIs(body["predicates"]["nanohostReady"], False)

    def test_nanohost_lower_generation_fails(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.nanohost_generation_after = 6
            _config_path, effects, _prepared, body = _start_apply(module, root, effects=effects)
            self.assertEqual(body["stage"], "failed", body)
            self.assertIs(body["predicates"]["nanohostReady"], False)

    def test_nanohost_different_identity_fails(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.nanohost_generation_after = 8
            effects.nanohost_identity_after = "other-nanohost"
            _config_path, effects, _prepared, body = _start_apply(module, root, effects=effects)
            self.assertEqual(body["stage"], "failed", body)
            self.assertIs(body["predicates"]["nanohostReady"], False)

    def test_nanohost_successor_generation_passes(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.nanohost_generation_after = 8
            _config_path, effects, _prepared, body = _start_apply(module, root, effects=effects)
            self.assertEqual(body["stage"], "succeeded", body)
            self.assertTrue(body["predicates"]["nanohostReady"])
            self.assertFalse(
                any(call[:1] == ["systemctl"] and "nanohost" in " ".join(call).lower() for call in effects.calls)
            )


class ReviewFindingTests(unittest.TestCase):
    def test_httperror_parses_bounded_json_body(self) -> None:
        module = load_helper()
        payload = api_error("nanohost_runtime_target_not_found")
        url, closer = _serve_json(404, payload)
        try:
            status, body = module.CommandEffects().http_json(url, timeout=2)
        finally:
            closer()
        self.assertIsInstance(body, dict)
        self.assertEqual(status, 404)
        self.assertEqual(body.get("code"), "nanohost_runtime_target_not_found")

    def test_typed_nanohost_absence_is_null_ready(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.nanohost_identity = None
            _config_path, effects, _prepared, body = _start_apply(module, root, effects=effects)
            self.assertEqual(body["stage"], "succeeded", body)
            self.assertIsNone(body["predicates"]["nanohostReady"])
            self.assertTrue(any(call[:2] == ["docker", "stop"] for call in effects.calls))

    def test_unready_configured_nanohost_fails_before_acquire(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.nanohost_ready = False
            _config_path, effects, _prepared, body = _start_apply(module, root, effects=effects)
            self.assertEqual(body["stage"], "failed", body)
            self.assertRegex(body["error"] or "", r"NanoHost")
            receipt = json.loads(
                (root / "receipts" / (body["requestId"] + ".json")).read_text(encoding="utf-8")
            )
            self.assertIs(receipt["previousNanoHost"]["ready"], False)
            self.assertFalse(body.get("previousAppRestored"))
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))
            self.assertFalse(any(call[:2] == ["docker", "pull"] for call in effects.calls))
            self.assertFalse(any("build-image.sh" in " ".join(call) for call in effects.calls))
            self.assertFalse(any(call[:1] == ["git"] and "fetch" in call for call in effects.calls))

    def test_non_server_mode_404_fails_before_stop(self) -> None:
        self._assert_nanohost_fails_before_stop(
            404, api_error("nanohost_transport_admin_server_mode_required")
        )

    def test_forbidden_nanohost_fails_before_stop(self) -> None:
        self._assert_nanohost_fails_before_stop(403, api_error("nanohost_transport_admin_forbidden"))

    def test_unavailable_nanohost_fails_before_stop(self) -> None:
        self._assert_nanohost_fails_before_stop(503, api_error("nanohost_transport_storage_unavailable"))

    def test_transport_failure_fails_before_stop(self) -> None:
        self._assert_nanohost_fails_before_stop(0, None)

    def test_malformed_200_nanohost_fails_before_stop(self) -> None:
        self._assert_nanohost_fails_before_stop(200, None)

    def test_integer_ready_fails_before_stop(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.nanohost_http = (
                200,
                {
                    "connectionGeneration": 7,
                    "deploymentId": "staging-a2",
                    "freshEmpty": True,
                    "identityId": "staging-nanohost-a2",
                    "observedAt": "2026-09-10T00:00:00.000Z",
                    "predecessorFenced": True,
                    "ready": 1,
                },
            )
            _config_path, effects, _prepared, body = _start_apply(module, root, effects=effects)
            self.assertEqual(body["stage"], "failed", body)
            self.assertRegex(body["error"] or "", r"NanoHost")
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))

    def test_silent_degraded_previous_boot_fails_before_stop(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.boot_payload_before = typed_boot(
                PREVIOUS_BOOT_ID,
                vault={"reasons": [], "state": "degraded"},
            )
            _config_path, effects, _prepared, body = _start_apply(module, root, effects=effects)
            self.assertEqual(body["stage"], "failed", body)
            self.assertRegex(body["error"] or "", r"Previous App boot")
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))

    def _assert_nanohost_fails_before_stop(self, status: int, body: Any) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.nanohost_http = (status, body)
            _config_path, effects, _prepared, result = _start_apply(module, root, effects=effects)
            self.assertEqual(result["stage"], "failed", result)
            self.assertRegex(result["error"] or "", r"NanoHost")
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))


def _serve_json(status: int, payload: Optional[dict]) -> Tuple[str, Callable[[], None]]:
    raw = b"" if payload is None else json.dumps(payload).encode("utf-8")

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            if raw:
                self.wfile.write(raw)

        def log_message(self, format: str, *args: Any) -> None:
            return

    server = HTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.handle_request, daemon=True)
    thread.start()
    host, port = server.server_address

    def closer() -> None:
        thread.join(timeout=2)
        server.server_close()

    return "http://%s:%s/" % (host, port), closer


def _init_annotated_release_repo(repo: Path, tag: str) -> Tuple[str, str]:
    repo.mkdir(parents=True)
    env = {
        "GIT_AUTHOR_DATE": "2026-09-10T00:00:00",
        "GIT_AUTHOR_EMAIL": "dev@openkit.invalid",
        "GIT_AUTHOR_NAME": "OpenKit",
        "GIT_COMMITTER_DATE": "2026-09-10T00:00:00",
        "GIT_COMMITTER_EMAIL": "dev@openkit.invalid",
        "GIT_COMMITTER_NAME": "OpenKit",
        "HOME": str(repo),
        "PATH": os.environ.get("PATH", ""),
    }
    subprocess.run(["git", "init", "--initial-branch=main"], cwd=repo, check=True, capture_output=True, env=env)
    subprocess.run(["git", "config", "user.email", "dev@openkit.invalid"], cwd=repo, check=True, capture_output=True, env=env)
    subprocess.run(["git", "config", "user.name", "OpenKit"], cwd=repo, check=True, capture_output=True, env=env)
    (repo / "README").write_text("annotated-release\n", encoding="utf-8")
    subprocess.run(["git", "add", "README"], cwd=repo, check=True, capture_output=True, env=env)
    subprocess.run(["git", "commit", "-m", "annotated release"], cwd=repo, check=True, capture_output=True, env=env)
    subprocess.run(["git", "tag", "-a", tag, "-m", "annotated %s" % tag], cwd=repo, check=True, capture_output=True, env=env)
    peeled = subprocess.run(
        ["git", "rev-parse", "HEAD"], cwd=repo, check=True, capture_output=True, text=True, env=env
    ).stdout.strip()
    tag_object = subprocess.run(
        ["git", "rev-parse", tag], cwd=repo, check=True, capture_output=True, text=True, env=env
    ).stdout.strip()
    return peeled, tag_object


class GettingStartedBindingTests(unittest.TestCase):
    class BridgeEffects(RecordingEffects):
        def __init__(self) -> None:
            super().__init__()
            self.public_host = "127.0.0.1"

        def _container_payload(self) -> dict:
            payload = super()._container_payload()
            payload["HostConfig"].update(
                NetworkMode="bridge",
                PortBindings={
                    "8080/tcp": [{"HostIp": self.public_host, "HostPort": "18080"}],
                    "18443/tcp": [{"HostIp": "127.0.0.1", "HostPort": "18443"}],
                },
            )
            payload["NetworkSettings"] = {"Networks": {"bridge": {}}}
            payload["Mounts"] = [
                item for item in payload["Mounts"]
                if item["Destination"] in (
                    "/data/openkit", "/data/openkit.backups", APP_UPDATE_IDENTITY_DEST, APP_UPDATE_KNOWN_HOSTS_DEST
                )
            ] + [
                {"Destination": "/run/openkit-secrets", "RW": False, "Source": str(self.root / "app-secrets"), "Type": "bind"},
                {"Destination": "/run/openkit-enrollment", "RW": True, "Source": self.nanohost_dir, "Type": "bind"},
            ]
            payload["Config"]["Env"] = [
                "OPENKIT_CORE_MODE=server",
                "OPENKIT_BIND_HOST=127.0.0.1",
                "OPENKIT_TLS_CERT_FILE=/run/openkit-secrets/native.crt",
                "OPENKIT_TLS_KEY_FILE=/run/openkit-secrets/native.key",
                *self.container_env_extra,
            ]
            return payload

    def prepare(self, module, root: Path, effects: RecordingEffects):
        secrets = root / "app-secrets"
        secrets.mkdir()
        config_path = write_config(
            root,
            appSecretsDirectory=str(secrets),
            appBaseUrl="http://127.0.0.1:18080",
            webAssetsDir="/srv/web",
            caddyfile="/etc/caddy/Caddyfile",
            vaultKeyFile=str(secrets / "openkit-vault.key"),
        )
        shutil.rmtree(root / "web")
        effects.bind(root)
        code, result = invoke(
            module,
            {"expectedCurrentImageId": DIGEST, "op": "prepare", "source": RELEASE_SOURCE},
            config_path,
            effects=effects,
        )
        return config_path, code, result

    def test_published_bridge_layout_updates_without_moving_secrets_or_web(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = self.BridgeEffects()
            config_path, code, prepared = self.prepare(module, root, effects)
            self.assertEqual(code, 0, prepared)
            self.assertEqual(prepared.get("stage"), "prepared", prepared)
            request_id = prepared["requestId"]
            invoke(module, {"op": "start", "requestId": request_id, "maintenanceConsent": True}, config_path, effects)
            effects.status_probe = {"requestId": request_id}
            _, result = invoke(module, {}, config_path, effects, extra_argv=["--apply", request_id], stdin_bytes=b"")
            self.assertEqual(result["stage"], "succeeded", result)
            self.assertIsNone(result["predicates"]["webAssets"])
            self.assertTrue(result["predicates"]["nanohostReady"])
            replacement_index = next(
                index for index, call in enumerate(effects.calls) if call[:3] == ["docker", "run", "--detach"]
            )
            replacement = effects.calls[replacement_index]
            replacement_env = effects.env_calls[replacement_index]
            self.assertEqual(replacement[replacement.index("--network") + 1], "bridge")
            self.assertCountEqual(
                [replacement[i + 1] for i, flag in enumerate(replacement) if flag == "--publish"],
                ["127.0.0.1:18080:8080", "127.0.0.1:18443:18443"],
            )
            self.assertCountEqual(
                [replacement[i + 1] for i, flag in enumerate(replacement) if flag == "--mount"],
                [
                    "type=bind,src=%s,dst=/data/openkit" % effects.data_root,
                    "type=bind,src=%s.backups,dst=/data/openkit.backups" % effects.data_root,
                    "type=bind,src=%s.telemetry,dst=/data/openkit.telemetry" % effects.data_root,
                    "type=bind,src=%s,dst=/run/openkit-secrets,readonly" % (root / "app-secrets"),
                    "type=bind,src=%s,dst=/run/openkit-enrollment" % effects.nanohost_dir,
                    "type=bind,src=%s,dst=%s,readonly" % (effects.ssh_identity, APP_UPDATE_IDENTITY_DEST),
                    "type=bind,src=%s,dst=%s,readonly" % (effects.ssh_known_hosts, APP_UPDATE_KNOWN_HOSTS_DEST),
                ],
            )
            self.assertNotIn("OPENKIT_TLS_CERT_FILE", replacement)
            self.assertNotIn("OPENKIT_TLS_KEY_FILE", replacement)
            self.assertEqual(replacement_env, dict(os.environ))
            captured = next(item for item in effects.env_file_calls if item["callIndex"] == replacement_index)
            lines = parse_docker_kvfile(captured["data"])
            self.assertIn("OPENKIT_TLS_CERT_FILE=/run/openkit-secrets/native.crt", lines)
            self.assertIn("OPENKIT_TLS_KEY_FILE=/run/openkit-secrets/native.key", lines)
            self.assertFalse(any(call[:2] == ["docker", "cp"] and call[2].endswith(":/srv/web/.") for call in effects.calls))

    def test_bridge_rechecks_publication_before_interruption(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            effects = self.BridgeEffects()
            config_path, code, prepared = self.prepare(module, Path(tmp), effects)
            self.assertEqual(code, 0, prepared)
            self.assertEqual(prepared.get("stage"), "prepared", prepared)
            request_id = prepared["requestId"]
            effects.public_host = "0.0.0.0"
            _, result = invoke(module, {}, config_path, effects, extra_argv=["--apply", request_id], stdin_bytes=b"")
            self.assertEqual(result["stage"], "failed", result)
            self.assertIn("loopback", result["error"])
            self.assertFalse(any(call[:2] in (["docker", "pull"], ["docker", "stop"]) for call in effects.calls))


class GettingStartedConversionTests(unittest.TestCase):
    BACKUP_ID = "drb_00000000-0000-72d0-89a7-67474a8170db"
    ORIGINAL_ID = "1" * 64
    REPLACEMENT_ID = "2" * 64
    RETAINED = CONTAINER + "-before-update-helper"

    class LegacyBridgeEffects(GettingStartedBindingTests.BridgeEffects):
        def __init__(self, root: Path, copy_error: bool, corrupt_copy: bool, stop_timeout: bool, restart_exits: bool) -> None:
            super().__init__()
            self.bind(root)
            self.copy_error = copy_error
            self.corrupt_copy = corrupt_copy
            self.stop_timeout = stop_timeout
            self.restart_exits = restart_exits
            self.create_error: Optional[str] = None
            self.names = {GettingStartedConversionTests.ORIGINAL_ID: CONTAINER}
            self.old_backup = root / "layer-backup"
            self.old_backup.write_bytes(b"existing backup bytes")
            self.backup_copy = root / "data.backups" / GettingStartedConversionTests.BACKUP_ID / "data.txt"

        def run(self, argv, timeout=None):
            case = GettingStartedConversionTests
            if argv[:2] == ["docker", "inspect"]:
                self._record_command(argv)
                name = self.names.get(argv[-1], argv[-1])
                container_id = next((key for key, value in self.names.items() if value == name), None)
                if container_id is None:
                    return 1, "", "missing container"
                payload = self._container_payload()
                payload.update(Id=container_id, Name="/" + name, Image=DIGEST)
                payload["State"] = {"Running": name in self.running, "Health": {"Status": "healthy"}}
                if container_id == case.ORIGINAL_ID:
                    payload["Mounts"] = [mount for mount in payload["Mounts"] if mount["Destination"] in {
                        "/data/openkit", "/run/openkit-secrets", "/run/openkit-enrollment",
                    }]
                    payload["HostConfig"]["NetworkMode"] = "default"
                    payload["HostConfig"]["LogConfig"]["Config"] = {}
                return 0, json.dumps(payload), ""
            if argv[:2] == ["docker", "exec"]:
                self._record_command(argv)
                backup = self.old_backup if case.ORIGINAL_ID in argv else self.backup_copy
                return 0, hashlib.sha256(backup.read_bytes()).hexdigest(), ""
            if argv[:3] == ["docker", "cp", "--archive"]:
                self._record_command(argv)
                self.backup_copy.parent.mkdir()
                if self.copy_error:
                    self.backup_copy.write_bytes(b"partial")
                    return 1, "", "copy failed"
                self.backup_copy.write_bytes(b"damaged" if self.corrupt_copy else self.old_backup.read_bytes())
                return 0, "", ""
            if argv[:2] == ["docker", "create"] and "--pull" not in argv:
                self._record_command(argv)
                if self.create_error is not None:
                    return 1, "", self.create_error
                self.names[case.REPLACEMENT_ID] = CONTAINER
                self.containers.add(CONTAINER)
                return 0, case.REPLACEMENT_ID + "\n", ""
            if argv[:2] in (["docker", "stop"], ["docker", "start"], ["docker", "rm"]) and argv[-1] in self.names:
                rewritten = [*argv[:-1], self.names.get(argv[-1], argv[-1])]
                if argv[:2] == ["docker", "start"] and argv[-1] == case.REPLACEMENT_ID:
                    self.replaced = True
                result = super().run(rewritten, timeout)
                self.calls[-1] = list(argv)
                if argv[-1] == case.ORIGINAL_ID and result[0] == 0:
                    if argv[1] == "stop" and self.stop_timeout:
                        raise subprocess.TimeoutExpired(argv, timeout)
                    if argv[1] == "start" and self.restart_exits:
                        self.running.discard(self.names[case.ORIGINAL_ID])
                if argv[:2] == ["docker", "rm"] and result[0] == 0:
                    del self.names[argv[-1]]
                return result
            if argv[:2] == ["docker", "rename"]:
                container_id = argv[2]
                result = super().run([*argv[:2], self.names[container_id], argv[3]], timeout)
                if result[0] == 0:
                    self.names[container_id] = argv[3]
                return result
            return super().run(argv, timeout)

    def convert(
        self, module, root: Path, *, copy_error: bool = False, corrupt_copy: bool = False,
        stop_timeout: bool = False, restart_exits: bool = False, container_env_extra=(), create_error: Optional[str] = None,
        image_env: Optional[List[str]] = None,
    ):
        effects = self.LegacyBridgeEffects(root, copy_error, corrupt_copy, stop_timeout, restart_exits)
        effects.container_env_extra = list(container_env_extra)
        if image_env is not None:
            effects.image_env = list(image_env)
        effects.create_error = create_error
        config = write_config(
            root,
            appSecretsDirectory=str(root / "app-secrets"),
            appBaseUrl="http://127.0.0.1:18080",
            readyTimeoutSeconds=0,
        )
        stdout = io.StringIO()
        with patch.object(module, "PRODUCTION_CONFIG_PATH", str(config)):
            code = module.main(
                argv=[str(HELPER_PATH), "--convert-getting-started", effects.ssh_identity, effects.ssh_known_hosts],
                stdin=io.BytesIO(b""), stdout=stdout, effects=effects, now=lambda: 1_000_000.0,
            )
        return config, effects, code, json.loads(stdout.getvalue())

    def test_converts_original_install_and_verifies_the_retained_backup(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            config, effects, code, result = self.convert(module, Path(tmp))
            self.assertEqual(code, 0, result)
            self.assertEqual(result, {"converted": True, "retainedContainer": self.RETAINED})
            self.assertEqual(effects.names[self.ORIGINAL_ID], self.RETAINED)
            self.assertEqual(effects.running, {CONTAINER})
            self.assertEqual(effects.backup_copy.read_bytes(), effects.old_backup.read_bytes())
            self.assertFalse(any(call[:2] in (["docker", "pull"], ["docker", "rm"]) for call in effects.calls))
            create_index = next(index for index, call in enumerate(effects.calls) if call[:2] == ["docker", "create"])
            self.assertEqual(effects.env_calls[create_index], dict(os.environ))
            captured = next(item for item in effects.env_file_calls if item["callIndex"] == create_index)
            lines = parse_docker_kvfile(captured["data"])
            self.assertIn("OPENKIT_TLS_CERT_FILE=/run/openkit-secrets/native.crt", lines)
            self.assertIn("OPENKIT_TLS_KEY_FILE=/run/openkit-secrets/native.key", lines)
            self.assertFalse(os.path.lexists(captured["path"]))
            self.assertFalse(os.path.lexists(captured["directory"]))
            self.assertEqual(len([call for call in effects.calls if call[:2] == ["docker", "exec"]]), 2)
            _, prepared = invoke(module, {"expectedCurrentImageId": DIGEST, "op": "prepare", "source": RELEASE_SOURCE}, config, effects)
            self.assertEqual(prepared.get("stage"), "prepared", prepared)

    def test_env_file_preserves_parser_boundary_entries_through_conversion(self) -> None:
        module = load_helper()
        for bom_entry in ("\ufeffKEY=bom-prefixed", "\ufeff=bom-only"):
            with self.subTest(bom_entry=bom_entry), tempfile.TemporaryDirectory() as tmp:
                entries = [
                    bom_entry,
                    "\ufeff#BOM_HASH=kept",
                    "EMPTY=",
                    "EQUALS=a=b=c \"'$PATH #not-a-comment  \t",
                    "MAX=" + ("x" * (DOCKER_ENV_FILE_MAX_RECORD_BYTES - len("MAX="))),
                ]
                image_env = [
                    "OPENKIT_CORE_MODE=server",
                    "OPENKIT_BIND_HOST=127.0.0.1",
                    "OPENKIT_TLS_CERT_FILE=/run/openkit-secrets/native.crt",
                    "OPENKIT_TLS_KEY_FILE=/run/openkit-secrets/native.key",
                ]
                _config, effects, code, result = self.convert(
                    module, Path(tmp), container_env_extra=entries, image_env=image_env
                )
                self.assertEqual(code, 0, result)
                create_index = next(index for index, call in enumerate(effects.calls) if call[:2] == ["docker", "create"])
                captured = next(item for item in effects.env_file_calls if item["callIndex"] == create_index)
                parsed = parse_docker_kvfile(captured["data"])
                self.assertEqual(parsed, entries)
                self.assertTrue(captured["data"].startswith(b"#\n"))

    def test_env_file_preserves_unit_separator_key_through_conversion(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            entries = ["UNIT\x1cSEP=ascii-us"]
            image_env = [
                "OPENKIT_CORE_MODE=server",
                "OPENKIT_BIND_HOST=127.0.0.1",
                "OPENKIT_TLS_CERT_FILE=/run/openkit-secrets/native.crt",
                "OPENKIT_TLS_KEY_FILE=/run/openkit-secrets/native.key",
            ]
            _config, effects, code, result = self.convert(
                module, Path(tmp), container_env_extra=entries, image_env=image_env
            )
            self.assertEqual(code, 0, result)
            create_index = next(index for index, call in enumerate(effects.calls) if call[:2] == ["docker", "create"])
            captured = next(item for item in effects.env_file_calls if item["callIndex"] == create_index)
            self.assertEqual(parse_docker_kvfile(captured["data"]), entries)

    def test_env_file_parser_rejects_boundary_entries_before_conversion_interruption(self) -> None:
        module = load_helper()
        oversized = "OVER=" + ("a" * (DOCKER_ENV_FILE_MAX_RECORD_BYTES + 1 - len("OVER=")))
        cases = [
            ("unicode-space", "\u2028KEY=unicode-space-marker", "\\u2028KEY"),
            ("oversized-record", oversized, "OVER"),
        ]
        for label, entry, expected_key in cases:
            with self.subTest(label=label), tempfile.TemporaryDirectory() as tmp:
                _config, effects, code, result = self.convert(module, Path(tmp), container_env_extra=[entry])
                self.assertEqual(code, 1, result)
                self.assertEqual(result["error"]["code"], "app_update_invalid_request", result)
                self.assertIn(expected_key, result["error"]["message"])
                self.assertNotIn("unicode-space-marker", json.dumps(result))
                self.assertFalse(effects.env_file_calls)
                self.assertFalse(any(call[:2] in (["docker", "stop"], ["docker", "rename"], ["docker", "cp"], ["docker", "create"]) for call in effects.calls))
                self.assertEqual(effects.names, {self.ORIGINAL_ID: CONTAINER})
                self.assertEqual(effects.running, {CONTAINER})

    def test_conversion_create_failure_never_persists_cli_stderr_values(self) -> None:
        module = load_helper()
        marker = "plain-secret-value-9c41e8"
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _config, effects, code, result = self.convert(
                module,
                root,
                container_env_extra=["CUSTOM_SECRET=" + marker],
                create_error="docker: invalid environment variable: CUSTOM_SECRET=" + marker,
            )
            self.assertEqual(code, 1, result)
            self.assertNotIn(marker, json.dumps(result))
            self.assertNotIn(marker, json.dumps(effects.calls))
            persisted = "\n".join(path.read_text(encoding="utf-8", errors="replace") for path in root.rglob("*.json"))
            self.assertNotIn(marker, persisted)

    def test_every_conversion_docker_call_uses_the_helper_environment(self) -> None:
        module = load_helper()
        helper_env = {
            "PATH": "/usr/bin",
            "HOME": "/home/helper",
            "DOCKER_HOST": "unix:///helper-docker.sock",
            "LD_PRELOAD": "/helper/preload.so",
        }
        with tempfile.TemporaryDirectory() as tmp:
            with patch.dict(os.environ, helper_env, clear=True):
                _config, effects, code, result = self.convert(module, Path(tmp), container_env_extra=[
                    "PATH=/container-only/bin",
                    "HOME=/container-only/home",
                    "DOCKER_HOST=tcp://127.0.0.1:9",
                    "LD_PRELOAD=/container-only/preload.so",
                ])
            self.assertEqual(code, 0, result)
            docker_indexes = [index for index, call in enumerate(effects.calls) if call[:1] == ["docker"]]
            self.assertTrue(docker_indexes)
            for index in docker_indexes:
                self.assertEqual(effects.env_calls[index], helper_env, effects.calls[index])

    def test_multiline_env_refuses_before_conversion_effects(self) -> None:
        module = load_helper()
        secret_value = "conversion-first-secret\nconversion-second-secret"
        with tempfile.TemporaryDirectory() as tmp:
            _config, effects, code, result = self.convert(
                module, Path(tmp), container_env_extra=["APP_UPDATE_MULTILINE=" + secret_value]
            )
            self.assertEqual(code, 1, result)
            self.assertEqual(result["error"]["code"], "app_update_invalid_request", result)
            self.assertIn("APP_UPDATE_MULTILINE", result["error"]["message"])
            self.assertNotIn("conversion-first-secret", json.dumps(result))
            self.assertFalse(any(call[:2] in (["docker", "stop"], ["docker", "rename"], ["docker", "cp"], ["docker", "create"]) for call in effects.calls))
            self.assertEqual(effects.names, {self.ORIGINAL_ID: CONTAINER})
            self.assertEqual(effects.running, {CONTAINER})

    def test_copy_failure_restarts_the_original_and_clears_the_partial_copy(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            _config, effects, code, result = self.convert(module, Path(tmp), copy_error=True)
            self.assertEqual(code, 1, result)
            self.assertIn("Original App restarted", result["error"]["message"])
            self.assertEqual(effects.names, {self.ORIGINAL_ID: CONTAINER})
            self.assertEqual(effects.running, {CONTAINER})
            self.assertEqual(effects.old_backup.read_bytes(), b"existing backup bytes")
            self.assertFalse(effects.backup_copy.parent.parent.exists())
            self.assertFalse(any(call[:2] == ["docker", "create"] for call in effects.calls))

    def test_copy_verification_failure_restarts_the_original(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            _config, effects, code, result = self.convert(module, Path(tmp), corrupt_copy=True)
            self.assertEqual(code, 1, result)
            self.assertIn("backup inventory differs", result["error"]["message"])
            self.assertEqual(effects.names, {self.ORIGINAL_ID: CONTAINER})
            self.assertEqual(effects.running, {CONTAINER})
            self.assertEqual(effects.old_backup.read_bytes(), b"existing backup bytes")

    def test_stop_timeout_after_daemon_stops_app_restores_original_by_id(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            _config, effects, code, result = self.convert(module, Path(tmp), stop_timeout=True)
            self.assertEqual(code, 1, result)
            self.assertEqual(effects.running, {CONTAINER})
            self.assertEqual(result["error"]["code"], "app_update_unavailable")
            self.assertIn("Original App restarted", result["error"]["message"])
            self.assertIn(["docker", "start", self.ORIGINAL_ID], effects.calls)
            self.assertFalse(any(call[:2] in (["docker", "cp"], ["docker", "create"]) for call in effects.calls))
            self.assertEqual(effects.old_backup.read_bytes(), b"existing backup bytes")

    def test_copy_failure_preserves_backups_when_original_exits_after_start(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory() as tmp:
            _config, effects, code, result = self.convert(module, Path(tmp), copy_error=True, restart_exits=True)
            self.assertEqual(code, 1, result)
            self.assertEqual(result["error"]["code"], "app_update_recovery_required")
            self.assertEqual(effects.names, {self.ORIGINAL_ID: CONTAINER})
            self.assertEqual(effects.running, set())
            self.assertEqual(effects.old_backup.read_bytes(), b"existing backup bytes")
            self.assertEqual(effects.backup_copy.read_bytes(), b"partial")

    def test_backup_inventory_script_verifies_a_really_sealed_backup(self) -> None:
        """The exact embedded script text runs against the built NanoCore modules: it fails when one of
        its import names or paths is gone, accepts a really sealed backup byte-stably, and refuses a
        changed, missing, or extra backup file. The first conversion call may create the empty backup
        directory; the second must not."""
        module = load_helper()
        _ensure_fresh_nanocore()
        with tempfile.TemporaryDirectory(prefix="openkit-inventory-contract-") as tmp:
            root = Path(tmp) / "backups"
            backup_id = self.BACKUP_ID
            fixture = subprocess.run(
                [NODE_BIN, "--input-type=module", "-e", INVENTORY_SEAL_FIXTURE, "--", str(root), backup_id],
                cwd=str(NANOCORE_DIR),
                env=HOST_ENV,
                capture_output=True,
                text=True,
                timeout=180,
                check=False,
            )
            self.assertEqual(fixture.returncode, 0, fixture.stderr)

            def inventory(target: Path, *modes: str) -> subprocess.CompletedProcess:
                return subprocess.run(
                    [NODE_BIN, "--input-type=module", "--eval", module.GETTING_STARTED_BACKUP_INVENTORY, "--", str(target), *modes],
                    cwd=str(NANOCORE_DIR),
                    env=HOST_ENV,
                    capture_output=True,
                    text=True,
                    timeout=60,
                    check=False,
                )

            first = inventory(root, "verify")
            self.assertEqual(first.returncode, 0, first.stderr)
            self.assertRegex(first.stdout.strip(), r"\A[a-f0-9]{64}\Z")
            second = inventory(root, "verify")
            self.assertEqual(second.returncode, 0, second.stderr)
            self.assertEqual(first.stdout, second.stdout, "verification must not change the sealed bytes")

            manifest = json.loads((root / backup_id / "openkit-data-root-backup.json").read_text())
            inventoried = manifest["contentInventory"][0]["path"]

            damaged = Path(tmp) / "damaged"
            shutil.copytree(root, damaged)
            with open(damaged / backup_id / inventoried, "ab") as handle:
                handle.write(b"x")
            changed = inventory(damaged, "verify")
            self.assertNotEqual(changed.returncode, 0, "a changed backup file must fail")

            shortened = Path(tmp) / "shortened"
            shutil.copytree(root, shortened)
            os.remove(shortened / backup_id / inventoried)
            missing = inventory(shortened, "verify")
            self.assertNotEqual(missing.returncode, 0, "a missing backup file must fail")

            crowded = Path(tmp) / "crowded"
            shutil.copytree(root, crowded)
            (crowded / backup_id / "stray.txt").write_text("stray")
            extra = inventory(crowded, "verify")
            self.assertNotEqual(extra.returncode, 0, "an extra backup file must fail")

            empty = Path(tmp) / "empty-backups"
            initialized = inventory(empty, "initialize")
            self.assertEqual(initialized.returncode, 0, initialized.stderr)
            self.assertRegex(initialized.stdout.strip(), r"\A[a-f0-9]{64}\Z")
            self.assertTrue(empty.is_dir(), "the first call may create the empty backup directory")
            self.assertEqual((empty.stat().st_mode & 0o777), 0o700)
            self.assertEqual(os.listdir(empty), [])

            absent = Path(tmp) / "absent-backups"
            refused = inventory(absent, "verify")
            self.assertNotEqual(refused.returncode, 0, "verification of a missing directory must fail")
            self.assertFalse(absent.exists(), "the second conversion call must not create the backup directory")


class PrepareBindingEligibilityTests(unittest.TestCase):
    def test_prepare_names_missing_log_option_and_writes_no_receipt(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.log_config = {"Type": "json-file", "Config": {"max-file": "5"}}
            _config_path, effects, _code, body = _prepare(module, root, effects=effects)
            error = body.get("error") or {}
            self.assertEqual(error.get("code"), "app_update_invalid_request", body)
            self.assertIn("max-size", error.get("message") or "")
            self.assertEqual(list((root / "receipts").glob("*.json")), [])
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))

    def test_prepare_names_non_json_file_driver_and_writes_no_receipt(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.log_config = {"Type": "journald", "Config": {}}
            _config_path, effects, _code, body = _prepare(module, root, effects=effects)
            error = body.get("error") or {}
            self.assertEqual(error.get("code"), "app_update_invalid_request", body)
            self.assertIn("journald", error.get("message") or "")
            self.assertEqual(list((root / "receipts").glob("*.json")), [])
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))

    def test_prepare_refuses_privileged_container_without_a_receipt(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.privileged = True
            _config_path, effects, _code, body = _prepare(module, root, effects=effects)
            error = body.get("error") or {}
            self.assertEqual(error.get("code"), "app_update_invalid_request", body)
            self.assertIn("Privileged App containers are unsupported.", error.get("message") or "")
            self.assertEqual(list((root / "receipts").glob("*.json")), [])
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))

    def test_apply_names_missing_log_option_before_stop(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            config_path, effects, _code, prepared = _prepare(module, root)
            self.assertEqual(prepared["stage"], "prepared", prepared)
            effects.log_config = {"Type": "json-file", "Config": {"max-size": "10m"}}
            invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": prepared["requestId"],
                },
                config_path,
                effects=effects,
            )
            body = invoke(
                module,
                {},
                config_path,
                effects=effects,
                extra_argv=["--apply", prepared["requestId"]],
                stdin_bytes=b"",
            )[1]
            self.assertEqual(body["stage"], "failed", body)
            self.assertIn("max-file", body["error"])
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))

    def test_prepare_refuses_blank_log_options_without_a_receipt(self) -> None:
        module = load_helper()
        cases = (
            ("max-size", {"Type": "json-file", "Config": {"max-size": "   ", "max-file": "5"}}),
            ("max-file", {"Type": "json-file", "Config": {"max-size": "10m", "max-file": ""}}),
        )
        for missing_key, log_config in cases:
            with self.subTest(missing_key=missing_key), tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
                root = Path(tmp)
                effects = RecordingEffects()
                effects.log_config = log_config
                _config_path, effects, _code, body = _prepare(module, root, effects=effects)
                error = body.get("error") or {}
                self.assertEqual(error.get("code"), "app_update_invalid_request", body)
                self.assertIn(missing_key, error.get("message") or "")
                self.assertEqual(list((root / "receipts").glob("*.json")), [])
                self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))

    def test_apply_refuses_blank_log_option_before_stop(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            config_path, effects, _code, prepared = _prepare(module, root)
            self.assertEqual(prepared["stage"], "prepared", prepared)
            effects.log_config = {"Type": "json-file", "Config": {"max-size": "10m", "max-file": "  "}}
            invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": prepared["requestId"],
                },
                config_path,
                effects=effects,
            )
            body = invoke(
                module,
                {},
                config_path,
                effects=effects,
                extra_argv=["--apply", prepared["requestId"]],
                stdin_bytes=b"",
            )[1]
            self.assertEqual(body["stage"], "failed", body)
            self.assertIn("max-file", body["error"])
            self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))

    def test_replacement_preserves_custom_log_options_and_conversion_uses_documented_defaults(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            effects.log_config = {"Type": "json-file", "Config": {"max-size": "25m", "max-file": "3"}}
            config_path, effects, _code, prepared = _prepare(module, root, effects=effects)
            invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": prepared["requestId"],
                },
                config_path,
                effects=effects,
            )
            body = invoke(
                module,
                {},
                config_path,
                effects=effects,
                extra_argv=["--apply", prepared["requestId"]],
                stdin_bytes=b"",
            )[1]
            self.assertEqual(body["stage"], "succeeded", body)
            run_argv = [call for call in effects.calls if call[:3] == ["docker", "run", "--detach"]][0]
            log_idx = run_argv.index("--log-driver")
            self.assertEqual(
                run_argv[log_idx : log_idx + 6],
                ["--log-driver", "json-file", "--log-opt", "max-size=25m", "--log-opt", "max-file=3"],
            )

        with tempfile.TemporaryDirectory(prefix="openkit-app-convert-log-") as tmp:
            _config, conv_effects, code, result = GettingStartedConversionTests().convert(module, Path(tmp))
            self.assertEqual(code, 0, result)
            create_argv = [call for call in conv_effects.calls if call[:2] == ["docker", "create"]][0]
            log_idx = create_argv.index("--log-driver")
            self.assertEqual(
                create_argv[log_idx : log_idx + 6],
                ["--log-driver", "json-file", "--log-opt", "max-size=10m", "--log-opt", "max-file=5"],
            )

    def test_slow_starting_candidate_waits_past_ready_timeout_and_succeeds(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            config_path, effects, _code, prepared = _prepare(
                module, root, effects=effects, readyTimeoutSeconds=2
            )
            invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": prepared["requestId"],
                },
                config_path,
                effects=effects,
            )
            effects.candidate_starting_ticks = 5
            body = invoke(
                module,
                {},
                config_path,
                effects=effects,
                extra_argv=["--apply", prepared["requestId"]],
                stdin_bytes=b"",
            )[1]
            self.assertEqual(body["stage"], "succeeded", body)
            self.assertEqual(body["previousAppRestored"], False, body)
            self.assertGreaterEqual(effects.sleep_calls, 5)

    def test_non_starting_candidate_still_rolls_back_after_ready_timeout(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            config_path, effects, _code, prepared = _prepare(
                module, root, effects=effects, readyTimeoutSeconds=2
            )
            invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": prepared["requestId"],
                },
                config_path,
                effects=effects,
            )
            effects.candidate_unready_ticks = 10
            body = invoke(
                module,
                {},
                config_path,
                effects=effects,
                extra_argv=["--apply", prepared["requestId"]],
                stdin_bytes=b"",
            )[1]
            self.assertEqual(body["stage"], "failed", body)
            self.assertEqual(body["previousAppRestored"], True, body)

    def test_candidate_that_dies_after_starting_rolls_back(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            config_path, effects, _code, prepared = _prepare(
                module, root, effects=effects, readyTimeoutSeconds=2
            )
            invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": prepared["requestId"],
                },
                config_path,
                effects=effects,
            )
            effects.candidate_starting_ticks = 3
            effects.candidate_dies_after_starting = True
            body = invoke(
                module,
                {},
                config_path,
                effects=effects,
                extra_argv=["--apply", prepared["requestId"]],
                stdin_bytes=b"",
            )[1]
            self.assertEqual(body["stage"], "failed", body)
            self.assertEqual(body["previousAppRestored"], True, body)

    def test_core_starting_probe_distinguishes_starting_from_ok_and_failure(self) -> None:
        module = load_helper()
        scenario = {"status": 503, "body": {"status": "starting", "service": "nanocore"}}

        class HealthHandler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                payload = json.dumps(scenario["body"]).encode("utf-8")
                self.send_response(int(scenario["status"]))
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, format: str, *args: Any) -> None:
                return None

        server = HTTPServer(("127.0.0.1", 0), HealthHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            env = {**HOST_ENV, "OPENKIT_HTTP_PORT": str(server.server_port)}
            cases = [
                ("starting", 503, {"status": "starting", "service": "nanocore"}, 0, "starting"),
                ("ok", 200, {"status": "ok", "service": "nanocore"}, 1, ""),
                ("wrong-status", 200, {"status": "starting", "service": "nanocore"}, 1, ""),
                ("wrong-service", 503, {"status": "starting", "service": "other"}, 1, ""),
                ("failed", 503, {"status": "failed", "service": "nanocore"}, 1, ""),
            ]
            for label, status, body, expected_code, expected_out in cases:
                with self.subTest(case=label):
                    scenario["status"] = status
                    scenario["body"] = body
                    completed = subprocess.run(
                        [NODE_BIN, "-e", module.CORE_STARTING_PROBE],
                        env=env,
                        capture_output=True,
                        text=True,
                        timeout=10,
                        check=False,
                    )
                    self.assertEqual(completed.returncode, expected_code, completed.stderr)
                    self.assertEqual(completed.stdout.strip(), expected_out)
        finally:
            server.shutdown()
            server.server_close()

    def test_starting_forever_rolls_back_before_job_timeout_with_advancing_clock(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            clock = [1_000_000.0]
            effects = RecordingEffects()
            original_run = effects.run

            def timed_run(argv, timeout=None):
                result = original_run(argv, timeout=timeout)
                if argv[:2] == ["docker", "pull"]:
                    clock[0] += 900.0
                elif argv[:2] == ["docker", "stop"] and not effects.replaced:
                    clock[0] += 300.0
                elif effects.replaced and argv[:2] in (["docker", "inspect"], ["docker", "exec"]):
                    clock[0] += 4.0
                return result

            def timed_sleep(seconds: float) -> None:
                clock[0] += max(float(seconds), 2.0)
                effects.sleep_calls += 1

            effects.run = timed_run
            effects.sleep = timed_sleep
            config_path, effects, _code, prepared = _prepare(
                module, root, effects=effects, now=lambda: clock[0]
            )
            invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": prepared["requestId"],
                },
                config_path,
                effects=effects,
                now=lambda: clock[0],
            )
            effects.candidate_starting_ticks = 10_000
            apply_started = clock[0]
            body = invoke(
                module,
                {},
                config_path,
                effects=effects,
                now=lambda: clock[0],
                extra_argv=["--apply", prepared["requestId"]],
                stdin_bytes=b"",
            )[1]
            elapsed = clock[0] - apply_started
            self.assertEqual(body["stage"], "failed", body)
            self.assertEqual(body["previousAppRestored"], True, body)
            # Must roll back well before jobTimeoutSeconds (1800), leaving the full rollback reserve.
            self.assertLessEqual(elapsed, 1800.0 - 390.0, f"elapsed={elapsed}s exceeded rollback-safe job budget")
            self.assertGreater(effects.sleep_calls, 10)

    def test_silent_candidate_with_slow_rounds_gives_up_at_ready_timeout_on_clock(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            clock = [1_000_000.0]
            effects = RecordingEffects()
            original_run = effects.run

            def timed_run(argv, timeout=None):
                result = original_run(argv, timeout=timeout)
                if effects.replaced and argv[:2] in (["docker", "inspect"], ["docker", "exec"]):
                    clock[0] += 5.0
                return result

            def timed_sleep(seconds: float) -> None:
                clock[0] += float(seconds)
                effects.sleep_calls += 1

            effects.run = timed_run
            effects.sleep = timed_sleep
            config_path, effects, _code, prepared = _prepare(
                module, root, effects=effects, now=lambda: clock[0], readyTimeoutSeconds=45
            )
            invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": prepared["requestId"],
                },
                config_path,
                effects=effects,
                now=lambda: clock[0],
            )
            effects.candidate_unready_ticks = 10_000
            apply_started = clock[0]
            body = invoke(
                module,
                {},
                config_path,
                effects=effects,
                now=lambda: clock[0],
                extra_argv=["--apply", prepared["requestId"]],
                stdin_bytes=b"",
            )[1]
            elapsed = clock[0] - apply_started
            self.assertEqual(body["stage"], "failed", body)
            self.assertEqual(body["previousAppRestored"], True, body)
            # Each round takes ~11s; must give up once 45s passes on the clock, not after 45 rounds (~495s).
            self.assertLessEqual(elapsed, 70.0, f"silent Core waited {elapsed}s instead of ~45s")
            self.assertLessEqual(effects.sleep_calls, 6)

    def test_little_job_time_left_still_allows_normal_ready_timeout_window(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-") as tmp:
            root = Path(tmp)
            clock = [1_000_000.0]
            effects = RecordingEffects()
            original_run = effects.run

            def timed_run(argv, timeout=None):
                result = original_run(argv, timeout=timeout)
                if argv[:2] == ["docker", "pull"]:
                    clock[0] += 1500.0
                return result

            def timed_sleep(seconds: float) -> None:
                clock[0] += float(seconds)
                effects.sleep_calls += 1
                if effects.replaced and effects.candidate_unready_ticks > 0:
                    effects.candidate_unready_ticks -= 1

            effects.run = timed_run
            effects.sleep = timed_sleep
            config_path, effects, _code, prepared = _prepare(
                module, root, effects=effects, now=lambda: clock[0], readyTimeoutSeconds=45
            )
            invoke(
                module,
                {
                    "maintenanceConsent": True,
                    "op": "start",
                    "requestId": prepared["requestId"],
                },
                config_path,
                effects=effects,
                now=lambda: clock[0],
            )
            effects.candidate_unready_ticks = 5
            body = invoke(
                module,
                {},
                config_path,
                effects=effects,
                now=lambda: clock[0],
                extra_argv=["--apply", prepared["requestId"]],
                stdin_bytes=b"",
            )[1]
            self.assertEqual(body["stage"], "succeeded", body)
            self.assertEqual(body["previousAppRestored"], False, body)


class RegistryDigestFormatTests(unittest.TestCase):
    def _helper(self, stdout: str, code: int = 0):
        module = load_helper()

        class Effects:
            def __init__(self) -> None:
                self.calls: List[List[str]] = []

            def run(self, argv: List[str], timeout: Optional[int] = None) -> Tuple[int, str, str]:
                self.calls.append(list(argv))
                return code, stdout, "inspect failed" if code else ""

        helper = module.AppUpdateHelper.__new__(module.AppUpdateHelper)
        helper.effects = Effects()
        return module, helper

    def test_registry_digest_accepts_one_json_string_and_keeps_the_format_argument(self) -> None:
        module, helper = self._helper(json.dumps(DIGEST) + "\n")
        self.assertEqual(helper._registry_digest("example/openkit-app:v0.2.0-rc.9"), DIGEST)
        self.assertEqual(
            helper.effects.calls,
            [[
                "docker",
                "buildx",
                "imagetools",
                "inspect",
                "example/openkit-app:v0.2.0-rc.9",
                "--format",
                "{{json .Manifest.Digest}}",
            ]],
        )

    def test_registry_digest_refuses_truncated_json_before_effect(self) -> None:
        module, helper = self._helper('"' + DIGEST + "\n")
        with self.assertRaises(module.HelperError) as raised:
            helper._registry_digest("example/openkit-app:v0.2.0-rc.9")
        self.assertEqual(raised.exception.code, "app_update_unavailable")
        self.assertEqual(len(helper.effects.calls), 1)

    def test_registry_digest_refuses_doubled_quotes_before_effect(self) -> None:
        module, helper = self._helper('""' + DIGEST + '""\n')
        with self.assertRaises(module.HelperError) as raised:
            helper._registry_digest("example/openkit-app:v0.2.0-rc.9")
        self.assertEqual(raised.exception.code, "app_update_unavailable")
        self.assertEqual(len(helper.effects.calls), 1)

    def test_registry_digest_refuses_escaped_lf_inside_the_json_string(self) -> None:
        module, helper = self._helper(json.dumps(DIGEST + "\n"))
        with self.assertRaises(module.HelperError) as raised:
            helper._registry_digest("example/openkit-app:v0.2.0-rc.9")
        self.assertEqual(raised.exception.code, "app_update_unavailable")
        self.assertEqual(len(helper.effects.calls), 1)


class TelemetrySiblingMountTests(unittest.TestCase):
    def test_upgrades_two_mount_container_to_three_mounts_and_preserves_existing_three_mount_container(self) -> None:
        module = load_helper()
        with tempfile.TemporaryDirectory(prefix="openkit-app-update-telemetry-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            _config_path, effects, _prepared, body = _start_apply(module, root, effects=effects)
            self.assertEqual(body["stage"], "succeeded", body)
            telemetry_dir = Path(effects.data_root + ".telemetry")
            self.assertTrue(telemetry_dir.is_dir())
            self.assertFalse(telemetry_dir.is_symlink())
            self.assertEqual(telemetry_dir.stat().st_mode & 0o777, 0o700)
            run = [call for call in effects.calls if call[:2] == ["docker", "run"] and "--detach" in call][0]
            self.assertIn("%s.telemetry:/data/openkit.telemetry" % effects.data_root, run)

        with tempfile.TemporaryDirectory(prefix="openkit-app-update-telemetry-existing-") as tmp:
            root = Path(tmp)
            effects = RecordingEffects()
            config_path = write_config(root)
            effects.bind(root)
            telemetry_dir = Path(effects.data_root + ".telemetry")
            telemetry_dir.mkdir(mode=0o700)
            retained = telemetry_dir / "2026-01-02T00-00-00.000Z-11111111-1111-4111-8111-111111111111.jsonl.gz"
            retained.write_bytes(b"retained-gzip-bytes")
            effects.extra_mounts = [
                {
                    "Destination": "/data/openkit.telemetry",
                    "RW": True,
                    "Source": str(telemetry_dir),
                    "Type": "bind",
                }
            ]
            code, prepared = invoke(
                module,
                {"expectedCurrentImageId": DIGEST, "op": "prepare", "source": RELEASE_SOURCE},
                config_path,
                effects=effects,
            )
            self.assertEqual(code, 0, prepared)
            invoke(
                module,
                {"maintenanceConsent": True, "op": "start", "requestId": prepared["requestId"]},
                config_path,
                effects=effects,
            )
            _, body = invoke(
                module,
                {},
                config_path,
                effects=effects,
                extra_argv=["--apply", prepared["requestId"]],
                stdin_bytes=b"",
            )
            self.assertEqual(body["stage"], "succeeded", body)
            self.assertEqual(retained.read_bytes(), b"retained-gzip-bytes")

    def test_refuses_host_telemetry_symlink_or_regular_file_before_stop(self) -> None:
        module = load_helper()
        for kind in ("symlink", "file"):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory(prefix="openkit-app-update-telemetry-bad-") as tmp:
                root = Path(tmp)
                effects = RecordingEffects()
                config_path, effects, _code, prepared = _prepare(module, root, effects=effects)
                telemetry_path = Path(effects.data_root + ".telemetry")
                outside = root / "outside-target"
                outside.mkdir(mode=0o700)
                sentinel = outside / "sentinel.txt"
                sentinel.write_bytes(b"outside-bytes")
                if kind == "symlink":
                    telemetry_path.symlink_to(outside)
                else:
                    telemetry_path.write_bytes(b"not-a-directory")
                invoke(
                    module,
                    {"maintenanceConsent": True, "op": "start", "requestId": prepared["requestId"]},
                    config_path,
                    effects=effects,
                )
                _, body = invoke(
                    module,
                    {},
                    config_path,
                    effects=effects,
                    extra_argv=["--apply", prepared["requestId"]],
                    stdin_bytes=b"",
                )
                self.assertEqual(body["stage"], "failed", body)
                self.assertRegex(body["error"] or "", r"telemetry")
                self.assertFalse(any(call[:2] == ["docker", "stop"] for call in effects.calls))
                self.assertEqual(sentinel.read_bytes(), b"outside-bytes")

    def test_disabled_telemetry_neither_creates_nor_mounts_sibling_and_preserves_existing_contents(self) -> None:
        module = load_helper()
        for precreate, mounted_before in ((False, False), (True, False), (True, True)):
            with self.subTest(precreate=precreate, mounted_before=mounted_before), tempfile.TemporaryDirectory(prefix="openkit-app-update-disabled-") as tmp:
                root = Path(tmp)
                effects = RecordingEffects()
                effects.container_env_extra = ["OTEL_SDK_DISABLED=true"]
                config_path = write_config(root)
                effects.bind(root)
                telemetry_dir = Path(effects.data_root + ".telemetry")
                retained = telemetry_dir / "2026-01-01T00-00-00.000Z-11111111-1111-4111-8111-111111111111.jsonl.gz"
                if precreate:
                    telemetry_dir.mkdir(mode=0o700)
                    retained.write_bytes(b"prior-telemetry-bytes")
                if mounted_before:
                    effects.extra_mounts = [
                        {
                            "Destination": "/data/openkit.telemetry",
                            "RW": True,
                            "Source": str(telemetry_dir),
                            "Type": "bind",
                        }
                    ]
                code, prepared = invoke(
                    module,
                    {"expectedCurrentImageId": DIGEST, "op": "prepare", "source": RELEASE_SOURCE},
                    config_path,
                    effects=effects,
                )
                self.assertEqual(code, 0, prepared)
                invoke(
                    module,
                    {"maintenanceConsent": True, "op": "start", "requestId": prepared["requestId"]},
                    config_path,
                    effects=effects,
                )
                _, body = invoke(
                    module,
                    {},
                    config_path,
                    effects=effects,
                    extra_argv=["--apply", prepared["requestId"]],
                    stdin_bytes=b"",
                )
                self.assertEqual(body["stage"], "succeeded", body)
                run = [call for call in effects.calls if call[:2] == ["docker", "run"] and "--detach" in call][0]
                self.assertFalse(any("openkit.telemetry" in item for item in run))
                if precreate:
                    self.assertTrue(telemetry_dir.is_dir())
                    self.assertEqual(retained.read_bytes(), b"prior-telemetry-bytes")
                else:
                    self.assertFalse(os.path.lexists(telemetry_dir))


class RunAppTelemetrySiblingTests(unittest.TestCase):
    """Contract checks for scripts/docker/run-app.sh sibling validation, path canonicalization, and env forwarding."""

    def _run_script(
        self,
        tmp: Path,
        data_root_env: str,
        extra_env: dict[str, str] | None = None,
    ) -> tuple[subprocess.CompletedProcess[str], list[list[str]]]:
        bin_dir = tmp / "bin"
        bin_dir.mkdir(exist_ok=True)
        log_path = tmp / "docker-calls.jsonl"
        docker_stub = bin_dir / "docker"
        docker_stub.write_text(
            f"#!{sys.executable}\n"
            "import json, os, sys\n"
            f"log = {str(log_path)!r}\n"
            "with open(log, 'a', encoding='utf-8') as f:\n"
            "    f.write(json.dumps(sys.argv[1:]) + '\\n')\n"
            "if sys.argv[1:3] == ['image', 'inspect']:\n"
            "    sys.exit(0)\n"
            "if sys.argv[1:2] == ['run'] and '-d' in sys.argv:\n"
            "    print('stub-container-id')\n"
            "    sys.exit(0)\n"
            "sys.exit(0)\n",
            encoding="utf-8",
        )
        docker_stub.chmod(0o755)
        curl_stub = bin_dir / "curl"
        curl_stub.write_text("#!/bin/sh\necho '{\"ok\":true}'\n", encoding="utf-8")
        curl_stub.chmod(0o755)

        env = os.environ.copy()
        env["PATH"] = f"{bin_dir}:{env.get('PATH', '')}"
        env["OPENKIT_APP_DATA_ROOT"] = data_root_env
        env["OPENKIT_APP_CONTAINER"] = "openkit-test-run-app"
        env["OPENKIT_APP_IMAGE"] = "openkit-app:stub"
        env["OPENKIT_APP_PORT"] = "18080"
        env["OPENKIT_APP_SEED_ONLY"] = "0"
        env["BETTER_AUTH_SECRET"] = "test-better-auth-secret-placeholder-1234567890"
        env.pop("OPENKIT_APP_ENV_FILE", None)
        env.pop("OTEL_SDK_DISABLED", None)
        env.pop("OPENKIT_TELEMETRY_LOCAL_MAX_BYTES", None)
        env.pop("OPENKIT_TELEMETRY_LOCAL_MAX_BYTES_PER_DAY", None)
        if extra_env:
            env.update(extra_env)

        proc = subprocess.run(
            ["bash", str(REPO_ROOT / "scripts" / "docker" / "run-app.sh")],
            cwd=str(REPO_ROOT),
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        calls = (
            [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines() if line.strip()]
            if log_path.exists()
            else []
        )
        return proc, calls

    def test_refuses_bad_telemetry_sibling_before_removing_running_container(self) -> None:
        for kind in ("file", "symlink"):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory(prefix="openkit-run-app-bad-") as tmp_str:
                tmp = Path(tmp_str)
                data_root = tmp / "data"
                data_root.mkdir(mode=0o700)
                sibling = Path(f"{data_root}.telemetry")
                outside = tmp / "outside"
                outside.mkdir(mode=0o700)
                if kind == "file":
                    sibling.write_bytes(b"not-a-dir")
                else:
                    sibling.symlink_to(outside)

                proc, calls = self._run_script(tmp, str(data_root))
                self.assertNotEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                self.assertIn("Refusing to mount", proc.stderr)
                self.assertFalse(any(call[:2] == ["rm", "-f"] for call in calls), calls)
                self.assertFalse(any(call[:1] == ["run"] and "-d" in call for call in calls), calls)

    def test_trailing_slash_mounts_sibling_outside_data_root_and_forwards_budget_env(self) -> None:
        with tempfile.TemporaryDirectory(prefix="openkit-run-app-slash-") as tmp_str:
            tmp = Path(tmp_str)
            data_root = tmp / "data"
            data_root.mkdir(mode=0o700)
            proc, calls = self._run_script(
                tmp,
                f"{data_root}/",
                extra_env={
                    "OPENKIT_TELEMETRY_LOCAL_MAX_BYTES": "67108864",
                    "OPENKIT_TELEMETRY_LOCAL_MAX_BYTES_PER_DAY": "8388608",
                },
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            run_calls = [call for call in calls if call[:1] == ["run"] and "-d" in call]
            self.assertEqual(len(run_calls), 1, calls)
            run_argv = run_calls[0]
            canonical = os.path.realpath(data_root)
            self.assertIn(f"{canonical}.telemetry:/data/openkit.telemetry", run_argv)
            self.assertFalse((data_root / ".telemetry").exists())
            self.assertIn("OPENKIT_TELEMETRY_LOCAL_MAX_BYTES", run_argv)
            self.assertIn("OPENKIT_TELEMETRY_LOCAL_MAX_BYTES_PER_DAY", run_argv)

    def test_disabled_with_whitespace_creates_no_sibling_and_preserves_existing_contents(self) -> None:
        for precreate in (False, True):
            with self.subTest(precreate=precreate), tempfile.TemporaryDirectory(prefix="openkit-run-app-off-") as tmp_str:
                tmp = Path(tmp_str)
                data_root = tmp / "data"
                data_root.mkdir(mode=0o700)
                sibling = Path(f"{os.path.realpath(data_root)}.telemetry")
                retained = sibling / "existing.jsonl.gz"
                if precreate:
                    sibling.mkdir(mode=0o700)
                    retained.write_bytes(b"kept-bytes")

                proc, calls = self._run_script(
                    tmp,
                    str(data_root),
                    extra_env={"OTEL_SDK_DISABLED": " true "},
                )
                self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                run_argv = [call for call in calls if call[:1] == ["run"] and "-d" in call][0]
                self.assertFalse(any("openkit.telemetry" in arg for arg in run_argv), run_argv)
                if precreate:
                    self.assertEqual(retained.read_bytes(), b"kept-bytes")
                else:
                    self.assertFalse(os.path.lexists(sibling))

    def test_run_app_passes_bounded_json_file_log_options(self) -> None:
        with tempfile.TemporaryDirectory(prefix="openkit-run-app-log-") as tmp_str:
            tmp = Path(tmp_str)
            data_root = tmp / "data"
            data_root.mkdir(mode=0o700)
            proc, calls = self._run_script(tmp, str(data_root))
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            run_argv = [call for call in calls if call[:1] == ["run"] and "-d" in call][0]
            log_idx = run_argv.index("--log-driver")
            self.assertEqual(
                run_argv[log_idx : log_idx + 6],
                ["--log-driver", "json-file", "--log-opt", "max-size=10m", "--log-opt", "max-file=5"],
            )

    def test_run_app_refuses_log_option_producer_failure_or_malformed_output_before_rm(self) -> None:
        producer_bodies = {
            "partial-then-fail": (
                "#!/bin/sh\n"
                "printf '%s\\0' --log-driver json-file --log-opt max-size=10m --log-opt max-file=5\n"
                "exit 7\n"
            ),
            "empty": "#!/bin/sh\nexit 0\n",
            "malformed-driver-only": "#!/bin/sh\nprintf '%s\\0' --log-driver json-file\nexit 0\n",
            "blank-driver": (
                "#!/bin/sh\n"
                "printf '%s\\0' --log-driver '  ' --log-opt max-size=10m --log-opt max-file=5\n"
                "exit 0\n"
            ),
            "blank-max-size": (
                "#!/bin/sh\n"
                "printf '%s\\0' --log-driver json-file --log-opt 'max-size=  ' --log-opt max-file=5\n"
                "exit 0\n"
            ),
            "blank-max-file": (
                "#!/bin/sh\n"
                "printf '%s\\0' --log-driver json-file --log-opt max-size=10m --log-opt 'max-file=  '\n"
                "exit 0\n"
            ),
            "unterminated-sixth": (
                "#!/bin/sh\n"
                "printf '%s\\0' --log-driver json-file --log-opt max-size=10m --log-opt\n"
                "printf 'max-file=5'\n"
                "exit 0\n"
            ),
        }
        for case, body in producer_bodies.items():
            with self.subTest(case=case), tempfile.TemporaryDirectory(prefix="openkit-run-app-badlog-") as tmp_str:
                tmp = Path(tmp_str)
                data_root = tmp / "data"
                data_root.mkdir(mode=0o700)
                stub_dir = tmp / "py-stub"
                stub_dir.mkdir(mode=0o700)
                py_stub = stub_dir / "python3"
                py_stub.write_text(body, encoding="utf-8")
                py_stub.chmod(0o755)
                proc, calls = self._run_script(
                    tmp,
                    str(data_root),
                    extra_env={"PATH": f"{tmp / 'bin'}:{stub_dir}:{os.environ.get('PATH', '')}"},
                )
                self.assertNotEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                self.assertFalse(any(call[:2] == ["rm", "-f"] for call in calls), calls)
                self.assertFalse(any(call[:1] == ["run"] and "-d" in call for call in calls), calls)

    def test_seed_only_succeeds_without_python_or_docker(self) -> None:
        with tempfile.TemporaryDirectory(prefix="openkit-run-app-seed-") as tmp_str:
            tmp = Path(tmp_str)
            data_root = tmp / "data"
            stub_dir = tmp / "fail-bin"
            stub_dir.mkdir(mode=0o700)
            for name in ("python3", "docker"):
                stub = stub_dir / name
                stub.write_text("#!/bin/sh\necho unexpected-" + name + " >&2\nexit 99\n", encoding="utf-8")
                stub.chmod(0o755)
            env = os.environ.copy()
            env["PATH"] = f"{stub_dir}:{env.get('PATH', '')}"
            env["OPENKIT_APP_DATA_ROOT"] = str(data_root)
            env["OPENKIT_APP_SEED_ONLY"] = "1"
            env.pop("OPENKIT_APP_ENV_FILE", None)
            env.pop("BETTER_AUTH_SECRET", None)
            proc = subprocess.run(
                ["bash", str(REPO_ROOT / "scripts" / "docker" / "run-app.sh")],
                cwd=str(REPO_ROOT),
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertTrue((data_root / "config" / "boot.jsonc").is_file())

    def test_host_runner_env_ignores_ambient_env_file_for_container_and_mount_targets(self) -> None:
        spec = importlib.util.spec_from_file_location(
            "openkit_env_host_test", REPO_ROOT / "scripts" / "docker" / "app-update-helper.env-host.test.py"
        )
        assert spec is not None and spec.loader is not None
        env_host = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(env_host)

        with tempfile.TemporaryDirectory(prefix="openkit-run-app-ambient-") as tmp_str:
            tmp = Path(tmp_str)
            ambient_env_file = tmp / "ambient.env"
            ambient_env_file.write_text(
                "OPENKIT_APP_CONTAINER=other-disposable-fixture\n"
                f"OPENKIT_APP_DATA_ROOT={tmp / 'other-data'}\n"
                "OPENKIT_APP_SEED_ONLY=1\n",
                encoding="utf-8",
            )
            bin_dir = tmp / "bin"
            bin_dir.mkdir(mode=0o700)
            log_path = tmp / "docker-calls.jsonl"
            docker_stub = bin_dir / "docker"
            docker_stub.write_text(
                f"#!{sys.executable}\n"
                "import json, sys\n"
                f"log = {str(log_path)!r}\n"
                "with open(log, 'a', encoding='utf-8') as f:\n"
                "    f.write(json.dumps(sys.argv[1:]) + '\\n')\n"
                "sys.exit(0)\n",
                encoding="utf-8",
            )
            docker_stub.chmod(0o755)
            curl_stub = bin_dir / "curl"
            curl_stub.write_text("#!/bin/sh\necho '{\"ok\":true}'\n", encoding="utf-8")
            curl_stub.chmod(0o755)

            fixture_root = tmp / "fixture-data"
            fixture_name = "openkit-log-runapp-fixture"
            ambient_base = dict(os.environ)
            ambient_base["PATH"] = f"{bin_dir}:{ambient_base.get('PATH', '')}"
            ambient_base["OPENKIT_APP_ENV_FILE"] = str(ambient_env_file)
            ambient_base["OPENKIT_APP_SEED_ONLY"] = "1"
            isolated_env = env_host.run_app_creation_env(
                data_root=fixture_root,
                container_name=fixture_name,
                image="openkit-app:stub",
                port=18089,
                base_env=ambient_base,
            )
            proc = subprocess.run(
                ["bash", str(REPO_ROOT / "scripts" / "docker" / "run-app.sh")],
                cwd=str(REPO_ROOT),
                env=isolated_env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            calls = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines() if line.strip()]
            rm_calls = [call for call in calls if call[:2] == ["rm", "-f"]]
            run_calls = [call for call in calls if call[:1] == ["run"] and "-d" in call]
            self.assertEqual(rm_calls, [["rm", "-f", fixture_name]], calls)
            self.assertEqual(len(run_calls), 1, calls)
            self.assertIn(fixture_name, run_calls[0])
            self.assertNotIn("other-disposable-fixture", run_calls[0])
            self.assertIn(f"{os.path.realpath(fixture_root)}:/data/openkit", run_calls[0])


if __name__ == "__main__":
    unittest.main()
