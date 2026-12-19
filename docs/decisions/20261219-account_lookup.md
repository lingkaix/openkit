---
status: Accepted
id: account_lookup
date: "2026-12-19"
level: L1
decider: primary
ruling: ENG-ADMIN-CLI-GAPS-1219, ENG-PRO-SCOPE-1219, SUP-ADMIN-CLI-DELEGATION-1219
discussion: "Identity and authorization program, 2026-12-19, administrator CLI account lookup"
supersedes: none
---

# Identify an Account for a Workspace Invitation

## Question

How can an administrator select an existing account for a Workspace invitation without publishing contact details?

## Options

1. Return all account addresses. Rejected because the caller needs one identity and an invitation already records a User ID.
2. Assume the first matching name identifies the invitee. Rejected because different people can have the same name.
3. Resolve one exact selector and let an administrator submit the resulting ID to the existing invitation operation. Chosen.

## Criteria

Engineering Doctrine D-P6 gives Identity one home for canonical account records. D-P15 requires a current authorized caller and an unambiguous target.

## Choice

An administrator can look up one exact account by ID, email or display name. An absent or ambiguous selector result discloses no candidates. The existing invitation operation accepts the ID from a current administrator under the same invitation authority, with current target eligibility checked inside the writer.

## Premises

A-1. The original invitation stores the canonical invitee ID and its receipt already binds the submitted request.

A-2. Existing member callers supply an exact email. Their invitation authority stays unchanged.

## Effects

- `packages/app-api-schemas/src/workspace-lifecycle-operations.ts` declares `user.lookup`. `workspace-sharing.ts` admits exactly one selector for `workspace.invitation-create`.
- `docs/core/module-map.json` and `docs/core/module-map.md` expose `lookupCanonicalUser` on Identity P04.
- `scripts/operation-stability.json` registers the lookup and updates the invitation digest listed in `release-notes/v0.2.0-breaking-list.txt`.

## Reasoning

Reusing the invitation writer preserves pending status, acceptance, auditing and replay. The administrator can confirm the target without a directory export or another account credential.
