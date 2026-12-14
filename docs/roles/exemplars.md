---
status: Accepted
---
# Repository Exemplars

One reviewed, current-model repository example per common work type so workers copy good patterns rather than weak local ones.

Use this index under root `AGENTS.md` W-12 whenever repository code or documentation is in scope (`compare-plan`, `build`, or local implementation). Keep repository examples withheld during `derive` units (AGENTS.md P-7a). Each entry names the verified exemplar paths and landing commit, the rules it satisfies, what to copy, and known defects in or near it not to copy.

## Kernel or Storage Mechanism

- **Exemplar**: NanoHost multi-identity enrollment key under one Data Root deployment — `apps/nanocore/drizzle/extensions/nanohost/0000_baseline.sql`, `apps/nanocore/src/storage/schema/nanohost-transport-tokens.ts`, `apps/nanocore/src/auth/nanohost-transport-native.ts`, `apps/nanocore/src/storage/nanohost-enrollment-key.test.ts`, `apps/nanocore/src/auth/nanohost-transport-routes.test.ts`, `docs/core/retained-format-register.json`, and `docs/decisions/20261213-nanohost_enrollment_key.md` (landed in `beb91664b`).
- **Why it is good**: Meets root `AGENTS.md` DA-2, DM-1, P-12, P-13, P-18, and V-9; `docs/roles/builder.md` BU-1 and BU-3; `docs/roles/test-author.md` TA-4 and TA-6; and `apps/nanocore/src/storage/README.md`. Keeps the SQLite baseline, Drizzle schema, single-writer native transaction, retained-format register, decision record, and reopen witnesses aligned in one eight-file change while shrinking `scripts/storage-access-baseline.json` by five entries.
- **Copy this**:
  - Update the SQLite `0000_baseline.sql`, its Drizzle schema mirror, `docs/core/retained-format-register.json`, and the `docs/decisions/` record in the same change.
  - Assert single-writer ownership inside the native entry point (`assertControlProductWriter`) and run parameterized Drizzle queries inside the owning transaction instead of adding a new `sqlite.prepare` allowance.
  - Check exact conflict and reactivation invariants in the owning transaction so an active pair or orphaned token history blocks enrollment without adding a duplicate index.
  - Prove persistence, rollback, and conflict behavior through the public owner helper (`openNanoHostTestOwner`) with an explicit `host.reopen()` check.
- **Do not copy**:
  - Enrolling an already active identity under a different deployment still lets a raw SQLite unique-constraint error escape `INSERT` in `apps/nanocore/src/auth/nanohost-transport-native.ts`; turn expected domain conflicts into typed refusals at the owner boundary (DA-4).
  - Older functions elsewhere in `apps/nanocore/src/auth/nanohost-transport-native.ts` still call `sqlite.prepare(...)`; follow `enrollNanoHostTransportIdentity`'s Drizzle queries for new storage code.

## Core Operation and App API Route

