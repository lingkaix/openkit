---
status: Accepted
id: harness_refusal_diagnostics
date: "2026-12-30"
level: L2
decider: SUPERVISOR with LINE-M under ENG-FORMAT-GRANT-020-1224
ruling: "Sprint 9 D53, D54, D77, D113 and D136. LINE-M 77d5c108 approved retiring the descriptive warning."
discussion: "Sprint 9 format review, December 29, Harness configuration refusals"
supersedes: "personal_mcp_entry_never_stops_a_turn_by_its_name (only the diagnostics sentence in Effects)"
---

# Retire the configuration collision warning from Harness refusals

## Question

How should a reader handle an earlier refusal that included a warning about the name of a personal MCP entry?

## Options

- Keep the warning tuple in the output schema. A Worker could still send a refusal detail that no current adapter produces.
- Reject the entire earlier refusal. The reader would lose its original reason.
- Drop the extra description when reading the refusal and keep the current output schema strict.

## Criteria

Engineering Doctrine D-P4, D-P6 and D-P15. Readers must preserve the reason for a refusal. The Harness must keep private adapter details out of its reply.

## Choice

The Harness omits `diagnostics`. The descriptive reader drops this field with other unknown descriptions and keeps the recognized fields of the refusal.

## Premises

A name collision with a personal MCP entry no longer stops a Turn. An invalid configuration or an unreachable required entry can still prevent startup. A reader can identify the refusal from its reason and the current operation-specific fields.

## Effects

Only the sentence about `diagnostics` in the [earlier MCP decision](20261225-personal_mcp_entry_never_stops_a_turn_by_its_name.md) is superseded. In `packages/worker-protocol/src/harness-control.ts`, `HarnessRefusedBodySchema` and `isHarnessResultBodyValid` exclude the old member from current replies. `parseHarnessResultBody` still reads a descriptive refusal carrying that member. Checks on the reason, operation, `nativeConfiguration`, `skillSupply` and `startupFailure` remain in force.

## Reasoning

A warning about a name cannot explain a current startup failure. Removing the special decoder lets the existing reader keep the reason without forwarding the warning or any additional private detail.
