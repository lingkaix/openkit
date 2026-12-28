---
status: Accepted
id: general_connector_grant_target
date: "2026-12-27"
level: L1
decider: LINE-M under the approved Server connector grant design
ruling: ENG-ACTION-REGISTRY-1219, LINE-M 03a08e16 and 6fcc895f
discussion: "Server HTTP OpenAPI grant issuance and staged version checks"
supersedes: none
---

# Bind one Server HTTP OpenAPI grant to one audience

## Question

How does the Server administrator authorize an HTTP OpenAPI connector without extending an existing Worker or Model Context Protocol (MCP) grant to a different audience?

## Options

Accepting a raw capability ID hides the connection from the administrator. A second grant type would duplicate lifetime, rotation and withdrawal. Reusing one grant across audiences would add a recipient without a decision.

## Criteria

Engineering Doctrine D-P4, D-P6 and D-P15, Vault A-VLT-3, A-VLT-32 and A-VLT-33, and Mediation A-MED-8 apply.

## Choice

Use the existing Server connector target and Gateway-only Vault grant. The confirmed staged declaration supplies the authentication requirements. The approved connection determines the destination. The existing field, item limits, expiry, Audit and replay checks still apply.

## Premises

The version digest fixes the staged declaration. The connection is reviewed before selection, so it contains no grant IDs. The Workspace list is unordered. The one secret slot carries a header for either people or Workers.

## Effects

- `packages/app-api-schemas/src/server-mcp-operations.ts`: `vault.server-mcp-grant-create.input.connectorTarget` admits a strict `secret` slot with a header, an audience and an HTTP OpenAPI connection. The existing slots and target exclusions are unchanged.
- `scripts/operation-stability.json` and `release-notes/v0.2.0-breaking-list.txt`: the settled `vault.server-mcp-grant-create` digest changes from `sha256:724ec31a7909d480e25999a1a02c7d0a2ac7227f69b55a3c423a188db03da817` to `sha256:f6dbf4f086af39d44a20f24826a72885c5996bc9ba98237cbdcf3ca6d38f20e9`. OpenAPI and the administrator command line project the shared definition.
- `apps/nanocore/src/vault/server-mcp-authority.ts` and `server-mcp-vault-operations.ts` derive the existing target capability and destination. `apps/nanocore/src/composition/gateway.ts` checks the version and header through the confirmed catalog read. `apps/nanocore/src/storage/server-connector-lookup.test.ts` covers issuance, audience separation, rotation and withdrawal.

## Reasoning

The existing Server connector capability makes approval specific to a connection without changing the grant record. The new target includes the scope, entry, version, connection ID, endpoint, account, connection values, Workspace list, audience, header and scheme. Changing any of those terms no longer describes the approved grant.
