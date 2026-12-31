#!/usr/bin/env bash
set -euo pipefail

IMAGE="${OPENKIT_APP_IMAGE:-openkit/app:dev}"
CONTAINER_NAME="${OPENKIT_APP_SMOKE_CONTAINER:-openkit-app-persistence-smoke-$$}"
WORKSPACE_NAME="${OPENKIT_APP_SMOKE_WORKSPACE:-OpenKit app persistence smoke $$}"
BASE_URL="http://127.0.0.1:8080"
DATA_ROOT_CREATED="0"
DATA_ROOT_SEED="0"
CHECK_FAILURES=0

path_present() {
  local target="$1"
  [[ -e "${target}" || -L "${target}" ]]
}

if [[ -n "${OPENKIT_APP_SMOKE_DATA_ROOT:-}" ]]; then
  DATA_ROOT="${OPENKIT_APP_SMOKE_DATA_ROOT}"
  if [[ "${OPENKIT_APP_SMOKE_ASSERT_ONLY:-0}" == "1" ]]; then
    if ! path_present "${DATA_ROOT}" || [[ -L "${DATA_ROOT}" || ! -d "${DATA_ROOT}" ]]; then
      echo "Refusing OPENKIT_APP_SMOKE_DATA_ROOT ${DATA_ROOT}: assertion-only smoke requires an existing real directory and will not write through a link or a non-directory." >&2
      exit 1
    fi
  elif path_present "${DATA_ROOT}"; then
    echo "Refusing OPENKIT_APP_SMOKE_DATA_ROOT ${DATA_ROOT}: mutating persistence smoke requires a new disposable fixture and will not mount or write an existing path or link." >&2
    exit 1
  else
    mkdir -p "${DATA_ROOT}"
    DATA_ROOT_SEED="1"
  fi
else
  DATA_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/openkit-app-data.XXXXXX")"
  DATA_ROOT_CREATED="1"
  DATA_ROOT_SEED="1"
fi

require_command() {
  local command_name="$1"

  if ! command -v "${command_name}" >/dev/null 2>&1; then
    echo "Required command not found: ${command_name}" >&2
    exit 127
  fi
}

cleanup() {
  docker rm -f "${CONTAINER_NAME}" >/dev/null 2>&1 || true

  if [[ "${DATA_ROOT_CREATED}" == "1" ]]; then
    rm -rf "${DATA_ROOT}" "${DATA_ROOT}.backups"
  fi
}

# Records one successful smoke assertion.
record_pass() {
  local label="$1"

  echo "PASS ${label}"
}

# Records one failed smoke assertion.
record_failure() {
  local label="$1"
  local message="$2"

  CHECK_FAILURES=$((CHECK_FAILURES + 1))
  echo "FAIL ${label}: ${message}" >&2
}

# Prints the final smoke result and returns a failing status when any assertion failed.
finish_checks() {
  if [[ "${CHECK_FAILURES}" -eq 0 ]]; then
    echo "OpenKit app persistence smoke PASS"
    return 0
  fi

  echo "OpenKit app persistence smoke FAIL (${CHECK_FAILURES} checks failed)" >&2
  return 1
}

# Asserts that a file exists under the mounted data root.
assert_file_exists() {
  local path="$1"
  local label="$2"

  if [[ -f "${path}" ]]; then
    record_pass "${label}"
    return
  fi

  record_failure "${label}" "expected file at ${path}"
}

# Asserts that a directory exists under the mounted data root.
assert_directory_exists() {
  local path="$1"
  local label="$2"

  if [[ -d "${path}" ]]; then
    record_pass "${label}"
    return
  fi

  record_failure "${label}" "expected directory at ${path}"
}

# Asserts that at least one persisted file exists below a directory.
assert_any_file_under() {
  local path="$1"
  local label="$2"
  local match

  if [[ ! -d "${path}" ]]; then
    record_failure "${label}" "expected directory at ${path}"
    return
  fi

  match="$(find "${path}" -type f -print -quit 2>/dev/null || true)"
  if [[ -n "${match}" ]]; then
    record_pass "${label}"
    return
  fi

  record_failure "${label}" "expected at least one persisted file below ${path}"
}

