---
status: Accepted
id: permission_decision_evaluated_rules
date: "2026-12-26"
level: L2
decider: ENG-FORMAT-GRANT-020-1224 (QUALITY-LEAD stored-format YES; REVIEW-ACCESS-CONNECT-KNOWLEDGE GPT review)
ruling: "Authorized under ENG-FORMAT-GRANT-020-1224 (SUP-ACCESS-FORMATS-GRANT-1226); format proposal format-access-rules-and-groups-1226.md Part 1 approved with SQL CHECK and strict 64-entry truncation rule"
discussion: "temp/conv-r0b/sprints-rc8/sprint-access.md section 4.1; temp/conv-r0b/sprints-rc8/format-access-rules-and-groups-1226.md"
supersedes: none
---
# Record evaluated Policy statement digests on PermissionDecision rows

## Question

How should Core retain the authored Policy statements that contributed to a `PermissionDecision` so an administrator can compare each rule against the current Server Policy and Workspace Policy (`same`, `changed`, `gone`, or `unknown`), distinguish "no authored rule contributed" from an older record where rules were not recorded, and keep equal statement IDs in Server Policy and Workspace Policy independent without storing statement text or mutating existing rows?

## Options

- Reconstruct statement IDs after the fact from `context_summary_json.kernelTrace` strings and look up their text in the current Policy. Rejected. Kernel match strings do not record the statement digest at evaluation time, omit several authored rule types and ordinary Tool conditions, cannot separate equal statement IDs across Server Policy and Workspace Policy, and cannot tell whether a statement's text changed since the decision.
- Embed full statement JSON copies inside each `permission_decisions` row. Rejected. Authored statements can name persons and would duplicate mutable configuration inside append-only evidence; `sprint-access` requires storing only statement identity and digest, never statement text.
- Add one nullable additive column `evaluated_rules_json` (`TEXT`, SQL `CHECK` enforcing `NULL` or JSON object) to `permission_decisions` in `core.sqlite`, `workspace.sqlite`, and `user.sqlite`, populated in the same transaction by the single Policy evaluation with `{ schemaVersion: 1, entries: [{ document: 'server' | 'workspace', statementId, digest, role: 'decided' | 'matched' }], truncated }` bounded to 64 entries (keeping deciding rules before matched rules), with `effectivePolicyStatementDigest` as the single digest definition. Chosen.

## Criteria

Engineering Doctrine `D-P4`, `D-P6`, `D-P8`, `D-P13`, and `D-P15`; `DA-1`, `DA-2`, `A-POL-21`, and `A-POL-22`.

## Choice

1. **Additive retained column with three distinct states.** Numbered migrations add nullable `evaluated_rules_json` to `permission_decisions` in `core`, `workspace`, and `user` SQLite databases with a SQL `CHECK` constraint requiring `NULL` or a valid JSON object. Existing rows stay `NULL` with no rewrite. On read (`readPermissionDecisionRowV1`), `NULL` decodes as `evaluatedRules: undefined` ("not recorded"), `{ schemaVersion: 1, entries: [], truncated: false }` means "recorded: no authored Policy rule contributed", and populated `entries` carry exact `(document, statementId, digest, role)` tuples. Invalid JSON, unknown `schemaVersion`, unknown `document` or `role`, invalid digest, duplicate `(document, statementId)`, more than 64 entries, or `truncated: true` with anything other than exactly 64 entries fails closed.
2. **Single evaluation owner, collision-free slot indexing, lazy digests, and deterministic bound.** `compilePolicyGraph` indexes every compiled association and prohibition object in a `WeakMap` with its required `documentScope` (`'server'` or `'workspace'`) and statement/document references. `evaluatePolicyKernel` evaluates unique per-entry slots so authored statement IDs (such as a Workspace statement named `server-prohibit:shared-rule`) never collide with Server prohibition prefixes or Core association names while keeping external trace/reason IDs intact, and withholds registration on kernel diagnostic errors (`invalid-policy`, `missing-operation`, `invalid-request`) so incomplete evaluations stay unknown (`NULL`). `effectivePolicyStatementDigest(statement, document)` is computed lazily only when a caller actually materializes `evaluatedRules`; unregistered `PolicyDecision` objects return `undefined` (`NULL`). `PolicyInterception` withholds `evaluatedRules` on stale or `result === 'error'` evaluations, and `worker-tools.ts` attaches one immutable `{ policyRevision, evaluatedRules }` record per evaluation so a refusal never mixes a revision from one evaluation with rules from another. Producers without authored Policy input (boot self-check, LLM gateway policy) record `{ schemaVersion: 1, entries: [], truncated: false }`.
3. **Independent per-document comparison, public App API projection, and non-leakage.** `comparePermissionDecisionRules` compares each entry against its named `document` (`present.server` or `present.workspace`) independently using `effectivePolicyStatementDigest`, merges `'consumed'` roles from `mediation.consumedStatements` (marking unmatched consumed statements with unknown document scope `'not_comparable'` rather than guessing Server Policy), preserves `rulesTruncated: true | false` whenever `evaluatedRules` was recorded (and omits it on legacy `NULL` rows), and treats legacy `result === 'error'` rows with no proved rules as unknown (`rules: null`) rather than empty. `permission.decision-read` loads Server Policy and Workspace Policy independently and exposes `rules[].document` and `rulesTruncated` only to callers presenting a current deployment administrator credential, and `DecisionScreen` displays the Policy document and a count-free truncation notice. Public list endpoints (`permission.workspace-list`, `permission.server-list`) and `permission.decision-read` strip `evaluatedRules` from `permissionDecision` so rule IDs and states are never exposed to non-administrators.

