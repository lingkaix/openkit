---
status: Accepted
id: worker_tool_discovery_call_records
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "CLEAN-BASE-1222 primary 6fea68ab, repair of review2-primary-fdea4d627 A1 and B1"
discussion: "CLEAN-BASE-1222 brief, tool servers lane"
supersedes: worker_tool_discovery
---

# Each use of mcp.call-tool has one record, and a name that no direct call can have

## Question

The superseded record gave a call through `_discovery` the protocol number `discovery:<type>:<number>`. A client can send that text as the number of a direct call, and then two calls get one name. It also left a use of `mcp.call-tool` that names no server of the Turn without a record. Which name and which record do these calls get?

## Options

- Refuse a direct call whose number starts with `discovery:`. Rejected. The protocol lets a client choose any text.
- Put the route into the name as a member of another JSON type. Chosen. A protocol number is a text or a number, never a list.
- Record a refused use under the server name that the model sent. Rejected. The record would name a server that the Turn does not have.
- Record it as a denied call of `_discovery` itself. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6 and D-P15. Core anchors A-PRT-104 and A-FLT-60.

## Choice

`mcp.call-tool` runs a call of the server and the Tool that it names, on the one path that every Tool call takes, with the same checks, approval, record and usage. In the name of that call, the list `["_discovery", number]` stands where a direct call has its protocol number. The name of a direct call does not change.

Each use of `mcp.call-tool` makes exactly one call record. When it names no server of the Turn, or its arguments do not have the right form, that is a denied call of `_discovery` without usage.

A list that Core answers from what it already knows makes no call record. Reading the definitions from a server is a contact, and that contact has its record.

## Premises

1. A harness counts its requests to each server alone, so one number can name a request to `_discovery` and another one to the server itself.
2. A list has no effect and gives no authority, so nothing has to find an earlier one.

## Effects

- `apps/nanocore/src/runtime/team-tools.contract.test.ts`: owns the three Tools, what a list tells, the ids of these calls, the record of each refusal and the one record of a contact.
- `apps/nanocore/src/runtime/worker-tool-call-identity.contract.test.ts`: states the member that names a call through `_discovery`.
- Archived Worker MCP Tool Supply specification of 2026-07-04: the contract test replaces the clause that makes each `mcp.list-servers` and `mcp.list-tools` a capability call. A list is recorded only when Core contacts the server for it. The private route `_list-servers` is not built again. The other clauses on the fallback still bind.

## Reasoning

The type of a JSON value is part of the canonical bytes from which the id is derived, so the two kinds of names cannot meet, whatever a client sends.