# Writes smoke-owned durable markers into canonical runtime and log folders.
write_persistence_markers() {
  local data_root="$1"
  local workspace_id="$2"
  local workspace_root="${data_root}/workspaces/${workspace_id}"

  mkdir -p \
    "${data_root}/server/runtime/agents/openkit-app-smoke/resolved" \
    "${data_root}/server/logs" \
    "${workspace_root}/logs"

  printf '{ "agentId": "openkit-app-smoke" }\n' > \
    "${data_root}/server/runtime/agents/openkit-app-smoke/resolved/latest.json"
  printf 'openkit app smoke server log\n' > \
    "${data_root}/server/logs/app-persistence-smoke.log"
  printf 'openkit app smoke workspace log\n' > \
    "${workspace_root}/logs/app-persistence-smoke.log"
}

# Seeds Boot only for a smoke-created temporary data root.
seed_boot_config() {
  local data_root="$1"
  local config_path="${data_root}/config/boot.jsonc"

  if [[ "${DATA_ROOT_SEED}" != "1" ]]; then
    return
  fi

  if [[ -e "${config_path}" || -L "${config_path}" || -e "${data_root}/config/server.jsonc" || -L "${data_root}/config/server.jsonc" ]]; then
    echo "Refusing to seed ${data_root}: configuration is already present on the smoke fixture." >&2
    exit 1
  fi

  mkdir -p "${data_root}/config"

  cat >"${config_path}" <<'JSON'
{
  "schemaVersion": 1,
  "mode": "local"
}
JSON
}

# Verifies the mounted target data-root layout and persistence markers for one User and the selected
# Workspace database, whose path is relative to the data root.
assert_data_root_layout() {
  local data_root="$1"
  local workspace_id="$2"
  local workspace_root="${data_root}/workspaces/${workspace_id}"
  local local_user_id="$3"
  local workspace_db="$4"

  assert_file_exists "${data_root}/server/db/core.sqlite" "data-root server/db/core.sqlite"
  assert_file_exists "${data_root}/config/boot.jsonc" "data-root config/boot.jsonc"
  assert_directory_exists "${data_root}/config/providers" "data-root config/providers"
  assert_directory_exists "${data_root}/config/agents" "data-root config/agents"
  assert_directory_exists "${data_root}/server/files" "data-root server/files"
  assert_directory_exists "${data_root}/server/db" "data-root server/db"
  assert_directory_exists "${data_root}/server/evidence" "data-root server/evidence"
  assert_directory_exists "${data_root}/server/exports" "data-root server/exports"
  assert_directory_exists "${data_root}/server/logs" "data-root server/logs"
  assert_directory_exists "${data_root}/server/runtime" "data-root server/runtime"
  assert_directory_exists "${data_root}/server/runtime/config" "data-root server/runtime/config"
  assert_directory_exists "${data_root}/server/runtime/agents" "data-root server/runtime/agents"
  assert_directory_exists "${data_root}/server/runtime/sessions" "data-root server/runtime/sessions"
  assert_directory_exists "${data_root}/server/migrations" "data-root server/migrations"
  assert_directory_exists "${data_root}/server/vendor" "data-root server/vendor"
  assert_directory_exists "${data_root}/server/vendor/models.dev" "data-root server/vendor/models.dev"
  assert_directory_exists "${data_root}/users/${local_user_id}" "data-root users/${local_user_id}"
  assert_directory_exists "${data_root}/users/${local_user_id}/files" "data-root users/${local_user_id}/files"
  assert_directory_exists "${data_root}/users/${local_user_id}/data" "data-root users/${local_user_id}/data"
  assert_directory_exists "${data_root}/users/${local_user_id}/db" "data-root users/${local_user_id}/db"
  assert_directory_exists "${data_root}/users/${local_user_id}/logs" "data-root users/${local_user_id}/logs"
  assert_directory_exists "${data_root}/users/${local_user_id}/config" "data-root users/${local_user_id}/config"
  assert_directory_exists "${data_root}/workspaces" "data-root workspaces"
  assert_directory_exists "${workspace_root}" "data-root workspaces/${workspace_id}"
  assert_directory_exists "${workspace_root}/config" "data-root workspaces/${workspace_id}/config"
  if [[ "${workspace_db}" == "workspaces/${workspace_id}/db/"* ]]; then
    assert_file_exists "${data_root}/${workspace_db}" "mounted file ${workspace_db}"
  else
    record_failure "mounted file ${workspace_db}" "expected a database of Workspace ${workspace_id}"
  fi
  assert_directory_exists "${workspace_root}/files" "data-root workspaces/${workspace_id}/files"
  assert_directory_exists "${workspace_root}/data" "data-root workspaces/${workspace_id}/data"
  assert_directory_exists "${workspace_root}/db" "data-root workspaces/${workspace_id}/db"
  assert_directory_exists "${workspace_root}/logs" "data-root workspaces/${workspace_id}/logs"
  assert_directory_exists "${workspace_root}/artifacts" "data-root workspaces/${workspace_id}/artifacts"
  assert_directory_exists "${workspace_root}/knowledge" "data-root workspaces/${workspace_id}/knowledge"
  assert_directory_exists "${workspace_root}/sources" "data-root workspaces/${workspace_id}/sources"
  assert_directory_exists "${workspace_root}/threads" "data-root workspaces/${workspace_id}/threads"
  assert_directory_exists "${workspace_root}/runtime" "data-root workspaces/${workspace_id}/runtime"
  assert_directory_exists "${workspace_root}/reviews" "data-root workspaces/${workspace_id}/reviews"
  assert_directory_exists "${workspace_root}/evidence" "data-root workspaces/${workspace_id}/evidence"
  assert_directory_exists "${workspace_root}/indexes" "data-root workspaces/${workspace_id}/indexes"
  assert_any_file_under "${data_root}/server/runtime/agents" "data-root agent resolved snapshot"
  assert_any_file_under "${data_root}/server/logs" "data-root server log"
  assert_any_file_under "${workspace_root}/logs" "data-root workspace log"
}

