---
status: Accepted
id: direct_task_worker_decision_subject
date: "2026-12-25"
level: L1
decider: Primary of Track T6 and Format Seat of CLEAN-BASE-1222
ruling: "T6 primary (416e6323) and format seat (28e5fe96) approval of gh-908 on 2026-12-25"
discussion: "Review of temp/conv-r0b/clean-base-1222/design-gh-908-direct-task-subject-1225.md"
supersedes: none
---
# Record the Worker Agent as decision principal for direct and Goal Tasks

## Question

How should Worker mediation paths (`mcp.call-tool` and `vault.binding-deliver`) record the acting Worker Agent and the responsible person, evaluate Goal-Task secret delivery, keep existing human-scoped observers and open approvals working across the update, and expose one shared Turn decision subject function?

## Options

- Keep `principal: { kind: 'human', id: userId }` with `onBehalfOf: null` on Worker mediation proposals and pass the Agent only in `restrictingPrincipals`. Rejected. That disagrees with `docs/core/policy.md` Subject and makes `PermissionDecision` records attribute Worker acts to the human as principal.
- Bind a new `policyProposalDigest` field onto Worker Tool `pending_requests` rows and refuse pre-update open approvals with HTTP 409. Rejected. Worker Tool approvals do not store `policyProposalDigest` today, already hold the Agent, responsible human, server, Tool, exact arguments digest, and package snapshot, and are re-evaluated against current Policy right before execution (`A-POL-104`).
- Record `principal: { kind: 'agent', id: agentId }`, `actor: { kind: 'agent', id: agentId, responsibleUserId }`, and `onBehalfOf: userId` for direct Tasks (or `onBehalfOf: null` for Goal Tasks), evaluate Goal-Task `vault.binding-deliver` inside the Goal envelope, match stored `mode: 'observe'` bindings on `subject.responsibleHumanId` for Agent principals, expose `turnDecisionSubject`, and state subjects in `mcp_tool_unobserved` warnings. Chosen.

## Criteria

Engineering Doctrine `D-P4`, `D-P6`, `D-P8`, and `D-P15`; `docs/core/policy.md` Subject, `A-POL-53`, `A-POL-104`, and `A-EVO-18`.

## Choice

1. **Shared Turn decision subject.** `turnDecisionSubject` in `apps/nanocore/src/policy/worker-lineage-authorizer.ts` resolves `{ responsibleHumanId, agentId, credential, subject, restrictingPrincipals }` strictly from the loaded Core authority snapshot (throwing typed 503 when the snapshot or a queried fact is absent and returning `null` when the user, Agent, or initiating credential is missing or unusable). Both `goalTask` and `isAgentCurrent` are required inputs so callers cannot omit Goal or Agent verification. It never reads Policy or Workspace membership.
2. **Canonical Worker mediation subject and direct-Task baseline.** Direct Tasks carry `principal: { kind: 'agent', id: agentId }` and `onBehalfOf: userId`; Goal Tasks carry `principal: { kind: 'agent', id: agentId }` and `onBehalfOf: null`; both pass `restrictingPrincipals` for the responsible human and verified Token issuers. `compilePolicyGraph` grants human membership baseline associations to a verified direct-Task `worker-package` subject (`onBehalfOf === facts.userId` and non-null `process`), keeping uninitiated Agents (`onBehalfOf: null` outside a Goal envelope) denied, while applying Workspace prohibitions targeting the Agent, the responsible human, or the Turn process.
3. **Goal-Task secret delivery inside the Goal envelope.** `openWorkerSecrets` evaluates `vault.binding-deliver` for Goal Tasks through `evaluateGoalTaskAccess` on `vault.use` against the Workspace container (plus Workspace Policy prohibitions on the Agent, human, or Turn) at both initial delivery and secret rotation (`vault.binding-replace`). A Goal Task without `vault.use` and the Workspace container in its approved Goal Plan and Task resources is denied.
4. **Observers, open approvals, and historical records.** Stored `mode: 'observe'` bindings match `subject.responsibleHumanId` when `subject.principal.kind === 'agent'` so existing human-scoped observers keep firing for both direct Tasks and Goal Tasks while Token issuers remain excluded. No protocol schema change, migration, or `policyProposalDigest` change is needed: pre-update `PermissionDecision` rows remain readable unchanged, and open pre-update Worker Tool approvals remain grantable, run once, and are re-judged right before execution with the Agent as principal (`A-POL-104`). Note for readers of history: `PermissionDecision` rows written before this change name the responsible human as `principal` with `onBehalfOf: null` for the same kind of Worker work, while rows written after this change name the Worker Agent as `principal` (with `onBehalfOf: userId` for direct Tasks or `null` for Goal Tasks); this reflects the representation correction rather than a change in the responsible person.
5. **Unobserved MCP Tool warning clarity.** `preparePolicyConfiguration` names the target subjects (`User`, `Agent`, or `Turn`) in `mcp_tool_unobserved` warnings so reviewers see for whom a restrictive future-Tool statement holds.

## Premises

1. `PolicySubjectV1Schema` and `readPermissionDecisionRowV1` already support both historical (`principal: human, onBehalfOf: null`) and canonical (`principal: agent, onBehalfOf: userId | null`) Worker decision subjects without schema changes or data backfill (`A-EVO-18`).
2. `PolicyInterception.decide` already enforces that an Agent with `onBehalfOf: null` is denied unless `finalKernel` proves `inGoalEnvelope: true`.

## Effects

- `apps/nanocore/src/policy/worker-lineage-authorizer.ts` and `apps/nanocore/src/auth/operation-authorizer.ts`: adds `turnDecisionSubject`, loads `serverAdminTokenId` in `selectorForSchedulerAdmission` for session admissions, adds `assertAuthoritySnapshotLoaded` and `readCanonicalUserKind`, and accepts canonical Worker Agent subjects in `nativeWorkerPolicy` and `currentWorkerLineageWorkspaceAuthority`.
- `apps/nanocore/src/policy/workspace-access.ts`: grants direct-Task `worker-package` subjects human membership baseline when `onBehalfOf === facts.userId`, keeps uninitiated Agents denied, and applies Workspace Policy prohibitions to Agent, responsible human, and Turn selectors.
- `apps/nanocore/src/policy/statements.ts` and `apps/nanocore/src/policy/interception.ts`: matches human-scoped `mode: 'observe'` bindings against `subject.responsibleHumanId` for Agent principals on both `scope` and `inputDisclosure` while excluding Token issuers.
- `apps/nanocore/src/runtime/worker-tools.ts`, `apps/nanocore/src/runtime/worker-secrets.ts`, and `apps/nanocore/src/vault/workspace-vault-policy.ts`: adopts `turnDecisionSubject`, canonical Worker mediation proposals and `subjectSummary` records, and Goal-envelope evaluation for `vault.binding-deliver` on initial start and rotation.
- `apps/nanocore/src/policy/configuration.ts`: includes subject qualification in `mcp_tool_unobserved` warnings.

## Reasoning

Aligning live Worker mediation with `docs/core/policy.md` Subject lets Agent-scoped restrictions target individual Agents without conflating them with the initiating person, ensures Goal-Task secret delivery stays strictly within the approved Goal envelope across initial delivery and rotation, and preserves compatibility with historical `PermissionDecision` records, human-scoped observers, and in-flight approvals without adding new stored state.
