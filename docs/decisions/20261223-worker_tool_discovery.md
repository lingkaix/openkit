---
status: Accepted
id: worker_tool_discovery
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "CLEAN-BASE-1222 primary 6fea68ab, fallback server of the tool servers lane"
discussion: "CLEAN-BASE-1222 brief, tool servers lane"
supersedes: none
---

# The fixed discovery Tools run a call on the same path as the server itself

## Question

A real Worker mounts `openkit-work` and one fixed server `_discovery`, and it reaches every other server through the three Tools of `_discovery`. How does Core name and record what happens through them?

## Options

- Forward each request as a new HTTP request to the route of the server, as the earlier product did. Rejected. It serializes and parses each call twice, and it needs its own rules for errors and cancellation.
- Record a use of `mcp.call-tool` as a call of its own beside the call of the server. Rejected. One effect would have two records.
- Run the call of the named server directly, on the one path that every Tool call takes. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6 and D-P15. Core anchors A-PRT-104 and A-FLT-60.

## Choice

`mcp.call-tool` is a call of the server and the Tool that it names, with the same checks, approval, record and usage. Its protocol number gets the prefix `discovery:<type>:`, because a client counts its requests to each server alone.

A list that Core answers from what it already knows makes no call record. Reading the definitions from a server is a contact, and that contact has its record.

## Premises

1. A harness keeps the definitions of its native Tools for a whole conversation, so the surface that it mounts has to stay small and fixed.
2. A list has no effect and gives no authority, so nothing has to find an earlier one.

## Effects

- `apps/nanocore/src/runtime/team-tools.contract.test.ts`: owns the three Tools, what a list tells, the ids of these calls, their refusals and the one record of a contact.
- `apps/nanocore/src/runtime/worker-tool-call-identity.contract.test.ts`: states the number of a call that came through `_discovery`.
- Archived Worker MCP Tool Supply specification of 2026-07-04: the contract test replaces the clause that makes each `mcp.list-servers` and `mcp.list-tools` a capability call. A list is recorded only when Core contacts the server for it. The private route `_list-servers` is not built again. The other clauses on the fallback still bind.

## Reasoning

The record of a call answers what was done and what it cost. One path for all calls keeps that answer in one place, and a list that reads only Core changes nothing and costs nothing.
