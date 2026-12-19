# Testing And Verification

This cookbook is the single operational guide to the repository test matrix, execution environments, verification commands, CI and Git-hook gates, and fixture-ownership routing. Starting from root `AGENTS.md` (R-2, V-7, V-8, V-10) or `docs/toolchain.md`, use this guide to choose the smallest deciding check and run it in the right environment.

This guide does not own binding verification rules (`AGENTS.md` section V), oracle and test-design rules (`docs/roles/test-author.md`), tool version pins (`docs/toolchain.md`), the test-image build recipe (`docs/cookbooks/docker-test-env.md`), or the real-use host manifest (`tests/support/host/AGENTS.md`). Root `package.json` is the sole owner of repository command definitions (TC-2). The pre-reset test-strategy and verification-instruments documents are retired; any historical adapter matrix such as C1–C12 stays in the legacy archive (`legacy-docs-20261205`) while each package's current suites and `README.md` own concrete test coverage.

## You Usually Need Only A Focused Check

Run the narrowest check that decides your change before running broader composites (V-7). Use bare `pnpm` commands with the pinned toolchain already on `PATH` (TC-2); never prefix commands with `mise exec --`.

```bash
pnpm --filter @openkit/nanocore exec vitest run src/storage/core-write-unknown-readback.test.ts
pnpm --filter @openkit/worker-shim exec vitest run src/adapters/codex-fault.test.ts --maxWorkers=1
pnpm run check:repo
```

Run `pnpm verify` (alias of `pnpm run verify:l0-l2`) only when the touched surface, plan, release, or engineer requires the full L0–L2 composite.

## Test Matrix

| Layer | Scope and what it proves | Placement | Root command |
| --- | --- | --- | --- |
| L0 Static and repo gates | Story schema validation, doc model, truth index, schemas, workflows, structure, storage access, security, Biome, operation exposure, convergence ratchet | `any` | `pnpm run check:repo`, `pnpm lint`, `pnpm typecheck`, `pnpm format:check`; focused story schema: `node scripts/validate-story-schema.mjs` |
| L1 Unit | Package and app deterministic unit tests (`vitest`, `node --test`, NanoHost `cargo test`) with TAP skip enforcement | `any` | `pnpm test`, `pnpm run test:unit`, `pnpm run test:ci` |
| L2 Contract conformance, package integration and qualification | Contract conformance suites, scripted in-process producer/consumer seams and deterministic adapter fault matrices (for example `packages/worker-shim/src/adapters/*-fault.test.ts` and `src/qualification/*.test.ts`) | `any` | Focused `pnpm --filter <pkg> exec vitest run ...` or `pnpm run verify:l0-l2` |
| L3 NanoCore E2E and opt-in real runtimes | Deterministic NanoCore E2E (`any`) plus default-off opt-in real-Codex, real-provider, real-subscription, and real-task-mode gates (`host`) | `any` (deterministic) / `host` (opt-in real) | `pnpm run test:e2e:nano`; opt-in host leaves: `pnpm run test:e2e:real-codex`, `pnpm run test:e2e:real-provider`, `pnpm run test:e2e:real-subscription`, `pnpm run test:e2e:real-task-mode` |
| L4 Web E2E | Browser journeys driven by Playwright against built NanoCore and Web | `any` | `pnpm run test:e2e:web` |
| L5 Built-artifact smoke | Built NanoCore health, worker MCP, and Web preview smoke checks | `any` | `pnpm run test:smoke` |
| L6 Stories and persistent live acceptance | Live agentic acceptance of the versioned story artifacts (`tests/stories/`): a real MCP-capable agent executes admitted stories against a live deployment with actor isolation and an independent judge; L6 has no committed runner | live host | No committed command; follows `docs/cookbooks/persistent-live-acceptance.md` and `docs/cookbooks/release.md` |

## Placement And Isolation

Every placed root command passes through `scripts/test-env.sh` once under either `any` or `host` placement (`docs/toolchain.md#test-execution-environment`).

