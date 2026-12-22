---
status: Accepted
id: worker_tool_call_identity_all_servers
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "CLEAN-BASE-1222 primary 6fea68ab, repair of review2-primary-cbe08939a A2"
discussion: "CLEAN-BASE-1222 brief, tool servers lane"
supersedes: worker_tool_call_identity_owner
---

# One rule names the Tool calls of a Worker, whichever server has the Tool

## Question

Core now serves the tool servers of a team to a Worker. Does a call of such a server keep the archived five-member name, or does it get the name that the calls of `openkit-work` have?

## Options

- Keep the archived name for the servers of a team. Rejected. A client that starts again inside a Turn reuses its numbers, so another call with a used number would find the record of the earlier one and never reach the server. The name also protects nothing more: an Agent that asks for something else after an uncertain answer can do that under the next number as well.
- Use the name of the calls of `openkit-work` for every server. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6 and D-P15. Core anchors A-PRT-104 and A-FLT-60.

## Choice

The digest of the Tool name and its arguments is part of the name of each Tool call that a Worker makes. A repeat of the same call finds its record, and a call whose end is unknown is not sent again.

A list of Tools that Core reads from a server for its own check answers no request of the Worker one to one, so it has no protocol number. Its record gets a new id. A list has no effect, so nothing has to find an earlier one.

## Premises

1. A protocol number is unique only inside one run of a client, and Core cannot see where such a run starts.
2. The id of a call record is an existing field. No stored shape changes. Records with the archived name stay as they are: a Turn of a Worker ends when Core stops, so no repeat looks for them after an upgrade.

## Effects

- `apps/nanocore/src/runtime/worker-tool-call-identity.contract.test.ts`, which names `A-PRT-104` and `A-FLT-60`: owns the rule for the Tools of every server that a Worker calls.
- `apps/nanocore/src/runtime/team-tools.contract.test.ts`: proves the same ids, the uncertain end and the unchanged id of an approved call for a server of the team.
- Archived Worker Agent Capability specification of 2026-07-03: the contract test replaces the exact five-member name from which the id of a Tool call is derived, for every server. The clauses on admission, attribution, uncertain work and accounting still bind.

## Reasoning

One rule for all servers keeps one call path. The content tells a new call from a repeat without a new stored fact.
