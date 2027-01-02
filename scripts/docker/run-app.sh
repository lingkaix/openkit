#!/usr/bin/env bash
set -euo pipefail

INITIAL_DATA_ROOT="${OPENKIT_APP_DATA_ROOT:-${HOME}/nano-data}"
APP_ENV_FILE="${OPENKIT_APP_ENV_FILE:-${INITIAL_DATA_ROOT}/secrets/openkit.env}"

if [[ -f "${APP_ENV_FILE}" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "${APP_ENV_FILE}"
  set +a
fi

DATA_ROOT="${OPENKIT_APP_DATA_ROOT:-${INITIAL_DATA_ROOT}}"
IMAGE="${OPENKIT_APP_IMAGE:-openkit/app:dev}"
CONTAINER_NAME="${OPENKIT_APP_CONTAINER:-openkit-app}"
PORT="${OPENKIT_APP_PORT:-7080}"
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
REBUILD="0"
SEED_ONLY="${OPENKIT_APP_SEED_ONLY:-0}"

usage() {
  cat <<'EOF'
Usage: pnpm run app:run [--rebuild]

Starts the OpenKit app container on http://127.0.0.1:7080 using ~/nano-data.

Options:
  --rebuild   Rebuild the openkit/app:dev image before starting the container.
  -h, --help  Show this help.
EOF
}

while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --)
      ;;
    --rebuild)
      REBUILD="1"
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
  shift
done

require_command() {
  local command_name="$1"

  if ! command -v "${command_name}" >/dev/null 2>&1; then
    echo "Required command not found: ${command_name}" >&2
    exit 127
  fi
}

