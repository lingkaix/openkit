#!/usr/bin/env bash
set -euo pipefail

IMAGE_ID="${1:-}"
IMAGE_TAG="${2:-}"
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

if [[ -z "${IMAGE_ID}" ]]; then
  echo "Usage: scripts/docker/smoke-image.sh <image-id> [tag]" >&2
  exit 2
fi

read_image_field() {
  local field="$1"
  IMAGE_ID="${IMAGE_ID}" FIELD="${field}" node -e '
const fs = require("fs");
const manifest = JSON.parse(fs.readFileSync("containers/images.json", "utf8"));
const image = manifest.images.find((entry) => entry.id === process.env.IMAGE_ID);
if (!image) {
  console.error(`Unknown container image: ${process.env.IMAGE_ID}`);
  process.exit(2);
}
const value = image[process.env.FIELD];
if (!value) {
  console.error(`Image ${image.id} does not define ${process.env.FIELD}`);
  process.exit(2);
}
process.stdout.write(String(value));
'
}

cd "${REPO_ROOT}"

if [[ -n "${IMAGE_TAG}" ]]; then
  tag="${IMAGE_TAG}"
elif [[ "${IMAGE_ID}" == "test-env" ]]; then
  tag="$(node scripts/docker/test-image-tag.mjs)"
else
  tag="$(read_image_field localTag)"
fi
smoke_command="$(read_image_field smokeCommand)"

if [[ "${IMAGE_ID}" == "test-env" ]]; then
  expected_build_input_digest="$(node scripts/docker/test-image-tag.mjs --digest)"
  actual_build_input_digest="$(
    docker image inspect \
      --format '{{ index .Config.Labels "org.openkit.test-env.build-input-digest" }}' \
      "${tag}" 2>/dev/null || true
  )"
  if [[ "${actual_build_input_digest}" != "${expected_build_input_digest}" ]]; then
    echo "Test execution image ${tag} has an invalid build-input digest label." >&2
    exit 1
  fi
fi

# Candidate-only: write the current substage on fd 3 before the command. Standalone callers keep inherited descriptors.
candidate_stage=0
if [[ "${OPENKIT_CANDIDATE_SMOKE_STAGE:-}" == "1" ]]; then
  candidate_stage=1
fi

report_stage() {
  if [[ "${candidate_stage}" -eq 1 ]]; then
    printf '%s\n' "$1" >&3
  fi
}

run_smoke_child() {
  if [[ "${candidate_stage}" -eq 1 ]]; then
    "$@" 3>&-
  else
    "$@"
  fi
}

fail_stage() {
  exit "$2"
}

# Worker packaging checks exercise only local tools and synthetic loopback services.
docker_run_args=(run --rm)
if [[ "$(read_image_field kind)" == "worker" ]]; then
  docker_run_args+=(--network=none)
  report_stage worker-seed
  run_smoke_child bash scripts/docker/check-worker-seed.sh "${tag}" || fail_stage worker-seed "$?"
fi
report_stage installed-smoke
run_smoke_child docker "${docker_run_args[@]}" "${tag}" "${smoke_command}" || fail_stage installed-smoke "$?"

if [[ "${IMAGE_ID}" == "worker-common" ]]; then
  derived_tag="openkit/worker-common-derived-smoke:$$"
  derived_dir="$(mktemp -d "${TMPDIR:-/tmp}/openkit-worker-common-derived.XXXXXX")"
  derived_built=0

  cleanup_derived() {
    if [[ "${derived_built}" -eq 1 ]]; then
      if [[ "${candidate_stage}" -eq 1 ]]; then
        docker image rm -f "${derived_tag}" >/dev/null 2>&1 3>&- || true
      else
        docker image rm -f "${derived_tag}" >/dev/null 2>&1 || true
      fi
    fi
    rm -rf "${derived_dir}"
  }
  trap cleanup_derived EXIT

  cat >"${derived_dir}/Dockerfile" <<EOF
FROM ${tag}
USER root
RUN printf '%s\\n' '#!/bin/sh' 'printf "%s\\n" "openkit-derived-probe"' > /usr/local/bin/openkit-derived-probe \\
  && chmod 0755 /usr/local/bin/openkit-derived-probe
USER sandbox
EOF

  run_smoke_child docker build --network=none -t "${derived_tag}" "${derived_dir}" || fail_stage installed-smoke "$?"
  derived_built=1
  run_smoke_child docker run --rm --network=none "${derived_tag}" bash -c 'openkit-worker-common-smoke && command -v openkit-derived-probe >/dev/null && test "$(openkit-derived-probe)" = "openkit-derived-probe"' || fail_stage installed-smoke "$?"
fi
