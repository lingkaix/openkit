---
status: Accepted
id: goal_grant_authority_occurrence
date: "2026-12-28"
level: L2
decider: SUPERVISOR
ruling: "ENG-FORMAT-GRANT-020-1224, SUP-ADMIN-GRANT-OCCURRENCE-1228 (9004, c3428c65), local administrator ruling (9005, d3606c19), session clarification (d8c904d0 and 3472943d)"
discussion: "LINE-M, 2026-12-28, decision log 9004–9005, Goal delegation authority"
supersedes: "s3_storage_formats_and_lifetime: Choice 3, membership-only representation of Workspace grant authority"
---

# Record the authority used to grant a Goal delegation

## Question

How can a deployment administrator delegate work without Workspace membership, and what ends that delegation?

## Options

- Requiring or creating a membership would deny an eligible administrator or give the person an unrelated right.
- Checking only the User's current role would let a later membership or replacement Token revive a grant. Checking today's preferred Token would also end a valid grant when the person changed a preference.
- Recording the original authority with the statement distinguishes a preference change from a loss of authority without a second grant record.

## Criteria

Engineering Doctrine D-P4, D-P6, D-P13 and D-P15, with A-POL-74, A-POL-75, A-POL-91, A-IDN-14–17, A-STO-20 and A-STO-24.

## Choice

Workspace statements record one authority: membership, an administrator access Token, a session with its selected administrator Token, or the local administrator on a specific deployment. Existing statements remain membership grants with their original evidence. The User database needs no new representation.

Grant and replacement use the authority selected at the command. Use checks the responsible User and the recorded authority. A session grant depends on both original credentials, including the Token's lineage. A different preference alone changes neither. Local authority depends on the same deployment and local User without an intervening switch to server mode. Current admission and Policy checks remain separate.

## Premises

A-1. The Goal command and its founding Audit already identify the grant and the responsible human. The missing fact is which authority the human used.

A-2. Workspace 0013 requires membership evidence on every statement. Its rows can be carried forward without inferring administrator authority.

## Effects

- `apps/nanocore/drizzle/workspace/meta/_journal.json` entry 16 and `apps/nanocore/drizzle/workspace/0016_work_policy_grant_authority_occurrence.sql` rebuild `work_policy_statements` with deferred foreign key checks and preserve the existing references. `apps/nanocore/src/storage/schema/work-policy.ts` represents `authority_kind`, `membership_id`, `authority_revision`, `credential_id`, `auth_session_id` and `deployment_id`.
- `apps/nanocore/src/policy/work-policy-grants.ts` records and verifies the grant in `syncGoalDelegationWorkGrantInTx` and `verifyGoalDelegationWorkGrantInTx`. `apps/nanocore/src/auth/identity-tx.ts` selects and checks administrator authority in `resolveGoalAdminAuthorityOccurrenceInTx` and `verifyGoalAdminAuthorityOccurrenceInTx`. The Storage Worker receives the running mode for the local check through `apps/nanocore/src/index.ts`, `apps/nanocore/src/storage/core-write-entry.ts`, `apps/nanocore/src/storage/storage-worker.ts` and `apps/nanocore/src/storage/core-write-operation-table.ts`.
- `docs/core/retained-format-register.json` updates Native migration journals and `workPolicyGrants`. `apps/nanocore/src/storage/layout-report.test.ts` checks both Workspace journal lists. `apps/nanocore/src/storage/work-policy-admin-grant-occurrence.contract.test.ts` checks populated migration, rollback, branch exclusivity and continuity.

## Reasoning

The existing work statement binds the grant to the same authority at issue and use. Neither the current preference nor a new credential proves that the original authority survived.
