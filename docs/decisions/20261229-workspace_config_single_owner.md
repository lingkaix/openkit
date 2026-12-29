---
status: Accepted
id: workspace_config_single_owner
date: "2026-12-29"
level: L1
decider: LINE-M
ruling: "SUPERVISOR 0558b033, ENG-POLICY-ONE-TRUTH-1228"
discussion: "brief-workspace-config-one-owner-1229.md"
supersedes: none
---

# Keep Workspace standing configuration on one SQLite owner and guard retired filenames

## Question

How do we prevent live NanoCore production paths from reading, writing, or falling back to retired `workspace.jsonc` and `data-sources.jsonc` files now that Workspace settings and data sources live exclusively in SQLite `config_heads` and `config_revisions`?

## Options

Patching only the failing Notebook creation caller or the failing golden Worker repository attachment caller would leave dead file readers, legacy disk fallbacks, and live Knowledge package file writes across the remaining production modules to fail in later paths. Keeping a grandfathered count baseline would let retired Workspace filenames linger in production code without review.

## Criteria

Engineering Doctrine D-P4, D-P6, D-P11, and D-P15; Core anchors A-KNW-21, A-KNW-26, A-COM-40, A-SUP-13, A-SUP-15, A-SUP-18, A-SUP-19, A-SUP-21, and A-STO-43; rules DA-1, DA-2, P-12, and Q-7.

## Choice

Move every live Workspace settings, repository attachment, and Knowledge mount read and publication path onto the standing SQLite owner (`workspace.settings/default` and `workspace.data-sources/default`), hydrate newly admitted Workspaces directly from SQLite into `RuntimeConfigManager` without disk fallback or error swallowing, project the typed SQLite `workspace.data-sources/default` repository designation consistently into the runtime catalog across live publication, restart, restore, and Turn pinned replay, delete dead legacy Workspace file paths, and enforce an explicit minimal allowlist guard (`scripts/check-workspace-config-files.mjs`) in `pnpm check:repo` with no grandfathered counts.

## Premises

Standing Workspace settings (`workspace.settings/default`) and data sources (`workspace.data-sources/default`) are seeded on Workspace creation and published exclusively through SQLite `config_revisions` and `config_heads`. Earlier-release roots carrying `config/server.jsonc` are already refused before database open under `docs/decisions/20261228-earlier_release_root_refusal.md`. Setup Bundle export and apply (`config/config-bundle.ts`) uses `documents/<kind>/<instanceId>.json` rather than retired `.jsonc` filenames. Only explicit retired-file refusal in `apps/nanocore/src/config/runtime-config-file-ops.ts` needs to name `workspace.jsonc` and `data-sources.jsonc` in production code.

## Effects

- `apps/nanocore/src/config/config-operation-implementations.ts`, `apps/nanocore/src/config/runtime-config.ts`, `apps/nanocore/src/composition/workspace.ts`, `apps/nanocore/src/workspace/workspace-operations.ts`, and `apps/nanocore/src/workspace/workspace-provisioning.ts` hydrate newly admitted Workspace SQLite heads into `RuntimeConfigManager`, remove disk fallback and publication error swallowing, and project SQLite `workspace.data-sources/default` v2 locators and typed `repository` designations consistently into the runtime catalog.
- `apps/nanocore/src/workspace/repository-supply.ts` and `apps/nanocore/src/storage-operations/workspace.ts` read and atomically publish `workspace.data-sources/default` with same-transaction permission decision and durable Audit, installing both the live catalog and committed revision reference so Turn admission and Worker start agree.
- `apps/nanocore/src/config/knowledge-base.ts`, `apps/nanocore/src/knowledge/knowledge-package-service.ts`, and `apps/nanocore/src/storage/file-worker-entry.ts` read and publish Workspace Knowledge mounts through SQLite `workspace.settings/default` and remove dead legacy file-worker handlers (`readWorkspaceConfigFilesSync`, `syncWorkspaceConfigSync`).
- `apps/nanocore/src/storage/workspace-settings-file.ts` and `apps/nanocore/src/policy/policy-upgrade.ts` are deleted as dead retired-file modules, and `apps/nanocore/src/config/runtime-config-file-ops.ts` retains only explicit retired-file refusal for `workspaces/*/workspace.jsonc` and `workspaces/*/data-sources.jsonc`.
- `scripts/check-workspace-config-files.mjs` is wired into `scripts/check-repo.mjs` and tested by `tests/check-workspace-config-files.test.mjs`, blocking either retired filename in any unlisted production module with zero grandfathered counts.

## Reasoning

Having two authorities for Workspace settings and repository selection caused newly created Workspaces to miss `workspace.settings/default` in memory (failing Notebook creation and Channel opening) and caused `workspace.repository-supply` to update only a retired file and live cache without committing a SQLite revision (failing Turn pinned replay on Worker start). Consolidating every live caller onto the SQLite owner and guarding the retired filenames mechanically in `check:repo` prevents reintroduction of any second authority.
