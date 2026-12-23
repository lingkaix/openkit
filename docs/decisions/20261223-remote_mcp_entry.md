---
status: Accepted
id: remote_mcp_entry
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "CLEAN-BASE-1222 primary 6fea68ab, order for the entry of the external agents of a person"
discussion: "CLEAN-BASE-1222, capability gap row 1"
supersedes: none
---

# An outside agent works through the ordinary admission of its person

## Question

A person connects an agent of their own to `/mcp` with a Token. How does Core serve that agent, tell what it sent apart from what the person wrote, and give a change that names its request only in an HTTP header an identity?

## Options

- Give the entry its own checks and its own way to the owners of the operations. Rejected. Two paths of authority can disagree.
- Keep a session for each connected client. Rejected. A session would be a second place where access has to end.
- Serve each message alone, and run each Tool call through the one invoker with the caller of the Token. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P8 and D-P15. Core anchors A-PRT-45, A-PRT-46 and A-POL-45.

## Choice

Each message is authenticated again, and each Tool call is an ordinary call with model delivery. The call carries the fact that it came by remote MCP. The owner that stores its words keeps that fact on the Item, on the Turn or on the notebook revision.

`openkit_call` takes `requestId` beside `input`. An operation that has `requestId` in its input can take it there, and two different ones are refused.

The server Audit has one record for each Tool call and one for each message without a Tool call. A record that cannot be written never changes the answer: a call that was done stays done, and the agent reads that its record is not confirmed.

## Premises

1. A client can send more than one Tool call in one connection, and only a record for each call tells what was done.
2. An outside agent reads other sources, so its words are not proved to be those of the person, also when its Token acts as that person.

## Effects

- `apps/nanocore/src/remote-mcp-routes.test.ts`: owns the entry, its Tool list, its refusals, the end of access on an open connection, its Audit records and the influence fact.
- `apps/nanocore/src/operation-contract.ts`: a call carries the optional fact `ingress`, which only this entry sets.
- `skills/openkit-ops/references/nanocore-deployment-modes.en.md`: tells an operator about the identity of a request and the answers after access ended.
- Archived Remote MCP Interface specification of 2026-10-02: the test above replaces its clauses on the request identity of a call and on one Audit record for each HTTP request. Its other clauses still bind.

## Reasoning

One admission for every entry means that a Token, a membership or a switch ends in one place. The influence fact is stored where the words are stored, so later work can read it without knowing the entry.
