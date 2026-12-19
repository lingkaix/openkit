---
status: Accepted
id: user_delegation
date: "2026-12-19"
level: L2
decider: engineer
ruling: ENG-DESIGN-FORMAT-1219, ENG-DESIGN-ANSWERS-1219, ENG-ADMIN-ONLY-SUPPLY-1219, SUP-ADMIN-CLI-DELEGATION-1219
discussion: "Engineer and SUPERVISOR, 2026-12-19, Action Registry authorization and administrator delegation"
supersedes: none
---

# Delegate User Operations Without Delegating Human Decisions

## Question

How can an integration follow a User's changing Workspace access while an operator manages supply with its existing administrator credential?

## Options

1. Give the integration a snapshot of Workspace IDs. Rejected because it cannot accept invitations or create Workspaces and follow subsequent membership changes.
2. Treat a presented administrator credential as a human or identify an operator by its client name. Rejected because neither possession nor a client label proves a person's decision.
3. Use the current principal binding and independent Policy classes for the additional limits. Chosen.

## Criteria

Engineering Doctrine D-P6 calls for one owner of privilege decisions. D-P15 requires fail-closed authorization and attribution.

## Choice

The User scope uses current User and issuer authority. The owner grants or revokes restricted operations on an existing administrator principal. This grant permits supply management, supply credentials, invitations and issuance of non-administrator credentials. It conveys no account identity changes, administrator issuance or human decisions. Remote MCP refuses every administrator bearer before discovery.

## Premises

A-1. The operator already has a credential and receives no implicit grant on upgrade.

A-2. The authenticated owner session and the original bootstrap administrator can be distinguished from other credentials of that User.

## Effects

- `docs/core/module-map.json` and `docs/core/module-map.md` assign `auth/administrator-delegation.ts` to Identity and expose the authenticated Actor and Audit authentication on P04, credential projection on P68 and the entry, native writer, current attribution, MCP and scope checks on Policy P57.
- `scripts/docker/app-update-helper.py` accepts the new User scope in the retained credential comparison.
- `packages/app-api-schemas/src/inbound-credentials.ts` projects current delegation and owner and target eligibility through `credential.list`.
- `packages/app-api-schemas/src/auth.ts` adds the User scope. `goal.ts` uses the same scope vocabulary. `access-token-operations.ts` adds `token.set-delegation`.
- `packages/app-api-schemas/src/workspace-operations.ts` and `workspace-lifecycle-operations.ts` admit the User credential mechanism for creation, own invitation discovery and acceptance.
- `apps/nanocore/src/storage/access-token-verification-codecs.ts` adds an optional operations delegation on the retained principal binding. Existing bindings remain ungranted.
- `apps/nanocore/src/auth/operation-access.ts` and `apps/nanocore/src/policy/workspace-access.ts` compile the client, scope, human decision and delegation requirements into Policy.
- `scripts/operation-stability.json` and `release-notes/v0.2.0-breaking-list.txt` record the operation and changed scope projections.

## Reasoning

Making the grant an explicit owner action preserves ordinary administration and lets the owner withdraw the additional rights without replacing a credential. Checking the underlying operation keeps transport choices from changing the decision.
