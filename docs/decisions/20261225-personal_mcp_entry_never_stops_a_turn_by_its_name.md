---
status: Accepted
id: personal_mcp_entry_never_stops_a_turn_by_its_name
date: "2026-12-25"
level: L2
decider: engineer
ruling: "legacy:docs/decisions/20261001-sandbox_full_capability_rulings.md, ruling 4; its details by SUPERVISOR: SUP-CODEX-MCP-REVIEW-1225, SUP-CODEX-INVALID-MCP-1225, SUP-CODEX-REFUSAL-MEMBER-1225"
discussion: "CLEAN-BASE-1222 review-codex-mcp-collision-1225"
supersedes: "in part, three archived specifications: legacy:docs/specs/20260716-codex_worker_adapter.md (the refusal of a personal MCP entry that is not an HTTP entry, and its rename hint), legacy:docs/specs/20260716-pi_worker_adapter.md (the refusal of server names that share a normalized namespace), and legacy:docs/specs/20260703-worker_control_protocol.md (the rename warning of a refused turn.start)"
---

# The name of a personal MCP entry never stops a Turn

## Question

The engineer decided on 2026-10-01 that a native entry with a protected OpenKit id does not fail setup, and that the OpenKit entry wins. Later archived specifications still ordered a refusal for some names on Codex and Pi. Which rule holds, and what can still stop a Turn?

## Options

- Keep the refusals and ask the person to rename the entry. Rejected: it contradicts the ruling, and the person cannot find or correct the cause from the Web.
- Put the OpenKit entry over the personal entry of the same name on Codex. Rejected: Codex merges two entries of one name field by field, so a local program makes the result invalid, and tool limits of the person stay in force.
- Always give OpenKit entries a reserved prefix. Rejected on 2026-10-01, because it changes the tool names that the model sees in every session.
- Turn the personal entry off for the session, and use another name for the OpenKit entry only when Codex has the exact name already. Chosen.

## Criteria

- Ruling 4 of 2026-10-01, and rule DM-8 for the archived clauses.
- Doctrine D-P15: the Login and the values of a personal file stay protected.

## Choice

- An MCP entry of the person never stops a Turn by its name. The OpenKit entry wins, the personal entry is off for that session, a diagnostic warning or the log of the runtime says so, and no file of the person changes. Names that differ only in `-` and `_` count as one name on Codex and Pi, because they give the same tool names.
- Two limits stay, because they are rules of Codex: it refuses a configuration that it finds invalid, and it does not start a Thread when a personal entry with `required = true` cannot connect. The refusal then names the entry and one problem from a closed list. No text of Codex passes, because that text can repeat a value of the file.
- Codex with a native Login still refuses a personal `model_catalog_url`, because Codex sends the Login to that address.

## Premises

1. Codex 0.169 merges two MCP entries of one name field by field.
2. Core does not store the refusal of `session.open` or `turn.start`. It stores the message of the Turn error.

## Effects

- `packages/worker-shim/src/adapters/codex.ts` and `packages/pi-runtime-host/src/capability-mcp.ts` apply the rule. Their guides state it with its limits.
- `packages/worker-protocol/src/harness-control.ts`: `HarnessRefusedBodySchema` gets the optional member `nativeConfiguration`. Its member `diagnostics` stays readable, and no producer writes it.
- `apps/nanocore/src/runtime/worker-startup-refusal.ts` writes the sentence for the person.
- The named clauses of the three archived specifications no longer bind. Their other clauses do not change.

## Reasoning

A name is an accident that the person cannot foresee, so it must not cost a Turn. An invalid or unreachable required entry is a choice in the file of the person, and only the person can correct it. That is acceptable only when the answer says which entry it is and what is wrong with it.
