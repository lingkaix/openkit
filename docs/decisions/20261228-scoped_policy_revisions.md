---
status: Accepted
id: scoped_policy_revisions
date: "2026-12-28"
level: L2
decider: Engineer
ruling: "ENG-POLICY-ONE-TRUTH-1228 (65ee8ea1), SUP-POLICY-VERSIONED-1228 (365fad4e), ENG-FORMAT-OCP-1228 (00dd828a), LINE-M Sprint C P-7c GO (2026-12-28 04:13Z)"
discussion: "sprint-c-one-truth-1228.md, sprint-c-one-truth-r1-1228.md, sprint-c-publication-interface-1228.md"
supersedes: "legacy:docs/specs/20260628-nanocore_config_identity_contract.md:101,158-164; legacy:docs/specs/20260703-policy_enforcement_mapping.md:354-360"
---

# Scoped immutable Policy revisions under Configuration

## Question

How should Server and Workspace Policy be stored, read, compared, exported, previewed, and published atomically without file-versus-reload split state, persisted-but-inactive outcomes, or a second untyped settings store?

## Options

- Keep Policy inside `config/server.jsonc` and `workspaces/<id>/config/workspace.jsonc` with post-write `runtimeConfig.reload()` and `permission_decisions` admission scans. This preserves file-versus-reload drift, leaves persisted-but-inactive outcomes possible, cannot retain immutable revision history or rollback provenance, and mixes runtime authority with bootstrap files.
- Create a Policy-only standalone store with JSON policy document blobs and a `source_evidence_json` metadata bag. This would duplicate common revision mechanics for future kinds, violate normalized typed SQL storage, and hide authority-bearing fields inside untyped JSON.
- Have Configuration (`apps/nanocore/src/config`) own common scoped revision operations behind an internal typed kind registration while Policy (`apps/nanocore/src/policy`) supplies the sole registered kind backed by normalized Core and Workspace SQLite tables, single-pointer `policy_heads`, typed import provenance columns, and Storage-owned installation Audit freshness.

## Criteria

Engineering Doctrine D-P4, D-P6, D-P8, D-P11, D-P13, D-P15; Policy A-POL-33, A-POL-34, A-POL-35, A-POL-60, A-POL-61, A-POL-81–87, A-POL-104; Protocol A-PRT-101–107; Contract Evolution A-EVO-15–17; Fault Tolerance A-FLT-98.

## Choice

Adopt the Configuration-owned typed kind registration with Policy as the sole registered kind across Server (Core SQLite) and Workspace (Workspace SQLite) scopes, and update `A-POL-33` and `A-POL-34` in `docs/core/policy.md` accordingly.

1. **Common owner with internal typed registration:** `apps/nanocore/src/config/configuration-revisions.ts` (re-exported via `apps/nanocore/src/config/index.ts`) owns head read, revision read, paginated history, revision comparison, JSONC export, dry-run preview, atomic publication, request inspection, initialization, and stopped offline break-glass apply for registered kinds, with zero imports from `apps/nanocore/src/policy/`. Unknown kinds fail closed and never fall through to Policy.
2. **Normalized Policy SQLite tables:** Provisional Core migration `apps/nanocore/drizzle/core/0011_policy_revisions.sql` and Workspace migration `apps/nanocore/drizzle/workspace/0010_policy_revisions.sql` define 13 normalized tables (`policy_heads`, `policy_revisions`, `policy_revision_groups`, `policy_revision_group_members`, `policy_revision_statements`, `policy_revision_statement_subjects`, `policy_revision_statement_actions`, `policy_revision_statement_resources`, `policy_revision_bindings`, `policy_revision_permissions`, `policy_revision_permission_values`, `policy_revision_delegations`, `policy_revision_agent_principals`). `policy_heads` stores only the single mutable head pointer `(scope_kind, scope_id, revision_id)`; timestamps derive from `policy_revisions`. Import provenance uses typed columns (`source_identity`, `source_format`, `source_digest`, `source_reason`, `source_actor_kind`, `source_actor_id`, `source_decision_id`) with no untyped JSON evidence bag. `extensions_json` admits only `{ "schemaVersion": 1 }` (or `NULL`).
3. **Single-transaction publication and review freshness:** Publication validates expected head, complete Policy semantics, current authority, A-POL-33 human approval and confirmation rules, non-lockout, and review-context digest bound to Core `server_settings['storage.installation-audit-id']` plus ordered relevant Workspace generations; writes revision members, permission decision, linked Audit, command receipt, and CAS head advance in one target transaction; and rechecks authority and clock in `beforeCommit`. Whole-deployment restore advances `storage.installation-audit-id` on every restore so earlier reviews stay invalid across repeated restores.
4. **Distinguished initialization, one-time offline upgrade, and retirement of legacy file paths:** `origin = 'shipped-defaults'` is distinct from `origin = 'admitted-import'` (explicit empty Policy). `apps/nanocore/src/policy/policy-upgrade.ts` performs one-time offline a1 conversion with restart verification and legacy `policy.mediation` removal from bootstrap JSONC files. Superseded file-based Policy save/reload paths (`allowPolicyWrite`, `policyWrite`, `policy.mediation` reload diff, `beginPolicyWrite`, `readPolicyWriteEffectOffMain`, replaced-root Policy file overlays in `data-root-restore-endings.ts`, and `POLICY_CATALOG` / `getConfigPolicyCatalog` in `packages/config-schema/src/policy.ts`) are deleted.

