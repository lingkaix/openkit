---
status: Accepted
id: base_images_move_to_debian_13
date: "2026-12-25"
level: L1
decider: T5 primary 922239df
ruling: "SUPERVISOR yes on 2026-12-25 for unit images-debian13-1225 (S-1 cleared by 6fea68ab, S-10 confirmed by a7ef53db)"
discussion: "unit images-debian13-1225"
supersedes: none
---

# Base images move from Debian 12 to Debian 13

## Question

The Knowledge notebook format uses `git init --object-format=sha256 --ref-format=reftable`, which requires Git 2.45 or newer. All four container images (`app`, `test-env`, `worker-common`, and `worker-runtimes`) stand on Debian 12 (`bookworm`), which ships Git 2.39.5, and `docs/decisions/20261224-candidates_of_0_2_0_are_published.md` kept the base images on Debian 12 for earlier v0.2.0 candidates. Which images should move to Debian 13 (`trixie`, Git 2.47.3), and how are tool changes and security findings handled?

## Options

- Keep all images on Debian 12 and compile or install a separate Git binary in `app` and `test-env`. Rejected. Maintaining a custom Git build adds a new supply-chain pin and leaves every image on Debian 12 with higher base-package critical findings.
- Move only `app` and `test-env` to Debian 13 and relax root `AGENTS.md` TC-3 so `test-env` and `worker-common` no longer share one Node digest. Rejected. Splitting the OS base weakens TC-3, makes `test-env` test a different OS and glibc than Worker images ship, and forces maintaining two Debian releases in parallel.
- Move all four images (`app`, `test-env`, `worker-common`, and `worker-runtimes`) together to the digest-pinned `node:26.13.1-trixie-slim` multi-platform index while keeping Node, pnpm, Python, and Rust versions unchanged. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6, D-P11, D-P13, and D-P15; root `AGENTS.md` TC-3 and TC-4.

## Choice

All four images (`app`, `test-env`, `worker-common`, and `worker-runtimes`) move together to `node:26.13.1-trixie-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5` (`linux/amd64` and `linux/arm64`), replacing the "Base images. They stay on Debian 12" clause of `docs/decisions/20261224-candidates_of_0_2_0_are_published.md`. Node (`26.13.1`), pnpm (`10.34.9`), Python (`3.14.6` via `uv`), and Rust (`1.100.0`) do not change in this move so any regression has one cause.

What changes for people:

- Product runtimes (`node`, `pnpm`, `uv`-managed Python `3.14.6`, `gh`, `mise`, Codex, Pi, OpenCode, DeepSeek, and Caddy) keep their exact versions.
- System tools in the Worker images upgrade with Debian 13: `glibc` 2.36 to 2.41, `gcc`/`g++` 12 to 14 (which rejects some legacy C constructs that GCC 12 only warned about), `git` 2.39.5 to 2.47.3, OpenSSH 9.2 to 10.0 (which removes DSA `ssh-dss` keys), `openssl` 3.0 to 3.5, `curl` 7.88 to 8.14, and `bind9-dnsutils` replacing the removed `dnsutils` transitional package. Custom images derived from `worker-common` that install Debian packages must use Debian 13 package names (`bind9-dnsutils` and `t64` library names), and native binaries compiled inside a Debian 13 Sandbox may not run if rolled back to a Debian 12 Worker image.
- NanoHost continues to build natively on `ubuntu-24.04` and `ubuntu-24.04-arm` outside `test-env`, so its host glibc requirement does not change.

Security finding tracking:

- Moving to Debian 13 lowers Debian critical findings across all four images with zero known-exploited findings (`K=0`). Two new Debian 13 critical findings without an upstream Debian fix appear in release images: `curl` `CVE-2026-9079` (`app`, `worker-common`, `worker-runtimes`) and `tiff` `CVE-2026-52490` (`app`).
- These findings follow the existing release-candidate tracking rule: each candidate is scanned again, every finding with an upstream fix is upgraded rather than carried forward, and the strict `#850`-class expiry predicate in `scripts/security-findings.mjs` now applies to every `pkg:deb/debian/` package rather than only Debian 12. Remaining unfixed critical findings require engineer review before the final `v0.2.0` release.

## Premises

- Knowledge notebooks require Git 2.45 or newer for `--object-format=sha256 --ref-format=reftable`.
- `node:26.13.1-trixie-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5` was published on 2026-11-24 (older than 3 days) and carries both `linux/amd64` and `linux/arm64` manifests at the same Node 26.13.1 revision.

## Effects

- Replaces the "Base images. They stay on Debian 12" clause of `docs/decisions/20261224-candidates_of_0_2_0_are_published.md` without editing that historical record.
- `containers/images.json`, `containers/app/Dockerfile`, `containers/test-env/Dockerfile`, and `containers/workers/Dockerfile`: pin `node:26.13.1-trixie-slim` by multi-platform digest; `containers/workers/Dockerfile` replaces `dnsutils` with `bind9-dnsutils`.
- `containers/app/smoke.sh` and `containers/test-env/smoke.sh`: verify `git init --object-format=sha256 --ref-format=reftable` (and `ffmpeg` in `app`).
- `scripts/native-client-tools.json` and `tests/native-client-tools.test.mjs`: pin the Debian 13 `docker-ce-cli` (`29.7.2`) and `openssh-client` (`10.0p1`) packages for `test-env`.
- `scripts/security-findings.mjs` and `tests/security-findings.test.mjs`: apply the strict Debian `#850`-class acceptance expiry check to every `pkg:deb/debian/` package regardless of distro qualifier.
- `tests/test-execution-environment.test.mjs`: enforce the `trixie-slim` worker-common/test-env Node digest mirror under TC-3.
- `docs/cookbooks/docker-app.md` and `docs/toolchain.md`: record the Debian 13 base tag and the Git 2.45+ requirement for developer machines.

## Reasoning

Moving all four images together delivers Git 2.47.3 for Knowledge notebooks, reduces Debian critical and total findings across every image, preserves TC-3 without weakening the test-to-product runtime mirror, and keeps the change isolated from Node, pnpm, and Rust version upgrades.
