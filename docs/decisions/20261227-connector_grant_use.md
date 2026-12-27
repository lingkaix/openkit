---
status: Accepted
id: connector_grant_use
date: "2026-12-27"
level: L1
decider: LINE-M under the approved Server connector grant design
ruling: ENG-ACTION-REGISTRY-1219, LINE-M 7805c194 and e6340728
discussion: "Server connector issuance and Gateway selection, inspection and use"
supersedes: none
---

# Use the Vault target at every Server connector grant check

## Question

How does a Server selection prove that each enabled audience can use the exact granted Connection?

## Options

The runtime digest omitted the authored Connection ID and connection values. Keeping a second digest implementation would allow issuance and use to disagree. Falling back to the shorter digest would authorize different settings.

## Criteria

Engineering Doctrine D-P6 and D-P15, A-VLT-3, A-VLT-32 and A-VLT-33 apply.

## Choice

Use the existing Vault target calculation from `vault/server-mcp-authority.ts` for selection, inspection and credential use. The Gateway uses the actual selected fields, not a capability ID supplied by the caller.

## Premises

The Server issues one grant per audience and exact reviewed Connection. The Vault owns the target and the active material.

## Effects

- `apps/nanocore/src/capability/server-mcp-operations.ts`: `administration.connector-select` checks the authored ID and connection values for each audience.
- `apps/nanocore/src/runtime/team-tool-credentials.ts`: `inspectGeneralConnectorGrant` and `openGeneralConnectorCredentials` use the same Vault target.
- `apps/nanocore/src/contract/connector-grant-use.test.ts`: the Server issues distinct grants, refuses substituted settings or audience and selects the exact Connection. The internal Gateway checks use that selection.

## Reasoning

Issuance alone does not prove that a valid selection works or that a different Connection fails. The test uses the public Server rather than reproducing the target digest.
