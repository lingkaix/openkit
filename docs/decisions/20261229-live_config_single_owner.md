---
status: Accepted
id: live_config_single_owner
date: "2026-12-29"
level: L1
decider: LINE-M
ruling: "SUPERVISOR b90fc6da, LINE-M 5f5e6bad, SUP-LIVE-CONFIG-READ-GENERATION-1229, SUP-LIVE-CONFIG-READ-SET-1229 (af85078e), ENG-DELETE-FIRST-1229, ENG-UNIFIED-MECHANISM-1229"
discussion: "brief-live-config-owners-1229.md, review-live-config-b37420b7-1229.md"
supersedes: none
---

# Keep live Server and User standing configuration on one SQLite owner and guard retired filenames

## Question

How do we prevent live NanoCore production paths from reading, writing, or falling back to retired `server.jsonc` and `user.jsonc` files now that Server and User standing configuration live exclusively in SQLite `config_heads` and `config_revisions`, while deferring dormant legacy-loader teardown to Sprint 11?

## Options

Removing individual failing file readers in User Memory or Server Knowledge without closing `runtime.file-list`, `runtime.file-read`, and `runtime.validate` on clean S2 SQLite roots or without moving live internal consumers (`agent-native-environment`, non-Policy administration) off disk would leave live callers inspecting or mutating retired files. Deleting dormant legacy loaders immediately in RC9 would expand blast radius beyond live callers, whereas omitting a mechanical check would let new live references to `server.jsonc` or `user.jsonc` creep back into production code.

## Criteria

Engineering Doctrine D-P4, D-P6, D-P11, and D-P15; Core anchors A-KNW-21, A-KNW-26, A-PRT-105, and A-STO-43; rules DA-1, DA-2, P-12, Q-7, and S-2.

## Choice

Delete the retired `user-kb-config` File Worker path and live `server.jsonc` / `user.jsonc` Knowledge Base file bindings, resolve User Memory and Server Knowledge identities from SQLite notebook heads and validate standing SQLite `user.preferences/default` and `server.runtime/default` mounts through one shared mount-binding owner (`validateStandingKnowledgeMountsOffMain`) across both first use and reopen, fail closed (`409 legacy_config_retired_on_s2_root`) on `runtime.file-list`, `runtime.file-read`, and `runtime.validate` on clean S2 roots while preserving `409 unconverted_mixed_root` precedence, move live internal consumers onto the Core SQLite standing owner, and extend `scripts/check-workspace-config-files.mjs` in `pnpm check:repo` to block any unlisted production reference to `server.jsonc` or `user.jsonc` outside an explicit 12-module reasoned allowlist with zero grandfathered counts.

## Premises

Server (`server.runtime/default`, `agent/*`, `provider/*`, `gateway/default`, `model-presets/default`) and User (`user.preferences/default`) standing configuration are owned exclusively by SQLite `config_revisions` and `config_heads` on S2 roots. Earlier-release roots carrying `config/server.jsonc` are refused before database open under `docs/decisions/20261228-earlier_release_root_refusal.md`. Dormant legacy file loaders, retired file-service internals, offline Policy file-mode cleanup, and final protocol retirement are deferred to Sprint 11 under `brief-live-config-owners-1229.md`.

## Effects

- `apps/nanocore/src/storage/file-worker-{protocol,client,entry}.ts`, `apps/nanocore/src/knowledge/{user-memory-service,server-knowledge-service}.ts`, and `apps/nanocore/src/config/knowledge-base.ts` delete `user-kb-config` and live file Knowledge Base bindings, enforce pre-DB orphaned-directory refusal before any User DB open across initialization and first-write operations, and validate standing SQLite Knowledge mounts through one shared owner (`validateStandingKnowledgeMountsOffMain`) before first-use identity allocation and on reopen.
- `apps/nanocore/src/config/boot-config.ts` and `apps/nanocore/src/composition/config.ts` refuse `runtime.file-list`, `runtime.file-read`, and `runtime.validate` on clean S2 roots with `409 legacy_config_retired_on_s2_root` while preserving `409 unconverted_mixed_root` precedence and keeping `runtime.schemas`, `runtime.tls-renew`, and `config.*` active.
- `packages/app-api-schemas/src/{runtime-config,administration,config-operations}.ts`, `packages/app-api-schemas/README.md`, `apps/nanocore/src/storage-operations/config.ts`, `apps/nanocore/src/config/{agent-native-environment,config-operation-implementations,configuration-candidate,configuration-apply,README}.ts/.md`, `apps/nanocore/src/administration/configuration-tools.ts`, and `apps/web/src/screens/settings/config-draft.tsx` read and publish through Core SQLite standing operations (`configStorageOperations`) without disk files or legacy `reload()`, bind one reviewed `ConfigReadSet` (`expectedRevision`, `targetGeneration`, and exact resolved dependency heads from `resolveAndValidateDependenciesInTx` with identity and revision or digest metadata only) across `config.{read,validate,apply}` (including exact post-save committed `readSet` on fresh non-removal `config.apply`), `runtime.agent-environment-{read,update}`, `administration.configuration.{read,propose}`, retained non-Policy `ConfigurationCandidateArtifact`s, and ordered publication (`applyTextCore` + `canonicalSingleSemanticInput` retry binding), require `expectedReadSet` on edits to existing `gateway` revisions while preserving creation, removal, matching retry, and unrelated writes, compare caller `readSet` strictly against atomic `currentReadSet` before publishing any candidate, keep earlier revision-only candidates readable while refusing apply with `409 config_read_set_required`, refuse stale revision (`409 config_revision_conflict`), generation or dependency drift (`409 revision_conflict` / `409 config_read_set_conflict`), or newly unavailable dependencies (`409 config_dependency_unavailable`) once inside the committing Core transaction with zero target write or success decision/Audit, and report failed live projection honestly (`reload: 'failed'`, Audit `'failed'`) after storage commits. Generated companions `apps/nanocore/openapi/app-api.openapi.json` and `skills/openkit-ops/scripts/openkit` reflect the additive optional `readSet` / `currentReadSet` / `expectedReadSet` schemas.
- `scripts/check-workspace-config-files.mjs` (tested by `tests/check-workspace-config-files.test.mjs`) enforces an explicit reasoned 12-module allowlist for `server.jsonc` and `user.jsonc` (4 earlier-release marker, template, and refusal modules; 6 Sprint-11-deferred dormant loader, retired-ops, and offline-apply modules; 2 UI and error-copy modules), refuses the deleted submit-time generation substitution symbols (`S2CandidateTarget`, `targetGeneration: currentPrepared.s2Target.targetGeneration`, `targetGeneration: s2.targetGeneration`), and fails `pnpm check:repo` on any unlisted production reference, forbidden symbol, or stale allowlist entry.

## Reasoning

Leaving live User Memory and Server Knowledge bound to `user.jsonc` and `server.jsonc`, leaving legacy file read/validate endpoints open on clean S2 roots, and leaving internal Agent and administration consumers reading disk broke fresh fileless S2 installations and risked dual authority. Deleting the retired file path first, consolidating live callers onto one SQLite owner, and mechanically guarding `server.jsonc` and `user.jsonc` in `pnpm check:repo` prevents reintroduction while keeping Sprint-11 dormant loader removal explicitly bounded.
