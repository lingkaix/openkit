---
status: Accepted
id: standing_policy_goal_boundary
date: "2026-12-28"
level: L2
decider: SUPERVISOR
ruling: "SUP-C-DELEGATION-ONE-HOME-1228 (6704fd73), SUP-S3-GOAL-COMMAND-ANCHOR-1228 (e11a50cd)"
discussion: "LINE-M, 2026-12-28, Goal and scoped Policy join"
supersedes: "scoped_policy_revisions: Choice 2, standing delegation variant only"
---

# Goal commands own delegation statements

## Question

Does a Goal delegation also belong in an immutable standing Server or Workspace Policy?

## Options

- Translate the old Plan columns to a Goal command tuple. Rejected because the standing document would then claim a second source for a Goal grant.
- Discard the statement during import. Rejected because the resulting revision would misrepresent its source.
- Reject the document at the standing boundary and retain the shared Goal statement type. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P6 and D-P15; [Policy](../core/policy.md) A-POL-33, A-POL-81 and A-POL-91; [Protocol](../core/protocol.md) A-PRT-59.

## Choice

The [Goal command](20261227-goal_mode_living_board.md) remains the sole source. The scoped revision codec follows the Workspace resource Policy example of narrowing the shared document at its owner boundary.

## Premises

A-1. The two scoped revision migrations are unreleased. The rc.8 joint Plan approval example in `packages/protocol/src/models/policy-v1.test.ts` exercises the shared type, not an admitted standing revision.

## Effects

- `apps/nanocore/drizzle/core/0013_policy_revisions.sql`, `apps/nanocore/drizzle/workspace/0012_policy_revisions.sql` and `apps/nanocore/src/storage/schema/{index,policy-revisions}.ts` remove `policy_revision_delegations` and its Plan fields. The statement kind check excludes `delegation`.
- `apps/nanocore/src/policy/{configuration,policy-revision-sql,policy-upgrade}.ts` reject Goal statements on standing input, including inactive imports. `apps/nanocore/src/storage/policy-revisions.contract.test.ts` checks refusal and source preservation.

## Reasoning

A shared representation does not give a second owner the authority to issue a grant.
