---
status: Accepted
id: mcp_credential_opening
date: "2026-12-29"
level: L1
decider: SUPERVISOR under the approved Vault design
ruling: "Sprint 2 D12 and D20, reviewed by LINE-M 4258702c"
discussion: "RC10 Vault delegation, discovery and ordinary credential opening, LINE-M 337829a8"
supersedes: none
---
# One Vault opener for MCP discovery and calls

## Question

How does an administrator inspect the tools of an MCP server without maintaining a separate way to open and deliver its credentials?

## Options

- Keep discovery’s own loop. A check added to ordinary calls would have to be repeated in discovery.
- Use the Worker entry directly. A temporary Server preview has no Worker, Turn or Workspace call to supply.
- Reuse the binding and claim functions in `runtime/team-tool-credentials.ts` with the preview’s own admission checks. This keeps tool execution separate from listing.

## Criteria

[Vault](../core/vault.md) requires exact destinations, current access and evidence of actual delivery under A-VLT-9, A-VLT-13 and A-VLT-33. The structure check must distinguish MCP opening from other uses of the Vault under Q-2 and P-30.

## Choice

Gateway composition supplies `openBoundMcpCredentials` to discovery. Its existing Worker and person callers show how to bind HTTP sinks and recheck the whole set before contact. The same `openClaimedVaultGrants` also serves HTTP connectors. The preview supplies the administrator, catalog, grant and list-only checks and the delivery Audit. It retains responsibility for closing its temporary connection before disclosing the result.

## Premises

The first credential can expire while a second one is being checked. The Vault claim gives the effective end of each value, including a share deadline. A single check can compare all references and versions and then check the earliest end. Recording delivery requires the matching use in its owning Vault.

## Effects

- In NanoCore, `composition/gateway.ts` and `capability/server-mcp-operations.ts` supply the runtime opener to `capability/mcp-discovery-preview.ts`. No stored format or public operation changes.
- `scripts/check-structure.mjs` checks the production discovery, MCP administration, Gateway, team tool and external Action callers. Direct imports or calls of `claimVaultValue` and `recordVaultUseDeliveredOffMain` for opening belong in `runtime/team-tool-credentials.ts`. The Vault definitions and other consumers stay independent. No module may restore the preview’s local `assertCurrentInjections` or `materialChanged` definitions there.

## Reasoning

The existing structure check parses TypeScript and sees the imported name before a local alias. Checking the MCP callers catches a second opening path while allowing provider and Worker login claims. The preview on `8e9d1ab93482` imported the two Vault functions at lines 28–29 and maintained its own version checks. That source is the historical case for the refusal.