- **Exemplar**: Durable Worker environment preparation acceptance and observation (`worker-environment.prepare` HTTP 202 + `turn.read` preparation projection) — `packages/app-api-schemas/src/worker-environment-operations.ts`, `packages/app-api-schemas/src/worker-environment.ts`, `packages/app-api-schemas/src/turn-operations.ts`, `packages/app-api-schemas/src/worker-environment.test.ts`, `apps/nanocore/src/worker-environments/worker-environment-operation-implementations.ts`, `apps/nanocore/src/worker-environments/worker-environment-preparation.ts`, `apps/nanocore/src/turn-operation-implementations.ts`, `apps/nanocore/openapi/app-api.openapi.json`, `apps/nanocore/src/worker-environments/worker-environment-app.test.ts`, `apps/nanocore/src/storage/worker-environment-receipt-native.test.ts`, `apps/nanocore/src/test-support/preparation-image-peer.ts`, `scripts/operation-stability.json`, `release-notes/v0.2.0-breaking-list.txt`, `docs/core/protocol.md`, `docs/core/module-map.json`, `docs/core/retained-format-register.json`, `apps/nanocore/src/worker-environments/README.md`, and `docs/decisions/20261212-prepare_accepted_observed.md` (landed in `3125c495c` and `600851742`).
- **Why it is good**: Meets root `AGENTS.md` DA-1, DA-2, P-12, P-13, P-18, Q-3, Q-5, and S-5; `docs/roles/builder.md` BU-1 and BU-3; `docs/app-api.md`; `packages/app-api-schemas/README.md`; and `apps/nanocore/src/worker-environments/README.md`. Uses the current NanoHost object exchange revision 5 (`admit`, `readStatus`, and boot reconciliation) without adding a cross-store transaction, keeps operation schemas browser-safe, regenerates OpenAPI and stability tracking together, and shrinks `scripts/module-boundary-baseline.json` via explicit narrow ports (`P74`–`P76`).
- **Copy this**:
  - Declare strict request and response schemas and operation metadata (`stability`, `binding`, `credentials`, `scope`, `target`, `policyOperation`, `mutating`, `successStatus`) once in `packages/app-api-schemas/src/*-operations.ts`.
  - Keep `*-operation-implementations.ts` thin: delegate to the native domain owner and map only known owner refusal classes to `OperationError` without duplicating authorization or persistence logic.
  - Regenerate `apps/nanocore/openapi/app-api.openapi.json` and update `scripts/operation-stability.json` (plus `release-notes/v0.2.0-breaking-list.txt` when a settled digest changes) in the same change.
  - Separate acceptance from long-running Host work by committing the durable receipt first and deriving a deterministic desired-object ID rather than holding an HTTP request open or storing truth in an in-memory map.
  - Cover both schema validation (`packages/app-api-schemas`) and public App route behavior (`apps/nanocore`), including cold-restart reconciliation against the revision-5 object peer (`preparation-image-peer.ts`).
- **Do not copy**:
  - `apps/nanocore/src/worker-environments/worker-environment-app.test.ts` still has a pre-existing raw `INSERT INTO users` fixture setup; use the owner helper `createCanonicalUser` (via `createBetterAuth`) as new tests in the same file do (TA-6).
  - `apps/nanocore/src/worker-environments/README.md` retains unmounted `worker-environment.idle-stop` seam notes; do not add unmounted seams or speculative operation stubs (Q-2, DA-3).
  - `docs/core/protocol.md` exceeds the 40 KB Core aspect limit (67.7 KB), retains ten legacy archive markers (including inside Command Idempotency), and embeds HTTP 202 and wire JSON keys in Core prose; keep Core prose conceptual and place wire details in `packages/app-api-schemas` (DM-4, WR-4, `docs/core/AGENTS.md`).

## Web Surface

- **Exemplar**: Needs-you overview screen and per-Workspace observer store — `apps/web/src/screens/workspace/OverviewScreen.tsx`, `apps/web/src/screens/workspace/data.ts`, and `apps/web/src/screens/workspace/workspace.test.tsx` (reviewed landing `3843f91e8`).
- **Why it is good**: Meets root `AGENTS.md` Q-2, Q-3, and V-9; `docs/roles/builder.md` BU-1 and BU-3; `apps/web/AGENTS.md`; and `apps/web/README.md`. Reads server data exclusively through `@openkit/core-client` and shared TanStack Query option factories, derives the screen from observer snapshots without ref or Zustand server-state copies, models loading, empty, error, denied-read, and disconnected states explicitly, and verifies StrictMode behavior deterministically in Vitest without raw `fetch` or hard-coded design values.
- **Copy this**:
  - Define each server read once as a shared TanStack Query option factory (`humanAttentionQuery`, `workspaceDashboardQuery`) over `client.operations[...]` and reuse it across hooks and multi-Workspace observers (`QueryObserver` / `InfiniteQueryObserver` with `useSyncExternalStore`).
  - Strip cached data on authority denial (`withoutDeniedReadData`) and disable mutations while disconnected rather than keeping stale denied rows actionable.
  - Compose existing React Aria and Spectrum-tokened primitives from `apps/web/src/primitives` and use bridge tokens only; never emit raw hex colors or `--s2-*` variables.
  - Render the screen inside `QueryClientProvider`, `CoreClientProvider`, `MemoryRouter`, and React `StrictMode` in Vitest to verify user-visible states, focus stability across Workspace discovery updates, and denied-read hiding.
