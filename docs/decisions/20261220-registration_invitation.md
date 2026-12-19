---
status: Accepted
id: registration_invitation
date: "2026-12-20"
level: L1
decider: SUPERVISOR
ruling: SUP-ADMIN-CLI-SPLIT-1220
discussion: "Identity and authorization, 2026-12-20, delegated invitations and separate private delivery"
supersedes: none
---

# Let the Recipient Complete Registration

## Question

How can an operator invite a new User without choosing a password or changing an existing account?

## Options

1. Create a disabled User with an operator-selected password. Rejected because the operator would know a credential and a pending invitation would create an identity.
2. Embed the invitation code in a URL. Rejected because URL handling and agent output could disclose the code.
3. Reuse expiring verification records and deliver the code separately. Chosen.

## Criteria

Engineering Doctrine D-P6 assigns admission to Policy. D-P15 protects identity and credentials.

## Choice

The existing operations delegation covers issuing a registration invitation. A human delivers the private code separately from the public setup link. The recipient sets their own credentials. Core creates the account and consumes the invitation in one commit.

## Premises

A-1. The deployment already stores expiring verifications. Pending registration grants no Workspace access.

A-2. A human operator can deliver a private file to the intended recipient.

## Effects

- `packages/app-api-schemas/src/access-token-operations.ts` and `scripts/operation-stability.json` declare `user.registration-invite` as a release-coupled operation with one-time delivery.
- `packages/app-api-schemas/src/auth.ts` defines the completion request and success response for `POST /api/auth/registration/complete`.
- `apps/nanocore/src/auth/operation-access.ts` includes invitation issuance among delegated operations. `better-auth-codecs.ts` declares the two native verification commands and their refusals.

## Reasoning

Reissuing invalidates an undelivered code. The CLI can report the delivery path and setup page without returning a credential to an agent.
