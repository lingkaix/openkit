---
status: Accepted
id: app_member_and_credential_version
date: "2026-12-27"
level: L1
decider: LINE-M with CONNECT-LEAD
ruling: "LINE-M 5487a09d and 53dc398c, CONNECT-LEAD 27bf3b56, 2026-12-27"
discussion: "M3 review of App restrictions and Server connector credential replacement, 2026-12-27"
supersedes: none
---

# Bind App decisions to the member and connector replacement to the reviewed material

## Question

Which facts distinguish an authorized use of the selected member or account from a different use?

## Options

A Workspace right cannot identify one App member. A starter cannot identify the acting Worker or every represented person. Reading the newest credential version at replacement accepts stale edits. Keeping every grant silently carries an account across replacement, while revoking unrelated grants disrupts other uses. A blanket confirmation cannot identify which account a person reviewed.

## Criteria

A-POL-39, A-POL-118, A-POL-119, A-VLT-12, A-VLT-32, A-VLT-33, Engineering Doctrine D-P6 and D-P15 apply.

## Choice

Use the existing exact member and whole-source selector on the admitted App, action, acting agent and represented people. Compare the version reviewed by the operator with the current material at Server replacement and at general connector grant issuance. Preserve only individually confirmed affected grants. Keep target identity separate from material version, and use the original version at credential claim.

## Premises

Admission knows the Worker and represented people. A general connector grant has the reserved connector target and an exact destination; a legacy connector grant with a digest-bound destination has no separate destination. A proved material commit after a lost reply need not prove the set of grants ended by that write.

## Effects

- `apps/nanocore/src/policy/action-conditions.ts`: `actionConditionsWithDigests` accepts the exact App member and admitted Worker identity. `apps/nanocore/src/policy/action-authority.contract.test.ts` exercises restrictions on each principal and isolation of neighbouring members.
- `packages/app-api-schemas/src/server-mcp-operations.ts`: `vault.server-mcp-secret-rotate` takes `expectedVersion` and optional `confirmedAccounts` and adds nullable `endedConnectorGrantIds` to the result. `vault.server-mcp-grant-create` requires `connectorTarget.expectedVersion` only on the `secret` slot.
- `scripts/operation-stability.json` and `release-notes/v0.2.0-breaking-list.txt`: the two settled Server operation identities change. Workspace and legacy grant inputs do not change.

## Reasoning

The existing Policy selector and the Vault grant and material owners already have the deciding facts. A private transaction check avoids a second version input at selection and a new retained account assertion. Only the transaction can attribute grant endings to the replacement.