- **Do not copy**:
  - `needsYouCount` in `apps/web/src/screens/workspace/OverviewScreen.tsx` was added after `3843f91e8` without an independent P-18 review; do not copy that branch until it is reviewed.
  - `apps/web/src/screens/workspace/OverviewScreen.tsx` (line 74) and `apps/web/src/screens/workspace/data.ts` (line 32) carry undefined local work-package labels (`WP-6`, `board 07`); leave internal tracker labels out of code and docs (WR-7).
  - `apps/web/README.md` has grown into a long chronological appendix with legacy specification markers; keep new local README updates brief and link owners rather than appending prose history (R-4, DM-1).

## Contract Test or Witness

- **Exemplar**: Pi resident S1 admission qualification suite — `packages/worker-shim/src/qualification/pi-admission.qualification.test.ts` and `packages/worker-shim/src/test-support/pi-qualification-host.mjs` (landed in `e1eff8f4c`).
- **Why it is good**: Meets root `AGENTS.md` V-3, V-5, V-8, V-9, V-10, Q-3, and P-18; `docs/roles/test-author.md` TA-1, TA-2, TA-3, TA-4, TA-5, TA-9, TA-10, and TA-12; and `packages/worker-shim/README.md`. Drives the real `createPiResidentAdapter` / `PiResidentBinding` public seam in process against a deterministic scripted host with 25 positive/negative contract pairs, requires no container runtime or live provider, declares its platform predicate, and was independently mutation-verified against planted adapter defects.
- **Copy this**:
  - Declare `// openkit-test-platform: posix` at the top when the check relies on POSIX process semantics, and keep ordinary deterministic checks free of container runtimes and live providers (V-8, V-10, TA-12).
  - Name the contract clause and polarity in each case title (`S1 openSession positive: ...`, `S1 openSession negative: ...`) so every assertion traces directly to its owning contract (V-9, TA-1).
  - Exercise the real public producer seam (`createPiResidentAdapter`) and use a deterministic stand-in only for the external runtime boundary it does not own (TA-4, TA-5).
  - Pair every positive case with a fault-injected negative control that checks real observable side effects (such as verifying the host and descendant PIDs actually exited and no forbidden RPC was issued).
  - Validate that new negative witnesses fail on planted defects before treating the suite as a deciding check (TA-9, TA-10).
- **Do not copy**:
  - `packages/worker-shim/src/qualification/pi-admission.qualification.test.ts` uses the synthetic string `'session-qual'` as `launchId` instead of a canonical `launch_` identifier; use canonical prefixes in new fixtures so readers are not misled about ID formats.
  - `settledStatus` uses a short `delay(200)` negative-wait probe; prefer an explicit synchronization mark or barrier whenever the boundary exposes one.

## Core Documentation Anchor

