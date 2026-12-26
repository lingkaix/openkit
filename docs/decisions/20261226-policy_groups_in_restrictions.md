---
status: Accepted
id: policy_groups_in_restrictions
date: "2026-12-26"
level: L2
decider: ENG-FORMAT-GRANT-020-1224 (QUALITY-LEAD stored-format YES; REVIEW-ACCESS-CONNECT-KNOWLEDGE GPT review YES at 618ab553c8)
ruling: "Authorized under ENG-FORMAT-GRANT-020-1224 (SUP-ACCESS-FORMATS-GRANT-1226); format proposal format-access-rules-and-groups-1226.md Part 2 approved with effectivePolicyStatementDigest on all statement digest sites and 4,096 total memberships bound"
discussion: "temp/conv-r0b/sprints-rc8/sprint-access.md section 4.2; temp/conv-r0b/sprints-rc8/format-access-rules-and-groups-1226.md"
supersedes: none
---
# Author named Policy groups inside Policy documents for restrictions only

## Question

How should an administrator restrict a group of persons with one Policy statement so membership edits immediately update direct requests, agents and Workers acting for those persons, queued work at launch, App Action approval bindings, and Sandbox sharing parity without introducing a separate identity-group owner, letting groups grant authority, or letting older readers misread a group as matching nobody?

## Options

- Create a separate identity-group entity in `core.sqlite` with its own CRUD operations, lifecycle, and synchronization into Policy snapshots. Rejected. No present need justifies a new durable entity owner (`DA-3`), and decoupling group storage from the Policy document would split Policy revision hashing and admission across two stores.
- Allow `{ kind: 'group', id }` in every Policy statement kind including `allow` statements and `gate` bindings (which also carry `inputDisclosure`). Rejected. `sprint-access` requires that a group never grants or discloses anything; adding a member to a group must never widen authority or input disclosure.
- Author optional `groups: [{ id, members: UserId[] }]` directly inside `PolicyDocumentV1` and `WorkspaceResourcePolicyDocumentV1` (max 256 groups, max 1,024 unique members per group, max 4,096 total memberships per document), allow `{ kind: 'group', id }` solely in `permission` statements with `effect: 'prohibit'` or `effect: 'require_approval'` (excluding `user` containers), share one subject matcher (`policySubjectMatchesPerson`) and one effective digest (`effectivePolicyStatementDigest`) across every Policy evaluator, approval binding, and Sandbox sharing parity check. Chosen.

## Criteria

Engineering Doctrine `D-P4`, `D-P5`, `D-P6`, `D-P8`, `D-P13`, and `D-P15`; `DA-2`, `DA-3`, `Q-2`, `A-POL-36` through `A-POL-39`, `A-POL-75`, and `A-POL-93`.

## Choice

