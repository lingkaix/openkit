---
status: Accepted
id: channel_tokens_keep_their_confirmed_ends
date: "2026-12-26"
level: L2
decider: Engineer for the retained Channel binding
ruling: "Approved Channel design, tenth version, sections 10 and 12.1; confirmed unchanged by sprint-connect section 4.2 on 2026-12-26"
discussion: "Channel design, section 12.1, and the sprint-connect reading of integration principals"
supersedes: none
---
# Keep the confirmed ends on the integration principal

## Question

How do we tell a Token for a specific Channel from another integration Token of the same person?

## Options

- Select by owner and scope. Rejected. Several integrations of one person can have the same scope but different destinations.
- Give every outside client a new binding format. Rejected. Ordinary desktop clients do not use a confirmed pair of ends.
- Extend the existing integration principal with the registered optional Channel identity and digest. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P5, D-P6 and D-P15; A-IDN-13, A-IDN-32 and A-COM-9.

## Choice

The existing Token owner checks the binding on write and read. Its strict principal parser refuses unrecognized authority. A Channel principal identifies a fresh Token issued by its owner without administrator scope or operations delegation. Bearer verification and rotation refuse that principal.

## Premises

1. An ordinary integration principal without a binding must remain usable by its own client and confer no Channel authority.
2. Rotation preserves the predecessor's principal and returns a new secret to the caller.
3. A renewal or a change of ends requires a new owner decision, not a new bearer for the previous decision.

## Effects

- `apps/nanocore/src/auth/access-token.ts`, `ControlAccessTokenPrincipalRefSchema.channel`: the optional `id` and `ends` on the integration principal stored in `principal_ref_json`.
- `apps/nanocore/src/auth/identity-tx.ts`, `readOpenKitAccessTokenRow`, `insertOpenKitAccessTokenRecordInTx`, `rotateOpenKitAccessTokenRecordInTx` and `verifyAndRecordOpenKitAccessTokenUseInTx`: enforce the bound identity and keep it out of ordinary rotation and bearer use.

## Reasoning

The existing issuer and principal checks already distinguish delegated and ordinary integrations. Keeping the binding in the same strict record lets unaware readers reject it without a new table or a second Token lifecycle.
