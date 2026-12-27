---
status: Accepted
id: retire_stdio_mcp_declarations
date: "2026-12-27"
level: L1
decider: Line M owner under engineer ruling ENG-DROP-OLD-NOW-1226
ruling: "ENG-DROP-OLD-NOW-1226 and SUP-A-SUP-22-RETIRE-1226 (drop-retired-settings-1226)"
discussion: "RC9 Wave 1 M3 deletion of retired local-process MCP declarations, connector version-switch consent preservation, and MCP-only Action receipt target restriction"
supersedes: 20261219-gateway_http
---

# Retire local-process MCP declaration readers, preserve consent invalidation across connector version switches, and generalize Action write receipts

## Question

Before v0.2.0 ships, should NanoCore keep reading retired local-process (`stdio`) MCP declarations and `env` credential sinks as inactive entries, preserve connector binding revisions across version-only switches, and restrict unified Action write receipts to remote MCP tools?

## Options

- Keep `WorkspaceMcpStdioTransportSchema`, `McpStdioDeclarationSchema`, and `env` sinks readable as inactive entries until after v0.2.0. Rejected under `ENG-DROP-OLD-NOW-1226` and `SUP-A-SUP-22-RETIRE-1226`: no production v0.2.0 deployment holds retained stdio records, so keeping inactive readers adds dead surface and weakens schema validation.
- Keep connector binding revision unchanged when switching only the version digest. Rejected under the confirmed RC9 Action design: switching A to B and back to A would leave the revision and digest identical and could preserve stale consent.
- Keep `ActionReceiptTargetKeySchema` restricted to `origin: 'mcp'` and add a second receipt store for connector writes. Rejected under `Q-2`, `DA-3`, and `ENG-ACTION-PLAN-GO-1226`: one unified `capability_calls` receipt owner serves both remote MCP and connector writes while preserving MCP-specific target validation.
- Refuse `stdio` MCP declarations and `env` credential sinks on read and write, retire `A-SUP-22`'s inactive-reader sentence, increment connector `binding.revision` whenever version or connection changes on selection, and generalize `ActionReceiptTargetKeySchema` with additive `version` and `bindingRevision` fields for both `mcp` and `connector` origins. Chosen.

## Criteria

Engineering Doctrine `D-P4`, `D-P5`, `D-P6`, `D-P8`, and `D-P15`; repository rules `DA-1`, `DA-2`, `DA-3`, `Q-2`, `S-1`, and `P-12`; [Agent supply](../core/agent-supply.md) (`A-SUP-22`), [Mediation](../core/mediation.md) (`A-MED-8`, `A-MED-12`, `A-MED-16`, `A-MED-17`), and [Protocol](../core/protocol.md) (`A-PRT-58` to `A-PRT-61`).

## Choice

- Remove `WorkspaceMcpStdioTransportSchema`, `McpStdioDeclarationSchema`, and `'env'` credential sinks from `@openkit/config-schema`, and delete the inactive stdio reader and projection branches from NanoCore catalog and preview modules while preserving valid HTTP MCP configurations.
- Update `A-SUP-22` in `docs/core/agent-supply.md` to state that `stdio` declarations and versions are refused on read and write.
- Update `prepareConnectorPublication` in `apps/nanocore/src/catalog/resource-catalog.ts` so any version change bumps `binding.revision` (preventing A to B to A from preserving stale consent) and verify `entry.currentDigest === pin.version` in `actionRegistry.connectorStillBound`.
- Generalize `ActionReceiptTargetKeySchema` in `apps/nanocore/src/capability/gateway-storage.ts` to accept both `origin: 'mcp'` (preserving exact MCP target fields) and `origin: 'connector'` (`scope`, `entryId`, `actionId`), with additive optional `version` and `bindingRevision` fields on `ActionReceiptExtensionSchema`.

## Premises

1. Pre-v0.2.0 installations carry no supported stdio MCP declarations (`ENG-DROP-OLD-NOW-1226`).
2. `ActionReceiptExtensionReaderSchema` accepts additive optional fields (`version`, `bindingRevision`) while preserving compatibility with existing `origin: 'mcp'` write receipts.

## Effects

- `docs/core/agent-supply.md`: update `A-SUP-22` to refuse stdio declarations and versions on read and write.
- `packages/config-schema/src/mcp-credentials.ts`, `packages/config-schema/src/mcp-catalog.ts`, `packages/config-schema/src/resource-catalog.ts`: delete `WorkspaceMcpStdioTransportSchema`, `McpStdioDeclarationSchema`, and `'env'` MCP credential sink.
- `apps/nanocore/src/catalog/resource-catalog.ts`, `apps/nanocore/src/catalog/action-registry.ts`, `apps/nanocore/src/capability/mcp-discovery-preview.ts`: delete inactive stdio branches, increment connector binding revision on version switch, and check `currentDigest` in `connectorStillBound`.
- `apps/nanocore/src/capability/gateway-storage.ts`: generalize `ActionReceiptTargetKeySchema` to `mcp` and `connector` origins and add optional `version` and `bindingRevision` to `ActionReceiptExtensionSchema`.
- `scripts/operation-stability.json` and `release-notes/v0.2.0-breaking-list.txt`: record the settled schema digest transition for `administration.server-mcp-read` after removing the retired `env` MCP credential sink.

## Reasoning

Refusing retired local-process MCP declarations at the schema boundary eliminates inactive-reader code paths in one place, bumping binding revision on every connector version switch prevents A-to-B-to-A consent survival, and generalizing `openkit.action/receipt` keeps all external Action write deduplication in the single `capability_calls` owner.