inspect_data_root() {
  APP_DATA_ROOT="${DATA_ROOT}" node <<'NODE'
const fs = require('fs');
const path = require('path');

const dataRoot = process.env.APP_DATA_ROOT;

function present(target) {
  try {
    fs.lstatSync(target);
    return true;
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

function refuse(message) {
  console.error(message);
  process.exit(1);
}

if (!dataRoot) {
  refuse('APP_DATA_ROOT is required.');
}

if (!present(dataRoot)) {
  process.stdout.write('fresh\n');
  process.exit(0);
}

const rootStat = fs.lstatSync(dataRoot);
if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
  refuse(
    `Refusing ambiguous Data Root ${dataRoot}. Nothing was changed. Use a real directory, restore a same-release backup, or install again on an empty Data Root.`
  );
}

const configDirPath = path.join(dataRoot, 'config');
const serverConfigPath = path.join(configDirPath, 'server.jsonc');
const bootConfigPath = path.join(configDirPath, 'boot.jsonc');
const layoutMarkerPath = path.join(dataRoot, 'server', 'layout.json');

if (present(configDirPath)) {
  const configStat = fs.lstatSync(configDirPath);
  if (configStat.isSymbolicLink() || !configStat.isDirectory()) {
    refuse(
      `Refusing ambiguous configuration directory ${configDirPath}. Nothing was changed. Use a real directory, restore a same-release backup, or install again on an empty Data Root.`
    );
  }
}

if (present(serverConfigPath)) {
  refuse(
    `Refusing earlier-release Data Root: ${serverConfigPath} is present. This release installs only on a fresh Data Root. Nothing was changed. Restore a same-release backup, or install again on an empty Data Root. Do not restore config/server.jsonc.`
  );
}

if (present(layoutMarkerPath) && !present(bootConfigPath)) {
  process.stdout.write('established-missing\n');
  process.exit(0);
}

if (present(bootConfigPath)) {
  const bootStat = fs.lstatSync(bootConfigPath);
  if (!bootStat.isFile()) {
    refuse(
      `Refusing ambiguous Boot path ${bootConfigPath}. Nothing was changed. Restore a same-release backup, or install again on an empty Data Root.`
    );
  }
  process.stdout.write('current\n');
  process.exit(0);
}

process.stdout.write('fresh\n');
NODE
}

seed_data_root() {
  APP_DATA_ROOT="${DATA_ROOT}" APP_REPO_ROOT="${REPO_ROOT}" APP_ROOT_CLASS="${ROOT_CLASS}" node <<'NODE'
const fs = require('fs');
const path = require('path');

const dataRoot = process.env.APP_DATA_ROOT;
const repoRoot = process.env.APP_REPO_ROOT;
const rootClass = process.env.APP_ROOT_CLASS;
const { parse, printParseErrorCode } = require(path.join(
  repoRoot,
  'apps',
  'nanocore',
  'node_modules',
  'jsonc-parser'
));

function mkdirp(target) {
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
}

function writeFileIfMissing(target, content) {
  try {
    fs.lstatSync(target);
    return false;
  } catch (error) {
    if (!error || error.code !== 'ENOENT') {
      throw error;
    }
  }

  fs.writeFileSync(target, content, { mode: 0o600 });
  return true;
}

function readJsoncObject(configPath) {
  const errors = [];
  const text = fs.readFileSync(configPath, 'utf8');
  const parsed = parse(text, errors, { allowTrailingComma: true });

  if (errors.length > 0) {
    const details = errors
      .map((error) => `${printParseErrorCode(error.error)} at offset ${error.offset}`)
      .join(', ');
    throw new Error(`Failed to parse ${configPath}: ${details}`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${configPath} must contain a JSON object.`);
  }
  return parsed;
}

function bootConfig() {
  return `${JSON.stringify(
    {
      schemaVersion: 1,
      mode: 'server',
    },
    null,
    2
  )}\n`;
}

if (!dataRoot) {
  throw new Error('APP_DATA_ROOT is required.');
}

const bootConfigPath = path.join(dataRoot, 'config', 'boot.jsonc');

if (rootClass === 'fresh') {
  mkdirp(dataRoot);
  const configDirPath = path.join(dataRoot, 'config');
  try {
    const configStat = fs.lstatSync(configDirPath);
    if (configStat.isSymbolicLink() || !configStat.isDirectory()) {
      throw new Error(
        `Refusing ambiguous configuration directory ${configDirPath}. Nothing was changed.`
      );
    }
  } catch (error) {
    if (!error || error.code !== 'ENOENT') {
      throw error;
    }
    mkdirp(configDirPath);
  }
  const wroteBootConfig = writeFileIfMissing(bootConfigPath, bootConfig());
  readJsoncObject(bootConfigPath);
  if (wroteBootConfig) {
    console.log(`Created ${bootConfigPath} for loopback server mode.`);
  } else {
    console.log(`Using existing ${bootConfigPath}.`);
  }
  process.exit(0);
}

if (rootClass === 'established-missing') {
  throw new Error(
    `Missing required configuration file ${bootConfigPath} on an established Data Root. Nothing was changed. Restore a same-release backup. Do not restore config/server.jsonc.`
  );
}

if (rootClass !== 'current') {
  throw new Error(`Refusing unclassified Data Root ${dataRoot}. Nothing was changed.`);
}

readJsoncObject(bootConfigPath);
console.log(`Using existing ${bootConfigPath}.`);
NODE
}

wait_for_health() {
  local base_url="http://127.0.0.1:${PORT}"

  for _attempt in $(seq 1 45); do
    if curl -fsS "${base_url}/api/health" >/dev/null 2>&1; then
      echo "OpenKit app is ready at ${base_url}"
      return 0
    fi

    sleep 1
  done

  echo "OpenKit app did not become healthy on ${base_url}." >&2
  return 1
}

if [[ "${SEED_ONLY}" != "1" ]]; then
  # Server bootstrap still requires the existing deployment signing secret.
  if ! node -e 'if ((process.env.BETTER_AUTH_SECRET ?? "").trim().length < 32) process.exit(1)'; then
    echo "BETTER_AUTH_SECRET must contain at least 32 characters in server mode." >&2
    exit 1
  fi
  export BETTER_AUTH_SECRET

  require_command docker
  require_command curl
  require_command python3

  if [[ "${REBUILD}" == "1" ]]; then
    scripts/docker/build-image.sh app "${IMAGE}"
  elif ! docker image inspect "${IMAGE}" >/dev/null 2>&1; then
    echo "Image ${IMAGE} was not found; building it now."
    scripts/docker/build-image.sh app "${IMAGE}"
  fi
fi

ROOT_CLASS="$(inspect_data_root)"

if [[ -e "${DATA_ROOT}" || -L "${DATA_ROOT}" ]]; then
  admission='
import { pathToFileURL } from "node:url";
try {
  const { admitDataRootForBoot } = await import(pathToFileURL(process.argv[1]));
  await admitDataRootForBoot(process.argv[2]);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
'
  if [[ "${SEED_ONLY}" == "1" ]]; then
    # Seed-only remains a local developer path with no Docker dependency.
    admission_root="${DATA_ROOT}"
    [[ "${admission_root}" == /* ]] || admission_root="${PWD}/${admission_root}"
    (
      cd "${REPO_ROOT}/apps/nanocore"
      TSX_DISABLE_CACHE=1 node --import tsx --input-type=module -e "${admission}" \
        "${REPO_ROOT}/apps/nanocore/src/storage/db.ts" "${admission_root}"
    )
  else
    admitted_root="$(cd -- "${DATA_ROOT}" && pwd -P)"
    docker run --rm --network none \
      --mount "type=bind,source=${admitted_root},target=/data/openkit,readonly" \
      --entrypoint node "${IMAGE}" --input-type=module -e "${admission}" \
      /app/nanocore/dist/storage/db.js /data/openkit
  fi
fi

seed_data_root

if [[ "${SEED_ONLY}" == "1" ]]; then
  echo "Seed-only mode complete."
  exit 0
fi

canonical_data_root="$(cd -- "${DATA_ROOT}" && pwd -P)"
mkdir -p "${canonical_data_root}.backups"
chmod 700 "${canonical_data_root}.backups"
docker_volume_args=(
  --volume "${canonical_data_root}:/data/openkit"
  --volume "${canonical_data_root}.backups:/data/openkit.backups"
)
if [[ ! "${OTEL_SDK_DISABLED:-}" =~ ^[[:space:]]*[Tt][Rr][Uu][Ee][[:space:]]*$ ]]; then
  if [[ -L "${canonical_data_root}.telemetry" ]] || [[ -e "${canonical_data_root}.telemetry" && ! -d "${canonical_data_root}.telemetry" ]]; then
    echo "Refusing to mount ${canonical_data_root}.telemetry: path must be a non-linked directory." >&2
    exit 1
  fi
  mkdir -p "${canonical_data_root}.telemetry"
  chmod 700 "${canonical_data_root}.telemetry"
  docker_volume_args+=(--volume "${canonical_data_root}.telemetry:/data/openkit.telemetry")
fi
docker_env_args=(
  --env OPENKIT_CORE_MODE=server
  --env BETTER_AUTH_SECRET
  --env OPENKIT_DATA_ROOT=/data/openkit
)
for telemetry_var in OTEL_SDK_DISABLED OPENKIT_TELEMETRY_LOCAL_MAX_BYTES OPENKIT_TELEMETRY_LOCAL_MAX_BYTES_PER_DAY; do
  if [[ -n "${!telemetry_var+x}" ]]; then
    docker_env_args+=(--env "${telemetry_var}")
  fi
done

load_app_log_args() {
  local helper_path="${SCRIPT_DIR}/app-update-helper.py"
  local producer_pid token=""
  APP_DOCKER_LOG_ARGS=()
  exec 3< <(
    python3 -I -B - "${helper_path}" <<'PY'
import importlib.util
import sys

spec = importlib.util.spec_from_file_location("openkit_app_update_helper", sys.argv[1])
if spec is None or spec.loader is None:
    sys.exit(1)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
args = module.app_container_log_args()
if not isinstance(args, list) or not args:
    sys.exit(1)
for item in args:
    if not isinstance(item, str) or not item or "\0" in item:
        sys.exit(1)
    sys.stdout.write(item + "\0")
PY
  )
  producer_pid=$!
  while IFS= read -r -d '' token <&3; do
    APP_DOCKER_LOG_ARGS+=("${token}")
  done
  exec 3<&-
  if ! wait "${producer_pid}"; then
    echo "Failed to load App container log options from ${helper_path}." >&2
    return 1
  fi
  if [[ -n "${token}" ]]; then
    echo "Unterminated App container log options from ${helper_path}." >&2
    return 1
  fi
  if [[ "${#APP_DOCKER_LOG_ARGS[@]}" -ne 6 ]] \
    || [[ "${APP_DOCKER_LOG_ARGS[0]}" != "--log-driver" ]] \
    || [[ ! "${APP_DOCKER_LOG_ARGS[1]}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] \
    || [[ "${APP_DOCKER_LOG_ARGS[2]}" != "--log-opt" ]] \
    || [[ ! "${APP_DOCKER_LOG_ARGS[3]}" =~ ^max-size=[1-9][0-9]*[kKmMgG]?$ ]] \
    || [[ "${APP_DOCKER_LOG_ARGS[4]}" != "--log-opt" ]] \
    || [[ ! "${APP_DOCKER_LOG_ARGS[5]}" =~ ^max-file=[1-9][0-9]*$ ]]; then
    echo "Invalid App container log options from ${helper_path}." >&2
    return 1
  fi
}

load_app_log_args

docker rm -f "${CONTAINER_NAME}" >/dev/null 2>&1 || true

docker run \
  -d \
  --name "${CONTAINER_NAME}" \
  --publish "127.0.0.1:${PORT}:8080" \
  "${APP_DOCKER_LOG_ARGS[@]}" \
  "${docker_volume_args[@]}" \
  "${docker_env_args[@]}" \
  "${IMAGE}" >/dev/null

wait_for_health
