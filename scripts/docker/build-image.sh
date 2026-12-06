#!/usr/bin/env bash
set -euo pipefail

IMAGE_ID="${1:-}"
IMAGE_TAG="${2:-}"
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

if [[ -z "${IMAGE_ID}" ]]; then
  echo "Usage: scripts/docker/build-image.sh <image-id> [tag]" >&2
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

read_optional_image_field() {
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
if (value !== undefined && value !== null && value !== "") {
  process.stdout.write(String(value));
}
'
}

cd "${REPO_ROOT}"

dockerfile="$(read_image_field dockerfile)"
context="$(read_image_field context)"
tag="${IMAGE_TAG:-$(read_image_field localTag)}"
target="$(read_optional_image_field target)"
image_kind="$(read_image_field kind)"
docker_args=(-f "${dockerfile}" -t "${tag}")

if [[ "${image_kind}" == "app" || "${image_kind}" == "worker" ]]; then
  # Only a clean checkout identifies the complete local build context. Explicit
  # release/candidate inputs already name the selected source revision.
  source_commit="${OPENKIT_SOURCE_COMMIT:-}"
  if [[ -z "${source_commit}" ]] && [[ -z "$(git status --porcelain)" ]]; then
    source_commit="$(git rev-parse HEAD)"
  fi
  image_version="${OPENKIT_RELEASE_TAG:-}"
  if [[ -z "${image_version}" && -n "${source_commit}" ]]; then
    image_version="${source_commit}"
  fi
  docker_args+=(
    --build-arg "OPENKIT_SOURCE_COMMIT=${source_commit}"
    --build-arg "OPENKIT_RELEASE_TAG=${OPENKIT_RELEASE_TAG:-}"
    --build-arg "OPENKIT_IMAGE_VERSION=${image_version}"
    --build-arg "OPENKIT_IMAGE_SOURCE=https://github.com/lingkaix/openkit"
  )
fi

if [[ "${IMAGE_ID}" == "test-env" ]]; then
  test_image_build_input_digest="$(node scripts/docker/test-image-tag.mjs --digest)"
  docker_args+=(
    --build-arg "OPENKIT_TEST_IMAGE_BUILD_INPUT_DIGEST=${test_image_build_input_digest}"
  )
fi

if [[ -n "${target}" ]]; then
  docker_args+=(--target "${target}")
fi

docker build "${docker_args[@]}" "${context}"