## Premises

1. Equal statement IDs can exist simultaneously in Server Policy and Workspace Policy and participate in the same decision; keying entries by `(document, statementId)` and comparing each document independently prevents collisions and keeps one document comparable when the other is unreadable.
2. `effectivePolicyStatementDigest(statement, document)` equals `policyDigest(statement)` whenever a statement references no group subjects, so existing digests stay byte-identical while preparing one unified digest rule for group-backed statements.
3. Backup, export, and restore verify every `permission_decisions` row through `readPermissionDecisionRowV1` (`apps/nanocore/src/policy/policy-copy.ts`), and Workspace deletion closures select `evaluated_rules_json` explicitly, so continuity and fail-closed validation cover all stored copies in one place.

## Effects

- `packages/protocol/src/models/policy-v1.ts`
- `packages/protocol/src/digest.ts`
- `packages/app-api-schemas/src/audit.ts`
- `apps/nanocore/src/storage/schema/permission-decisions.ts`
- `apps/nanocore/drizzle/core/0003_permission_decision_evaluated_rules.sql`
- `apps/nanocore/drizzle/workspace/0003_permission_decision_evaluated_rules.sql`
- `apps/nanocore/drizzle/user/0002_permission_decision_evaluated_rules.sql`
- `apps/nanocore/src/auth/operation-authorizer.ts`
- `apps/nanocore/src/policy/retained-records-v1.ts`
- `apps/nanocore/src/policy/policy-storage.ts`
- `apps/nanocore/src/policy/permission-decisions.ts`
- `apps/nanocore/src/policy/workspace-access.ts`
- `apps/nanocore/src/policy/statements.ts`
- `apps/nanocore/src/policy/interception.ts`
- `apps/nanocore/src/policy/decision-rules.ts`
- `apps/nanocore/src/policy/configuration.ts`
- `apps/nanocore/src/vault/workspace-vault-policy.ts`
- `apps/nanocore/src/vault/vault-operation-implementations.ts`
- `apps/nanocore/src/config/worker-git-read-delegation.ts`
- `apps/nanocore/src/runtime/worker-tools.ts`
- `apps/nanocore/src/composition/policy.ts`
- `apps/nanocore/src/workspace-deletion-evidence.ts`
- `apps/web/src/screens/decision/data.ts`
- `apps/web/src/screens/decision/DecisionScreen.tsx`
- `docs/core/retained-format-register.json`

## Reasoning

Recording `(document, statementId, digest, role)` in one additive nullable column directly from the single Policy evaluation closes the attribution gap for mediated decisions, ordinary Tool calls, Server Policy writes, and delegated repairs without duplicating statement text or mutating retained records (`A-POL-21`, `A-POL-22`). Enforcing the 64-entry bound with deciding rules ordered first keeps row size bounded while preserving the deciding cause, and stripping `evaluatedRules` from list projections maintains administrator-only visibility of rule metadata.