1. **Authored format and bounds.** `PolicyDocumentV1Schema` and `WorkspaceResourcePolicyDocumentV1Schema` add optional `groups: z.array(PolicyGroupV1Schema).max(256).optional()`, where each group has a canonical `id` and up to 1,024 unique `UserId` members, and the total memberships summed across all groups in one document cannot exceed 4,096 (`POLICY_DOCUMENT_MAX_GROUP_MEMBERSHIPS`). Existing documents without `groups` stay valid unchanged. Because `PolicyDocumentV1Schema` is strict and `PolicyScopeSubjectV1Schema` / `PolicyPermissionScopeSubjectV1Schema` are closed discriminated unions, older readers fail closed on both `groups` and `{ kind: 'group', id }`. `WorkspaceResourcePolicyDocumentV1Schema` inherits the group refinement from `PolicyDocumentV1Schema` once via `safeExtend` so each violation reports one issue.
2. **Closed validation and restrictions-only semantics.** Duplicate group IDs, duplicate members inside a group, total memberships above 4,096, dangling group references, and deleting a group still referenced by any statement are refused. `{ kind: 'group', id }` is permitted solely in `PolicyPermissionScopeSubjectV1Schema` on `permission` statements with `effect: 'prohibit'` or `effect: 'require_approval'` (excluding `user` containers, with an explicit error naming which forms accept a group); standalone `PolicyScopeV1Schema` (used by `delegation`, `binding`, `agent-principal`, `GoalDomainProposalSchema`, and `GoalTaskPolicyWriteInputSchema`) excludes group selectors at schema level. A single-Thread `workspace.resource-access-request` cannot alter the member set of any existing Workspace Policy group (even when unused by that Thread) or introduce an unreferenced new group, enforced at request creation, review, and apply against the live Workspace Policy groups. Workspace resource `prohibit` statements may reference departed or inactive members without refusal (active-member checks remain on `allow` statements).
3. **One membership owner, one digest rule, and once-per-revision compilation.** `policyGroupMemberSet`, `policySubjectMatchesPerson`, `policySubjectMatchesPrincipal`, and `expandPolicyScopeSubjects` in `@openkit/protocol` are the sole subject-matching helpers used by `workspace-access.ts`, `statements.ts`, `configuration.ts`, `resource-policy-requests.ts`, and `sandbox-sharing-admission.ts`, with O(1) `Set` lookup cached on frozen group arrays. `effectivePolicyStatementDigest(statement, document)` is used everywhere a statement digest is compared or stored, preserving byte-identical v2 Sandbox `exposureDigest` statement segments (bare 64-hex without a duplicate `sha256:` tag) for unchanged group-free Policies. A member-only edit marks referencing statements changed, updates `policyDigest(document)`, invalidates existing approvals bound to the previous membership, updates Sandbox live exposure digests, and classifies the change as widening rather than unchanged. Server Policy preview surfaces `policy_group_unknown_members` for unknown or inactive user IDs (count only, no IDs) and `policy_group_empty` when an active restriction references an empty group, without blocking save. Validated Policy documents are deep-frozen and compiled once per immutable revision (`apps/nanocore/src/policy/compiled-policy.ts`, `packages/config-schema/src/workspace-resource-policy.ts`, `runtime-config.ts`) so repeated admissions validate once per revision while mutable caller inputs always validate fresh. Group restrictions outlive author authority loss (`A-POL-93`) without leaking group names or members to non-Policy callers.

## Premises

1. Authoring groups inside the same Policy document keeps Policy revision (`policyDigest(document)`), admission (`policy.write`), preview, rollback, and restart atomic under one existing owner (`DA-3`).
2. Bounding total memberships per document to 4,096 keeps Policy documents compact and main-thread evaluation predictable while supporting real team groupings.
3. Evaluating group membership against the responsible human behind each actor (and every issuer in a Token lineage) guarantees uniform enforcement across direct requests, Agents, Workers, queued launches, and Sandbox sharing.

## Effects

- `packages/protocol/src/models/policy-v1.ts`
- `packages/config-schema/src/workspace-resource-policy.ts`
- `packages/app-api-schemas/src/operation-definitions.ts`
- `apps/nanocore/src/config/runtime-config.ts`
- `apps/nanocore/src/policy/compiled-policy.ts`
- `apps/nanocore/src/policy/admitted-document.ts`
- `apps/nanocore/src/policy/workspace-access.ts`
- `apps/nanocore/src/policy/statements.ts`
- `apps/nanocore/src/policy/interception.ts`
- `apps/nanocore/src/policy/configuration.ts`
- `apps/nanocore/src/policy/action-conditions.ts`
- `apps/nanocore/src/policy/resource-policy-requests.ts`
- `apps/nanocore/src/policy/resource-policy-operations.ts`
- `apps/nanocore/src/runtime/thread-access.ts`
- `apps/nanocore/src/operation-admission.ts`
- `apps/nanocore/src/runtime/sandbox-sharing-admission.ts`
- `docs/core/retained-format-register.json`

## Reasoning

Keeping group definitions inside the Policy document and routing every subject check and statement digest through `policySubjectMatchesPerson` and `effectivePolicyStatementDigest` prevents drift between admission, Tool/Action approvals, Policy self-widening/lockout checks, and Sandbox sharing parity while preserving fail-closed behavior on older readers and zero leakage to non-Policy surfaces.