start_container() {
  docker rm -f "${CONTAINER_NAME}" >/dev/null 2>&1 || true
  mkdir -p "${DATA_ROOT}.backups"
  chmod 700 "${DATA_ROOT}.backups"
  docker run \
    --detach \
    --name "${CONTAINER_NAME}" \
    --volume "${DATA_ROOT}:/data/openkit" \
    --volume "${DATA_ROOT}.backups:/data/openkit.backups" \
    --env OPENKIT_CORE_MODE=local \
    "${IMAGE}" >/dev/null
}

wait_for_url() {
  local url="$1"

  for attempt in $(seq 1 60); do
    if app_request "${url}" >/dev/null 2>&1; then
      return 0
    fi

    if ! docker ps --format '{{.Names}}' | grep -Fx "${CONTAINER_NAME}" >/dev/null; then
      echo "Container exited before ${url} became reachable." >&2
      docker logs "${CONTAINER_NAME}" >&2 || true
      return 1
    fi

    if [[ "${attempt}" -eq 60 ]]; then
      echo "Timed out waiting for ${url}." >&2
      docker logs "${CONTAINER_NAME}" >&2 || true
      return 1
    fi

    sleep 1
  done
}

# Send requests from container loopback, including when the App runs in local mode.
app_request() {
  docker exec "${CONTAINER_NAME}" node -e 'const [url,body,requestId]=process.argv.slice(1); fetch(url,{signal:AbortSignal.timeout(5000),...(body===undefined?{}:{method:"POST",headers:{"content-type":"application/json",...(requestId?{"x-openkit-request-id":requestId}:{})},body})}).then(async r=>{if(!r.ok) throw Error(); process.stdout.write(await r.text())}).catch(()=>process.exit(1))' "$@"
}

create_workspace() {
  local payload

  payload="$(
    WORKSPACE_NAME="${WORKSPACE_NAME}" node -e \
      'process.stdout.write(JSON.stringify({ name: process.env.WORKSPACE_NAME }));'
  )"

  app_request "${BASE_URL}/api/app/operations/workspace.create" "${payload}" \
    "$(node -e 'process.stdout.write(crypto.randomUUID())')"
}

read_workspace_id() {
  node -e "const data = JSON.parse(process.argv[1]); if (!data.id) process.exit(1); process.stdout.write(data.id);" "$1"
}

# Prints one fact about the Workspace from an answer of Core, and fails when the answer lacks it.
read_fact() {
  node -e '
    const [fact, text, workspaceId] = process.argv.slice(1);
    const answer = JSON.parse(text);
    const only = (found) => (found.length === 1 ? found[0] : undefined);
    const facts = {
      user: () => (answer.workspace?.workspaceId === workspaceId ? answer.userId : undefined),
      workspace: () => {
        const item = only(answer.items.filter((item) => item.workspace.id === workspaceId));
        const kept = [
          item?.workspace.id,
          item?.workspace.name,
          item?.ownerUserId,
          item?.registryRevision,
        ];
        return kept.includes(undefined) ? undefined : JSON.stringify(kept);
      },
      database: () => {
        const report = only(answer.workspaces.filter((item) => item.workspaceId === workspaceId));
        return report?.workspaceDb.exists === true ? report.workspaceDb.path : undefined;
      },
    };
    const value = facts[fact]();
    if (!value) process.exit(1);
    process.stdout.write(value);
  ' "$@" 2>/dev/null
}

