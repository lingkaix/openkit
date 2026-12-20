---
status: Accepted
id: u06_configuration_fanout
date: "2026-12-20"
level: L1
decider: SUPERVISOR
ruling: SUP-MTMOD-RULING-1220
discussion: "MODULE-1220 U06 removing configuration fan-out from policy/configuration.ts and config/runtime-config.ts and breaking the goal-domains <-> goal-owner value cycle"
supersedes: none
---
# Separate admitted Policy reading, Goal-domain support check, and pure Workspace config lookup from live configuration modules

## Question

How should worker-reachable Policy, Knowledge, History, Execution, and Supply consumers read an admitted Policy document, check Goal-domain proposal support, or look up a parsed Workspace configuration snapshot without dragging in live Policy preparation, runtime-file reload, OpenKit tool supply, or App Update host transport?

## Options

- Keep `readAdmittedPolicyDocument` in `policy/configuration.ts`, `goalDomainSupportError` in `policy/goal-domains.ts`, and `findWorkspaceConfig` in `config/runtime-config.ts` and rely on tree-shaking. Rejected because importing from those live host modules evaluates live App schemas, runtime-config-files, tool supply, and App Update host transport in Storage Worker bundles and preserves the `goal-domains <-> goal-owner` value cycle.
- Extract `readAdmittedPolicyDocument` to Policy `policy/admitted-document.ts` (P175), `goalDomainSupportError` to Policy `auth/goal-domain-support.ts` (P177), and `findWorkspaceConfig` to Entry `config/workspace-config-lookup.ts` (P176), and retarget all callers directly without re-exports. Chosen.

## Criteria

Engineering doctrine D-P6, D-P8, and D-P11 and AGENTS.md Q-2/Q-3 require Storage Workers to avoid live configuration preparation and transport modules while keeping a single owner per decision, zero new private or wrong-direction baseline keys, and zero growth in closed `policy` module-domain ceilings.

## Choice

1. Move `readAdmittedPolicyDocument` to Policy `apps/nanocore/src/policy/admitted-document.ts` (port `P175`) with narrowed Policy -> Execution reads to `runtime/execution-journal.ts` (`P123`) and `storage/core-journal-codecs.ts` (`P85`, adding `SECURITY_CONTAINMENT_LIMITS`). Retarget all direct callers, including only the import line at `apps/nanocore/src/worker-mcp-routes.test.ts:120` per `SUP-MTMOD-U06-1220`. Derive `PermissionDecisionResult` in `policy/interception.ts` from `RecordProductPermissionDecisionInput['result']` (already imported from `./permission-decisions.js`) so `policy.crossDirectoryImports` stays at or below 59.
2. Move `goalDomainSupportError` to Policy `apps/nanocore/src/auth/goal-domain-support.ts` (port `P177`) with a structural read-port input so `runtime/goal-owner.ts` no longer has a runtime value import from `policy/goal-domains.ts`, breaking the `goal-domains <-> goal-owner <-> goal-task-policy-context` value cycle.
3. Move `findWorkspaceConfig` and `LoadedWorkspaceConfig` to Entry `apps/nanocore/src/config/workspace-config-lookup.ts` (port `P176`) with exact narrowed `{Knowledge, History, Execution, Supply} -> Entry` edges targeting only `config/workspace-config-lookup.ts`.
4. Reconcile the pre-existing prose gap on Database `P74` in `docs/core/module-map.md` to list all twelve JSON exports (`CommandRequestName`, `CommandRequestRecord`, `CommandRequestResponse`, `CommandRequestResponseKind`, `CommandRequestScope`, `ConversationCommandReceiptMetadata`, `commandRequestOwner` alongside the five already listed).

## Premises

Live Policy preparation, runtime-file reload, OpenKit tool supply, and App Update host transport remain on the host in `policy/configuration.ts` and `config/runtime-config.ts`. No runtime behavior, Policy evaluation semantics, or persisted format changes.

## Effects

- `docs/core/module-map.json` and `docs/core/module-map.md`: register `apps/nanocore/src/auth/goal-domain-support.ts` (Policy, `P177`), `apps/nanocore/src/policy/admitted-document.ts` (Policy, `P175`), `apps/nanocore/src/config/workspace-config-lookup.ts` (Entry, `P176`), extend Execution `P85` with `SECURITY_CONTAINMENT_LIMITS`, add exact narrowed `Policy -> Execution` and `{Knowledge, History, Execution, Supply} -> Entry` edges, and reconcile Database `P74` prose.
- `scripts/module-boundary-baseline.json`: shrink removed `privateImports`, `wrongDirection`, and `cycleEdges` allowances.
- `scripts/storage-access-baseline.json`: shrink `policy.exports` if reduced.
- `apps/nanocore/src/policy/README.md`: update ownership locations for `goalDomainSupportError` and `readAdmittedPolicyDocument`.

## Reasoning

Separating the three pure/read-only entry points eliminates the configuration fan-out branches from the Storage Worker module graphs and collapses the `goal-domains <-> goal-owner` cycle without creating duplicate logic or re-export shims.
