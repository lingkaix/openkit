---
status: Accepted
id: goal_delegation_source
date: "2026-12-27"
level: L1
decider: LINE-M under the engineer's Goal MVP ruling and delegated format review
ruling: ENG-GOAL-MVP-1227, ENG-DROP-OLD-NOW-1226, ENG-FORMAT-GRANT-020-1224, Goal MVP design confirmation points 19 and 20
discussion: "Goal MVP delegation and subtree review, 2026-12-27"
supersedes: none
---

# Bind Goal authority to a human command and the current card tree

## Question

How can Policy identify a delegation and check a subtree at launch and use without a Plan approval?

## Options

A retained path would preserve access after a move. Inferring whole-Goal authority from an omitted root would widen an incomplete grant. Keeping the former approval fields alongside the command would introduce a second authority source.

## Criteria

Engineering Doctrine D-P4, D-P6 and D-P15, and Policy A-POL-91 through A-POL-95 and A-POL-104 apply.

## Choice

Identify the issuing command by Workspace, Goal, intent revision and request UUID. Require the issuer to select a card or explicitly select the whole Goal. Use the same check at prepared admission and at an effect. Keep the existing independent Task and human decisions.

## Premises

The Goal owner verifies the command, grantor, responsible person, selected delegation revision and current card ancestry. The intent revision identifies the grant, not the last edit to unrelated Goal text. The old Plan records retire under the Goal migration, not through a Policy fallback.

## Effects

- `packages/protocol/src/models/policy-v1.ts`: `PolicyDelegationV1Schema.source` replaces `planVersionId`, `planDigest` and `approvalRequestId` with `intentRevision`, `commandRequestId` and required nullable `rootCardId`. The Policy document and write proposal schemas project this change, including the replacement in `workspace.resource-access-request` input and readback.
- `apps/nanocore/src/policy/statements.ts`, `configuration.ts` and `workspace-access.ts`: `validGoalDomain`, `GoalTaskAccessInput`, `evaluatePolicyKernel` and `evaluateGoalTaskAccess` check scope, operation, lifetime and current Goal facts. Server configuration cannot issue a delegation.
- `packages/protocol/src/models/policy-v1.test.ts` and `apps/nanocore/src/policy/policy-p1-statements.test.ts` exercise the source and preserve the group and process exclusions with valid controls.

## Reasoning

The existing Task association and human Kernel decision already bound what the Worker can do. Current ancestry limits that authority without a path cache or another permission store.
