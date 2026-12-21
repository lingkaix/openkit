---
status: Accepted
id: workspace_invitation_preview
date: "2026-12-21"
level: L1
decider: primary
ruling: HUB-INVITE-WEB-1221
discussion: "Supervisor ruling on the 2026-12-21 17:45Z HUB-INVITE-WEB-1221 preview request"
supersedes: none
---

# Preview a Workspace invitation before joining

## Question

How can a signed-in person check who invited them and which Workspace they would join before making a decision?

## Options

- Look up an addressed invitation in My invitations. Rejected because the link carries only a code and an open offer has no addressee.
- Redeem on arrival. Rejected because it consumes the offer and changes membership before consent.
- Read the eligible offer through the existing sharing owner and keep redemption explicit. Chosen.

## Criteria

Engineering Doctrine D-P6 and D-P15, Identity A-IDN-20 and A-IDN-24.

## Choice

The preview uses the same secret code, invitation authority and User scope as redemption. An eligible caller sees the Workspace and inviter display names, their own membership status and, only for their own addressed invitation, the reference and revision for decline. Unavailable offers share one denial. Dismissing an open link leaves the offer available. An addressed decline uses the existing invitation transition.

## Premises

A-1. The sharing owner already resolves a code digest and evaluates current inviter authority. Preview grants no Workspace content access.

A-2. A link can be shared without naming its recipient. Only an addressed invitation has an individual decline transition.

## Effects

- `packages/protocol/src/operations.ts` adds the read-only `workspace.invitation-preview` entry.
- `packages/app-api-schemas/src/workspace-lifecycle-operations.ts` and `packages/app-api-schemas/src/workspace-sharing.ts` define its secret input and closed response. `scripts/operation-stability.json` records the release-coupled operation.
- `apps/nanocore/src/auth/operation-access.ts` applies the existing invitation credential limits. `apps/nanocore/src/workspace-invitation-link-mcp.test.ts` checks Web and remote MCP disclosure and the unchanged offer.
- `apps/web/src/app/operation-dispositions.ts` maps preview and redemption to Account.

## Reasoning

The existing Workspace invitation link handler supplies the digest lookup and the existing Account boundary preserves sign-in in place. This keeps the code out of a second store and lets the writer recheck the offer at acceptance.
