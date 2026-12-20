---
status: Accepted
id: worker_knowledge_admission
date: "2026-12-20"
level: L1
decider: Identity and authorization owner under ENG-PRO-SCOPE-1219
ruling: SUP-BEARER-KNOWLEDGE-1220
discussion: "Worker Knowledge selection and nonmember administrator tool calls after User delegation"
supersedes: none
---
# Preserve the admitted administrator credential for Worker Knowledge

## Question

Which credential can supply Server Knowledge eligibility when an integration initiated the Turn?

## Options

- Require a User trigger. This drops the administrator credential of an admitted integration.
- Select a current administrator credential by responsible User. This can replace a revoked credential with a sibling.
- Project the original admission through Policy and check current Knowledge eligibility with that credential. Chosen.

## Criteria

Policy A-POL-74, A-POL-75, A-POL-77, A-POL-79 and A-POL-80 require current eligibility and truthful attribution. Engineering Doctrine D-P6, D-P8 and D-P15 favor one owner and a closed authority boundary.

## Choice

Policy matches the Turn actor to the scheduler admission. For an integration it also requires the presenting credential to match the admitted administrator credential and the integration ID. The Knowledge owner checks the credential and responsible User at use.

## Premises

The scheduler retains the initiating actor, credential reference and administrator credential ID. Administrator bearer attribution identifies the integration by the presented credential. A Web session records the selected administrator credential separately.

## Effects

- `docs/core/module-map.json` and `docs/core/module-map.md` expose `admittedServerKnowledgeActor` on the existing Policy port P57 in `apps/nanocore/src/auth/operation-authorizer.ts`.
- `runtime/worker-governance-turn-executor.ts` and `runtime/openkit-work-mcp.ts` use that projection for Knowledge selection and tool calls. The stored admission, dependency directions and authorization rules stay unchanged.

## Reasoning

The same admission must identify the caller during context preparation and later use. Keeping both consumers on P57 preserves the original attribution and lets revocation take effect even if another credential remains active.
