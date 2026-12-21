---
status: Accepted
id: workspace_invitation_links
date: "2026-12-21"
level: L2
decider: engineer (ENG-HUB-BOUNDARIES-1221) and primary (SUP-HUB-U1-DESIGN-1221)
ruling: ENG-HUB-BOUNDARIES-1221
discussion: "HUB-U1-1221 design note, SUP-HUB-U1-DESIGN-1221 (05:57Z), and NEEDS-SUP option (A) ruling (08:10Z)"
supersedes: none
---
# Workspace invitation links through remote MCP

## Question

How should a Workspace member with `membership.manage` invite another authenticated User to a shared Workspace through `/mcp` without adding email delivery, a parallel invitation store, or exposing administrator operations on `/mcp`?

## Options

- Add a separate invitation-link store or email-delivery service. Rejected because no external email service is configured and a second store would duplicate the existing `workspace_invitations` lifecycle, authority rechecks, and atomic membership commit.
- Mark `workspace.invitation-create` with `returnsOneTimeSecret: true`. Rejected because `operationMcpEligible` excludes `returnsOneTimeSecret: true` operations from `/mcp` (`mcp_secret_returning_operation`), which conflicts with `ENG-HUB-BOUNDARIES-1221` requiring link creation through `/mcp`, and `skills/openkit-operations.mjs` treats non-registration `returnsOneTimeSecret: true` operations as access-token issuance.
- Extend the existing `workspace_invitations` baseline schema in place with a nullable unique `code_digest` and nullable `invitee_user_id` for unredeemed or revoked link rows, extend `workspace.invitation-create` to emit a one-time `inviteLink` once on creation, add `workspace.invitation-redeem` with `inputSensitivity: 'secret stdin'`, and keep `returnsOneTimeSecret: false` while enforcing one-time-secret storage, replay, cache, and logging invariants. Chosen.

## Criteria

Product Vision (multi-user shared Workspaces through remote MCP), Engineering Doctrine D-P4, D-P6, D-P15, `ENG-HUB-BOUNDARIES-1221`, and `SUP-HUB-U1-DESIGN-1221`.

## Choice

`apps/nanocore/drizzle/workspace/0000_baseline.sql` extends `workspace_invitations` in place with a nullable unique `code_digest` column and allows `invitee_user_id` to be null only for unredeemed or revoked link rows, enforced by a table CHECK constraint. No `role` column or input is added because only one product membership role exists.

`workspace.invitation-create` accepts optional `delivery: 'link'` and optional `expiresAt` (default and maximum 7 days) alongside optional `inviteeEmail` or administrator-only `inviteeUserId`, returning `inviteLink` once on fresh creation and omitting it on idempotent replay. `workspace.invitation-redeem` accepts `code` or `link` as secret input (`inputSensitivity: 'secret stdin'`) and optional `workspaceId`, resolves the target Workspace off Main through the existing read worker (`withWorkerWorkspaceMembership`), and commits redemption atomically in one Workspace writer transaction that verifies the Workspace is active and not personal, matches `code_digest`, checks pending status, expiry, target User, and current inviter `membership.manage` authority, transitions the invitation to `accepted`, and inserts or reactivates the `workspace_members` row.

The invitation code is a bounded, single-use, revocable membership offer for an authenticated User, not an account credential, so it is not a `returnsOneTimeSecret` operation; its storage and logging rules match one. Only `SHA-256` (`code_digest`) is stored, the raw code never enters receipts, idempotent replay, Audit, logs, events, or evidence files, and HTTP responses carry `Cache-Control: no-store`. Administrator operations (`user.registration-invite`, `token.create`, `token.rotate`, `user.lookup`, `user.disable`) and `server-admin` bearer tokens remain excluded from `/mcp` and stay on the administrator CLI and Skill path.

## Premises

- Fresh v0.2.0 Data Roots use one Workspace `0000_baseline.sql`; no second migration file is added before v0.2.0 final.
- Redeeming a Workspace invitation requires an already authenticated User with a valid User Token; new User registration and User Token issuance remain administrator operations outside `/mcp`.
- A future second membership role can be introduced additively with its own owner when needed.

## Effects

- Updated: `apps/nanocore/drizzle/workspace/0000_baseline.sql`, `apps/nanocore/src/storage/schema/workspace-membership.ts`, `docs/core/retained-format-register.json`, `packages/protocol/src/models/workspace-membership.ts`, `packages/protocol/src/operations.ts`, `packages/app-api-schemas/src/workspace-lifecycle-operations.ts`, `packages/app-api-schemas/src/workspace-sharing.ts`, `apps/nanocore/src/workspace-sharing-operations.ts`, `apps/nanocore/src/storage/workspace-sharing-native.ts`, `apps/nanocore/src/auth/workspace-membership-native.ts`.
- New: `apps/nanocore/src/workspace-invitation-link-mcp.test.ts`.

## Reasoning

Reusing `workspace_invitations` and the single Workspace writer transaction eliminates split-brain between invitation state, inviter authority rechecks, and membership admission. Keeping `returnsOneTimeSecret: false` while enforcing digest-only storage, omitted replay, `Cache-Control: no-store`, and secret stdin handling on redemption satisfies both `/mcp` reachability under `ENG-HUB-BOUNDARIES-1221` and strict secret hygiene without weakening the exclusion of credential-issuing operations from `/mcp`.
