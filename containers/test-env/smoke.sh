#!/usr/bin/env bash
set -euo pipefail

print_required_version() {
  local name="$1"
  shift

  printf '%s: ' "$name"
  "$@"
}

# Every tool checked here is one a repository gate executes, and none is
# optional: an absent tool is a broken test execution environment rather than a
# degraded convenience. A tool that no gate runs does not belong in the image
# and therefore does not belong in this smoke. rustc/cargo/clippy/rustfmt are
# required for NanoHost Cargo gates inside the image.
print_required_version "node" node --version
print_required_version "pnpm" pnpm --version
print_required_version "zizmor" zizmor --version
print_required_version "actionlint" actionlint -version
print_required_version "osv-scanner" osv-scanner --version
print_required_version "git" git --version
(
  git_smoke="$(mktemp -d "${TMPDIR:-/tmp}/openkit-git-smoke.XXXXXX")"
  trap 'rm -rf "${git_smoke}"' EXIT
  git init -q --object-format=sha256 --ref-format=reftable "${git_smoke}"
  test "$(git -C "${git_smoke}" rev-parse --show-object-format)" = "sha256"
  test "$(git -C "${git_smoke}" rev-parse --show-ref-format)" = "reftable"
)
print_required_version "docker" docker --version
print_required_version "aws" aws --version
print_required_version "kubectl" kubectl version --client --output=json
print_required_version "ssh" ssh -V
print_required_version "openssl" openssl version
for command in ssh-add ssh-agent; do
  command -v "$command" >/dev/null || { echo "Missing native client: $command" >&2; exit 1; }
done
print_required_version "jq" jq --version
print_required_version "python3" python3 --version
print_required_version "rustc" rustc --version
print_required_version "cargo" cargo --version
print_required_version "cargo-auditable" cargo auditable --version
print_required_version "clippy" cargo clippy --version
print_required_version "rustfmt" rustfmt --version
print_required_version "weavon" weavon --version

if command -v Xvfb >/dev/null 2>&1; then
  echo "Xvfb must not be installed in the test execution image" >&2
  exit 1
fi

printf 'chromium-headless-shell: '
headless_shell_install="$(
  find "${PLAYWRIGHT_BROWSERS_PATH}" -maxdepth 1 -name 'chromium_headless_shell-*' -print -quit
)"
if [[ -z "${headless_shell_install}" ]]; then
  echo "missing under ${PLAYWRIGHT_BROWSERS_PATH}" >&2
  exit 1
fi
basename "${headless_shell_install}"

echo "OpenKit test-env image smoke OK"