- **`any` placement:** Runs on a developer host by default, in a Worker Agent sandbox, or inside `containers/test-env` (authoritative in CI; see `docs/cookbooks/docker-test-env.md`). An explicit `OPENKIT_TEST_USE_IMAGE=1 pnpm test` run is a labelled second opinion (`OPENKIT_TEST_ENVIRONMENT=image`) and never repairs or replaces a host failure (V-10).
- **`host` placement:** Refuses to run inside `containers/test-env`. Reserved for checks that drive Docker, host namespaces, private systemd fixtures, or local real-runtime CLIs and credentials: `test:e2e:real-codex`, `test:e2e:real-provider`, `test:e2e:real-subscription`, `test:e2e:real-task-mode`, `test:nanohost-installer-live`, `test:nanohost-maintenance-live`, `test:app-image-admin-recovery`, `app:run`, and `init`.
- **Skip contract:** Ordinary deterministic checks never self-skip when a prerequisite is missing; they fail and name `OPENKIT_TEST_ENVIRONMENT` (V-10). `scripts/validate-test-governance.mjs` enforces static skip rules in `check:repo` and validates reported TAP skips in `pnpm test`, `pnpm run test:unit`, and `pnpm run test:ci`. Only file-bound platform declarations (`// openkit-test-platform: posix`, `skipIf`/`runIf`) or pre-declared environment opt-ins for real-runtime/provider gates may skip a case.
- **Temporary directories (`TMPDIR`):** Every Vitest config loads `tests/support/vitest-global-setup.mjs`, which creates a private run directory beneath the caller's `TMPDIR` and cleans it on normal exit. On shared hosts or multi-worktree setups, set `TMPDIR` to a private disk-backed directory **outside any Git worktree** so tests neither exhaust shared `/tmp` inodes nor inherit enclosing Git repository discovery or ambient host state.
- **Scripted versus ambient package suites:** In `@openkit/worker-shim`, deterministic scripted fault suites (`src/adapters/codex-fault.test.ts`, `opencode-fault.test.ts`, `pi-fault.test.ts`, `deepseek-fault.test.ts`) are distinct from ambient native/provider-sensitive suites (`concurrent-sessions`, real Codex/OpenCode/DeepSeek native tests). Run the focused scripted slice with `--maxWorkers=1` when verifying adapter protocol fault handling; do not treat ambient host failures as scripted-suite regressions, and do not claim scripted tests qualify real native runtimes (`packages/worker-shim/README.md`).
- **Build prerequisites for direct runs:** `pnpm build` runs `turbo run build` (including `@openkit/retrieval-kernel`) and checks the administrator CLI without writing it. For a cold CLI check run `pnpm install --frozen-lockfile` followed by `pnpm build:openkit`. For a warm check reuse the install and run `pnpm build:openkit` again. It rebuilds the Node inputs (`@openkit/core-client` and `@openkit/nanocore` with their dependencies) before comparing bytes, without building the Rust Retrieval Kernel sidecar. A direct comparison against old compiled files can miss a schema change. For intended changes run `pnpm bundle:openkit` and commit the generated file alongside its inputs. Direct NanoCore tests that spawn the retrieval sidecar require `@openkit/retrieval-kernel` built (`packages/retrieval-kernel/README.md`); direct root `node --test tests/*.test.mjs` runs require `pnpm install --frozen-lockfile` and `pnpm run build:openkit` first.

## Canonical Commands

Root `package.json` owns every repository command below:

