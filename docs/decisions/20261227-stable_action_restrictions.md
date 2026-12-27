---
status: Accepted
id: stable_action_restrictions
date: "2026-12-27"
level: L2
decider: FORMAT-REVIEW-M under ENG-FORMAT-GRANT-020-1224 and SUP-FORMAT-GRANT-REASK-1227
ruling: ENG-SPC-RULES-1227, FORMAT-REVIEW-M round 2 YES (360264b82a54), SUPERVISOR 10acb6fe, LINE-M fc4cb173
supersedes: none
discussion: "Connector authoring answer sections 6.2 and 6.3; independent Action format review, round 2"
---

# Keep a restriction on the source and an exception on the exact binding

## Question

What identifies the subject of a restriction after a change to the catalog, and when can a Server administrator waive the default question for an outside write?

## Options

An operation alone cannot name one member without its neighbours. An exact version would lose a prohibition on upgrade. A single right on a member would lose it on a change between read and write. An unscoped MCP name cannot distinguish catalogs. A local Connection label can refer to another destination after a switch. Optional binding fields could turn an incomplete exception into a broad rule.

## Criteria

Engineering Doctrine D-P4, D-P6 and D-P15, A-POL-23, A-POL-39, A-POL-84–87, A-POL-93, A-POL-102–107, A-POL-118–119, A-POL-124, A-MED-8 and A-MED-12 apply.

## Choice

Use the existing permission and the source identities from the Action keys. Match a literal member or its whole source independently of the effect class. Keep the old MCP permission as an independent match in either catalog. Compare the full exact tuple after an index hit for an exception. Reuse the ordinary Kernel decision, the effective group digest and the current credential reader. A direct session needs its original ID even when a different person approved a request.

## Premises

SUPERVISOR confirmed that neither retained installation used the private exact selector. There is no earlier local label to convert. The catalog owner supplies a verified source and computes the binding from the current scoped source, actual Connection, account, destination, relevant settings, placement, audience, selection revision and each current grant, credential and material generation, or explicit absence of credentials. A digest does not prove its own provenance.

## Effects

- `packages/protocol/src/models/policy-v1.ts`: `PolicyResourceV1Schema`, `PolicyPermissionScopeV1Schema` and `PolicyExternalActionResourceV1Schema`. The two generated Policy projections follow the schema. `packages/config-schema/src/action-declaration.ts` and `mcp-credentials.ts` share the same identity validators. `docs/core/retained-format-register.json` records `actionPolicy`.
- `apps/nanocore/src/policy/statements.ts`, `compiled-policy.ts`, `workspace-access.ts`, `policy-port.ts` and `action-conditions.ts`: permission admission, selection for catalog review, per-use checks and the Action target. `runtime/sandbox-sharing-admission.ts` compares MCP restrictions on supplied Tools at admission and call time.
- `workspace.resource-access-request` in `scripts/operation-stability.json` and `release-notes/v0.2.0-breaking-list.txt`: the input and readback each narrow six exact alternatives and add one stable alternative to the permission scope only. A Thread replacement still requires the captured Thread. The OpenAPI and CLI projections follow this transition.
- `packages/protocol/src/models/policy-external-action.test.ts`, `apps/nanocore/src/policy/{action-authority.contract,policy-300-statements}.test.ts`, `apps/nanocore/src/storage/{policy-edits-and-audit,sandbox-sharing-admission}.contract.test.ts`: strict selectors, role checks, live reach, revision reuse, editing and Audit.

## Reasoning

A missing source does not remove a saved rule. Matching the consuming Workspace and scoped identity lets the catalog check changes without another history table. Reusing the exact grant decision keeps the exception independent of mandatory approvals, Worker rights and access to the underlying resource.
