---
status: Accepted
id: connector_grants
date: "2026-12-20"
level: L2
decider: engineer
ruling: ENG-DESIGN-FORMAT-1219, ENG-ACTION-REGISTRY-1219
discussion: "ACTION-REGISTRY-DESIGN-V2-1219 sections 1 and 5, Server grants"
supersedes: none
---

# Bind Server connector selection to exact Vault grant targets

## Question

How does an administrator authorize two Server credential slots for one reviewed HTTP connector without assigning connector authority to existing Model Context Protocol (MCP) grants?

## Options

An unrestricted Gateway grant would let an existing account reach a new sink. An entry ID alone would carry authority across changes to the account, region, Workspace audience and HTTP mappings. A second grant store would split ownership of revocation, expiry and current reference state.

## Criteria

[Vault authority and projection](../core/vault.md#authority-and-projection-boundaries), [retained data continuity](../core/contract-evolution.md#retained-data-continuity) and engineering doctrine D-P6 and D-P15 require explicit scope and a current grant for the approved target.

## Choice

The existing Server grant operation accepts a connector target for one slot of a staged version. The target uses the existing capability ID field with a Server connector prefix and a digest of the entry ID, version digest, slot and connection facts. The Workspace list is an unordered audience. Grant IDs belong to the subsequent binding. The existing grant and reference owners remain responsible for lifetime and revocation.

## Premises

1. The staged digest identifies the entire declaration, including its actions, signed HTTP mappings and authentication scheme.
2. A Server administrator reviews the mapping, account and Workspace audience before issuing the grants. Selection admits a catalog binding only. Runtime disclosure and execution require their own current checks.

## Effects

- The App API definition of `vault.server-mcp-grant-create` gains an optional `connectorTarget` mutually exclusive with Worker and MCP targets.
- `scripts/operation-stability.json` and the draft `release-notes/v0.2.0-breaking-list.txt` record the digest transition for `vault.server-mcp-grant-create`.
- The Server `VaultGrant.targetCapabilityId` value for this target uses `server-connector:` followed by the canonical command input hash of `entryId`, `versionDigest`, `connection` without grant IDs and `slot`. Workspace IDs are sorted by code unit. Existing grants and records remain unchanged.
- `administration.connector-select` for Server entries requires current, distinct references and matching eligible grants for both slots. The connector catalog contract test exercises the native operation path.

## Reasoning

The existing Server MCP administration path already records a grant and its command receipt through the native Vault writer. The connector uses the same partition and backend inventory checks. Binding a separate exact target keeps the two credential uses distinguishable at the Gateway.
