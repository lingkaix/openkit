---
status: Accepted
id: agent_connector_selection
date: "2026-12-27"
level: L2
decider: ENG-FORMAT-GRANT-020-1224 and SUP-FORMAT-GRANT-REASK-1227, independent FORMAT-REVIEW-M round 2
ruling: "FORMAT-REVIEW-M round 2 YES for format-agent-selection-r2, LINE-M 4f82a5f8 and e9b9810e"
discussion: "Worker setup and Server connector selection, format-verdict-r2.md"
supersedes: none
---

# Select Server connectors on the base Agent

## Question

How can two Agents with identical rights select different Server connectors without giving meaning to an old ignored configuration key?

## Options

Enumerating eligible entries treats availability as intent. Reusing the MCP list conflates names that exist in both catalogs. Reading a new key without an explicit opt-in can silently activate old bytes. Another record or a per-entry version would repeat the selection or the Turn package.

## Criteria

Engineering Doctrine D-P4, D-P6 and D-P15, A-EVO-13–17, A-EVO-70–74, A-SUP-4–6, A-POL-39 and A-VLT-33 apply.

## Choice

Use the existing required-feature mechanism, as for `openkit.turn-files.given.v1`. The base Agent supplies the distinct Server entry IDs. The loaded setup and the confirmed catalog produce the scoped pins for one Turn. The Gateway checks the intersection of current selection and accepted pins, with current Worker audience and grants.

## Premises

The older Agent reader rejects unregistered required features but strips unknown top-level keys. JSONC edits operate on the source file. A Turn package already identifies its exact scoped version and binding revision.

## Effects

- `packages/config-schema/src/agent.ts`: `AuthoredAgentConfigSchema.requiredFeatures` and `connectors` identify an explicit base selection. An unmarked value is ignored without changing the source. A profile cannot override a marked selection.
- `packages/config-schema/src/schema-evolution.ts` and the mirror in `docs/core/contract-evolution.md`: the active `openkit.agent-connectors.v1` entry. `packages/config-schema/src/source-catalog.ts` excludes it from the source and catalog readers.
- `docs/core/retained-format-register.json`: `agentConnectors` records the reader boundary. No migration, backfill or downgrade to an all-eligible reader is authorized.
- `apps/nanocore/src/runtime/worker-turn-runner.ts`, `composition/diagnostics.ts` and `runtime/worker-supply.ts` under that source root: setup and execution recognize the feature and reject unavailable selections without returning a partial set.
- `packages/config-schema/src/agent-connectors.test.ts` and the NanoCore `config/agent-connector-selection.test.ts` and `contract/worker-connector-selection.test.ts` check opt-in, preservation and Turn selection.

## Reasoning

An ID supplies exactly the missing choice. The feature marker proves that an existing list was not just an unknown extension. Neither fact grants a Worker direct network access.
