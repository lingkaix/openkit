---
status: Accepted
id: worker_tool_call_identity
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "CLEAN-BASE-1222 primary 6fea68ab, repair of review2-primary-eb0b83c59 A1 to A4"
discussion: "CLEAN-BASE-1222 brief, conversations lane"
supersedes: none
---

# A Tool call of a Worker is named by its protocol number and its content

## Question

What makes two Tool calls of one Worker the same call, and what does a repeat of a call get?

## Options

- Name a call only by the frozen package, the server, the method and the number that the client gave it, as `legacy:docs/specs/20260703-worker_agent_capability.md` says. Rejected. A client that starts again inside a Turn counts from the start, so another call with a used number would share the record of the earlier one or be refused.
- Name a call only by its content. Rejected. An Agent may ask for the same thing twice, for example after a person refused it.
- Use both. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P13 and D-P15. Core anchors A-PRT-104 and A-FLT-60.

## Choice

The digest of the Tool name and its arguments joins the name from which the call id is derived. Only the call that stored its start has an effect. A repeat gets the request that its call raised or joined, whatever a person decided since; the answer of a call that succeeded; the stored code of a call that failed; and otherwise an unknown outcome.

A call keeps the request that holds it: the record of the call names the Item of that request and, for a question that joined another one, the request id that the Worker used. A question joins an equal question of the same Agent that waits in the same Thread.

The decision about a call that a person approved is stored in the write that starts its execution, for a refusal as well.

## Premises

1. The call record, the pending requests and the permission decisions of a Workspace are in one database, so one transaction writes the links.
2. The Item and the request id of a call record are existing fields. No stored shape changes.

## Effects

- `legacy:docs/specs/20260703-worker_agent_capability.md`, the derivation of the call id from `["mcp", packageSnapshotId, serverId, operation, protocolRequestId]`: the digest of the Tool name and arguments follows the last member. The derivation for an approved call does not change.
- `apps/nanocore/src/runtime/worker-tools.test.ts` proves the four outcomes of a repeat.

## Reasoning

The number of a protocol call is unique only inside one run of a client, and Core cannot see where such a run starts. The content tells a new call from a repeat without a new stored fact.