## Premises

A-1. Closest repository examples (W-12): Knowledge publication (`apps/nanocore/src/knowledge/`) for single head pointer + immutable versions + `beforeCommit` recheck; offline administrator recovery (`apps/nanocore/src/auth/admin-recovery.ts`) for exclusive Data Root lock + explicit confirmation + durable Audit; and `defineOwnerStorageOperations` (`apps/nanocore/src/storage/core-write-operation-table.ts`) for sealed off-Main storage operations. We adopted all three patterns and rejected duplicating SQLite revision plumbing inside Policy or adding a public generic untyped settings API.

A-2. Public `policy.revision-*` operation registry entries, OpenAPI, CLI bundle, and breaking-list updates remain held for the coordinated registry turn. M6 Tool/History `capability_calls` pairing and remaining Workspace Policy readers outside the Sprint C boundary migrate in their own coordinated cuts.

## Effects

- **Normative Core clauses:** `docs/core/policy.md` (`A-POL-33`, `A-POL-34`) updated; `docs/core/retained-format-register.json` registers the 13 `policy_*` tables, `storage.installation-audit-id`, and provisional migrations.
- **Retired archived rules (R-3 / DM-8):** Retires `legacy:docs/specs/20260628-nanocore_config_identity_contract.md:101,158-164` (file-based Policy reload/save path) and `legacy:docs/specs/20260703-policy_enforcement_mapping.md:354-360` (file-backed Policy persistence and persisted-but-inactive admission split).
- **Schemas and migrations:** `apps/nanocore/drizzle/core/0011_policy_revisions.sql`, `apps/nanocore/drizzle/workspace/0010_policy_revisions.sql`, `apps/nanocore/src/storage/schema/policy-revisions.ts`, `packages/app-api-schemas/src/policy-revisions.ts`, `packages/config-schema/src/policy.ts` (`POLICY_CATALOG` and `getConfigPolicyCatalog` removed; live types preserved).
- **Changed owners and callers:** `apps/nanocore/src/config/{index,configuration-revisions,configuration-candidate,configuration-apply,runtime-config,runtime-config-files,runtime-config-file-ops}.ts`, `apps/nanocore/src/policy/{policy-revision-kind,policy-revision-sql,policy-upgrade,policy-offline-apply,policy-storage,configuration,admitted-document,resource-policy-operations,resource-policy-requests,policy-copy}.ts`, `apps/nanocore/src/storage/{installation-audit,boot-preparation}.ts`, `apps/nanocore/src/storage-operations/policy.ts`, `apps/nanocore/src/auth/{identity-storage,workspace-membership-worker-read}.ts`, `apps/nanocore/src/workspace/data-root-restore-endings.ts`, `apps/nanocore/src/composition/{modules,config,policy}.ts`.
- **Enforcers:** `apps/nanocore/src/config/configuration-revisions.test.ts`, `apps/nanocore/src/storage/policy-revisions.contract.test.ts`, `apps/nanocore/src/storage/workspace-record-families.test.ts`, `apps/nanocore/src/storage/policy-publication-order.test.ts`, `apps/nanocore/src/contract/human-decisions-gate-changes.test.ts`, `apps/nanocore/src/contract/administrator-authority-ends-with-its-credential.test.ts`, and `packages/config-schema/src/*.test.ts`.

## Reasoning

Moving Policy revisions into scope-owned normalized SQLite tables under a Configuration-owned typed registration eliminates the file-versus-reload split, preserves immutable history and rollback semantics with distinct revision IDs over stable content digests, binds review freshness to monotonic installation and Workspace generations across repeated restores, and keeps Policy as the sole authority decider without introducing a Policy import cycle or an untyped generic settings store.