- **Exemplar**: No exemplar yet. No file under `docs/core/` currently gives each anchor an explicit anchor ID and an enforcer reference as root `AGENTS.md` section DM (layer 2) requires.
- **Non-anchor aspect reference**: Until an anchor-conformant Core file lands, `docs/core/vault.md` (12.6 KB, zero legacy archive markers, matching accepted merge `aa871d501`) is the cleanest non-anchor reference for Core aspect document shape. It meets root `AGENTS.md` DM-1, DM-4, T-1, T-5, and T-6; `docs/roles/writer.md` WR-7, WR-10, and WR-12; `docs/core/README.md`; and `docs/core/AGENTS.md`, but it is not a Core anchor exemplar.
- **Copy this** (for aspect shape only; every new or updated Core anchor must also add an anchor ID and enforcer reference):
  - Give every Core anchor an explicit anchor ID and an enforcer reference (root `AGENTS.md` section DM).
  - State what the aspect owns and what it does not own in the opening paragraphs, and keep the document within 10–40 KB with zero legacy archive markers (`docs/core/AGENTS.md`).
  - Separate conceptual definitions, authority versus projection boundaries, lifecycle and failure semantics, prohibited surfaces, and concise RFC 2119 invariants (`MUST`, `MUST NOT`).
  - Keep wire formats, SQL tables, module ports, and test names in their structured contracts (`docs/core/retained-format-register.json`, `docs/core/module-map.json`, and contract tests) rather than duplicating them in Core prose (DM-4).
  - Keep active Core prose free of decision IDs, release staging labels, and open-question sections (P-12, WR-8, `docs/core/AGENTS.md`).
- **Do not copy**:
  - `docs/core/vault.md` invariants (lines 117–125) are plain `MUST` bullets with neither anchor IDs nor enforcer references, so they do not meet root `AGENTS.md` section DM layer 2.
  - `docs/core/vault.md` still refers once to "The Vault specification" without naming the current structured owners, writes `NanoCore` instead of stack-neutral `Core` in two lifecycle bullets, and names the retired `exposureEndedAt` field; keep new Core prose stack-neutral and free of implementation identifiers (WR-4).

## Operations Cookbook

- **Exemplar**: Test execution image recipe — `docs/cookbooks/docker-test-env.md` (last updated in `633125720`).
- **Why it is good**: Meets root `AGENTS.md` S-1, T-1, T-5, T-6, TC-2, TC-3, V-8, and V-10; `docs/roles/writer.md` WR-7 and WR-10; `docs/cookbooks/README.md`; and `docs/cookbooks/AGENTS.md`. Concise (74 lines), zero legacy archive markers, zero retired terms, bare repository commands without `mise exec --`, clear non-goal warning upfront, and explicit delegation of pinned versions to `docs/toolchain.md` and `containers/test-env/Dockerfile`.
- **Copy this**:
  - State the cookbook's scope, non-goals, and when an operator does not need it in the opening two sections.
  - Use bare commands (`pnpm test`, `scripts/docker/build-image.sh test-env`) and never add `mise exec --` prefixes (TC-2, `docs/cookbooks/AGENTS.md`).
  - Point to `docs/toolchain.md` and the owning Dockerfile or manifest for tool versions instead of repeating version strings in prose (TC-3, DM-1, WR-7).
  - Make safety and verification boundaries explicit: a containerized re-run is labelled separately and never replaces a host failure, and host-only checks never receive a Docker socket inside the image (V-10, S-1).
- **Do not copy**:
  - The Build section enumerates every input file hashed by `scripts/docker/test-image-tag.mjs` in prose, which must be hand-edited whenever an input is added; point to the script as the single source of truth instead (DM-1).
  - Neighboring cookbooks contain legacy archive markers, undefined plan codes, and retired mechanism names; do not carry those into new or edited cookbooks (WR-7, T-5).

## Choosing and Replacing an Exemplar

Keep one exemplar per work type. An exemplar must be on `main`, independently reviewed (AGENTS.md P-18), built on the current architecture (NanoHost object exchange revision 5 and current Core owners), and free of retired mechanisms. Never list a weak placeholder; if no current candidate meets the bar for a work type, record "no exemplar yet" and open a debt item. When a change lands a clearer exemplar for a work type, or deletes or supersedes an existing exemplar's paths, update this index in the same change (AGENTS.md Q-5).