# Asks the serving Core for the User, the Workspace record and the selected Workspace database.
# The layout report names generation 1 for a Workspace that is not recorded, so caller.read has to
# admit the Workspace as well.
observe_core() {
  local workspace_id="$1"
  local moment="$2"
  local operations="${BASE_URL}/api/app/operations"
  local answer

  observed_user="" observed_workspace="" observed_database=""

  if answer="$(app_request "${operations}/caller.read" "{\"workspaceId\":\"${workspace_id}\"}")" \
    && observed_user="$(read_fact user "${answer}" "${workspace_id}")"; then
    record_pass "User ${moment}"
  else
    record_failure "User ${moment}" "caller.read did not admit the User to Workspace ${workspace_id}"
  fi

  if answer="$(app_request "${operations}/workspace.list" '{}')" \
    && observed_workspace="$(read_fact workspace "${answer}" "${workspace_id}")"; then
    record_pass "Workspace record ${moment}"
  else
    record_failure "Workspace record ${moment}" "workspace.list did not return Workspace ${workspace_id}"
  fi

  if answer="$(app_request "${operations}/storage.layout-report" '{}')" \
    && observed_database="$(read_fact database "${answer}" "${workspace_id}")"; then
    record_pass "selected database ${moment}"
  else
    record_failure "selected database ${moment}" "storage.layout-report did not name an existing database"
  fi
}

# Asserts that Core gives the same answer after the restart.
assert_unchanged() {
  local label="$1"
  local before="$2"
  local after="$3"

  if [[ -n "${before}" && "${before}" == "${after}" ]]; then
    record_pass "${label} unchanged across restart"
  else
    record_failure "${label} unchanged across restart" "expected ${before:-an answer}, got ${after:-none}"
  fi
}

if [[ "${OPENKIT_APP_SMOKE_ASSERT_ONLY:-0}" == "1" ]]; then
  # No Core serves here, so the caller names what the layout has to hold.
  for input in OPENKIT_APP_SMOKE_WORKSPACE_ID OPENKIT_APP_SMOKE_USER_ID OPENKIT_APP_SMOKE_WORKSPACE_DB; do
    if [[ -z "${!input:-}" ]]; then
      echo "Refusing assertion-only smoke: ${input} is required." >&2
      exit 1
    fi
  done
  assert_data_root_layout "${DATA_ROOT}" "${OPENKIT_APP_SMOKE_WORKSPACE_ID}" \
    "${OPENKIT_APP_SMOKE_USER_ID}" "${OPENKIT_APP_SMOKE_WORKSPACE_DB}"
  finish_checks
  exit $?
fi

trap cleanup EXIT

require_command docker
require_command node

docker image inspect "${IMAGE}" >/dev/null

seed_boot_config "${DATA_ROOT}"
start_container
wait_for_url "${BASE_URL}/api/health"

root_html="$(app_request "${BASE_URL}/")"
if [[ "${root_html}" != *"<html"* ]]; then
  record_failure "http spa root" "expected HTML from ${BASE_URL}/"
else
  record_pass "http spa root"
fi

workspace_response="$(create_workspace)"
workspace_id="$(read_workspace_id "${workspace_response}")"
record_pass "api workspace created"

observe_core "${workspace_id}" "before restart"
user_before="${observed_user}"
workspace_before="${observed_workspace}"
database_before="${observed_database}"

write_persistence_markers "${DATA_ROOT}" "${workspace_id}"
assert_data_root_layout "${DATA_ROOT}" "${workspace_id}" "${user_before}" "${database_before}"

docker rm -f "${CONTAINER_NAME}" >/dev/null

start_container
wait_for_url "${BASE_URL}/api/health"

observe_core "${workspace_id}" "after restart"
assert_unchanged "User" "${user_before}" "${observed_user}"
assert_unchanged "Workspace record" "${workspace_before}" "${observed_workspace}"
assert_unchanged "selected database" "${database_before}" "${observed_database}"

assert_data_root_layout "${DATA_ROOT}" "${workspace_id}" "${observed_user}" "${observed_database}"

finish_checks