- **Static and governance:** `pnpm run check:repo`, `pnpm lint`, `pnpm typecheck`, `pnpm fmt`, `pnpm format:check`, `pnpm run check:structure`, `pnpm run check:workflows --all`, `pnpm run check:security --staged`, `pnpm run check:convergence`.
- **Tests:** `pnpm test` (workspace Vitest + Cargo tests with skip guard), `pnpm run test:unit` (adds CLI bundle drift check and root Node tests), `pnpm run test:ci` (single-pass CI recipe with coverage and TAP skip enforcement), `pnpm run test:e2e:nano`, `pnpm run test:e2e:web`, `pnpm run test:smoke`.
- **Composites:** `pnpm run verify:l0-l2` (and alias `pnpm verify`), `pnpm run verify:release` (`verify:l0-l2` + `test:e2e:nano` + `test:smoke`), `pnpm run verify:full` (`verify:release` + `test:e2e:web`).
- **Native Rust scopes:** NanoHost tests run through `apps/nanohost` Cargo targets (see `apps/nanohost/README.md` and `docs/cookbooks/openshell-upgrade.md`); Retrieval Kernel builds follow `packages/retrieval-kernel/README.md`.

The ignored Linux test `epoch_runtime::epoch_coordinator::tests::nhc_imp_5o_private_member_resolver_mount_drives_real_dns` is **unqualified**. It needs an authorized isolated root environment with network and mount namespace privileges, bind mounts, loopback configuration and a free `127.0.0.1:53` UDP socket in the private namespace. Ordinary Cargo results give no privileged coverage. See the [NanoHost commands and historical evidence](../../apps/nanohost/README.md#commands).

Record the tested Git revision, command and exit status for `pnpm check:repo`. The final Test Anything Protocol (TAP) counts cover only the last suite. The chain prints its exit status and stops at the first failed command. Credit only checks that ran.

## Git Hooks And CI Gates

- **Git hooks:** `lefthook.yml` is the single canonical hook configuration (`pnpm run hooks:install` or `bash scripts/repo-init.sh`). `pre-commit` runs `lint:staged` and `check:security --staged`; `commit-msg` runs `commitmsg:check`. Commit subject rules live in `CONTRIBUTING.md`.
- **CI:** `.github/workflows/ci.yml` runs lightweight `pr-check` on pull requests (inside a job-local read-only `test-env` image) together with the NanoHost installer fixed-path gate on both Ubuntu runners. Manual `workflow_dispatch` defaults to `pr-check` and otherwise selects one individual gate (`l0-l2`, `nano-core-e2e`, `web-e2e`, `smoke`, `release-gate`, `full`, `registry-admission`). Pushes to `main` run the full candidate gate, including the installer gate. Prerelease tag pushes that trigger this workflow run the installer, L0–L2, NanoCore E2E and smoke gates but skip Web E2E and app-image recovery. For direct stable releases, `direct-release-admission` admits the exact qualified candidate without rerunning the test or installer gates (`docs/cookbooks/release.md`). Every `any` CI job executes inside `containers/test-env`; admitted `host` leaves run in their named non-container jobs.

## Fixture And Test-Support Ownership

One rule applies to every fixture regardless of owner: fixtures use production public paths where practical, stay deterministic, and never silently change production defaults.

Do not duplicate fixture or setup rules across guides; each concern has one owner:

- **Test design, oracle quality, and state-setup rules:** `docs/roles/test-author.md` (TA-1..TA-14). Reach test state through owner operations or shared test-support builders (TA-6); outside an owner's own tests, do not write raw SQL, call private setters, or hand-build durable records or receipts. Fault injection is allowed only after valid setup.
- **NanoCore reusable test fixtures:** `apps/nanocore/src/test-support/README.md` indexes NanoCore's shared fixtures (stock NanoHost peers, store/app/notebook/load helpers) and local build/drain notes without duplicating TA-1..TA-14.
- **Root tests, cross-package helpers, smoke checks, and release-round instruments:** `tests/README.md`.
- **Real-use host fixtures and manifests:** `tests/support/host/AGENTS.md` and `tests/support/host/README.md`.
- **Package-local test helpers and suites:** each app or package's own `README.md` (for example `apps/nanocore/README.md`, `apps/nanohost/README.md`, `packages/worker-shim/README.md`).
