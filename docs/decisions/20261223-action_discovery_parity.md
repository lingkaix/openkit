---
status: Accepted
id: action_discovery_parity
date: "2026-12-23"
level: L1
decider: Builder of HUB-SPRINT-1222 with the SUPERVISOR
ruling: "HUB-SPRINT-1222, SUPERVISOR decisions of 2026-12-22 and the answer to its NEEDS-FORMAT of 2026-12-23: the stored additions are additive under DA-2 and land with their feature (ENG-FORMAT-OCP-1220, ENG-RC-DATA-1213)"
discussion: "Hub sprint design of 2026-12-21, parts 1 and 4; units U3, U4 and U8"
supersedes: action_discovery (only that finding an Action needs no right to run it; its identity, projection and pin rules stay in force)
---

# Let an outside agent find what it may call, run it once, and record finished work

## Question

A person connects an agent of their own to `/mcp`. What does this agent find, who decides that, how does a call that needs a person end, and how does the agent leave a record of work that it did elsewhere?

## Options

- Keep discovery and call as two decisions. Rejected. An agent then finds Actions that every call refuses, and the names, the counts and the texts tell it about rights that it does not have.
- Keep a list of permissions in the `/mcp` route. Rejected. A second decider can be out of date, and a right that ends would stay visible.
- Let the agent answer the approval, or send the call again after it. Rejected. The first gives the decision of a person to a model (A-PRT-58). The second makes the client responsible for exactly one effect.
- Record finished work as a Task or a conversation. Rejected. Both start an Agent, so the record of one piece of work would cause another one.
- One decision for discovery and call, one stored approval that holds the whole call, and three plain operations for the record. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6, D-P13 and D-P15. [Policy](../core/policy.md), [Mediation](../core/mediation.md#operation), [Pending Requests](../core/protocol.md#pending-request-semantics) and [Generative Apps](../core/generative-apps.md#durable-authority-and-lifecycle). Repository rules S-1, S-2, DA-2, DA-3 and Q-2.

## Choice

- The admission of an operation also answers whether the caller could call it now. The Tool list, the search with its counts and the contracts of `/mcp`, and `action.search` and `action.describe`, show only what passes. Everything else looks like something that does not exist. An Action whose call a person can approve is shown to the caller of that person, and not to a Worker, which cannot ask.
- An ordinary human Policy statement can prohibit `action.discover`, `action.read` or `action.execute`, or ask for an approval of `action.execute`, for people in one exact Workspace. The same check as for Tools reads it. `prohibit` wins.
- `action.call` runs the pinned Action through the ordinary record write of its App. The request ID is bound to the App, its first input and its first caller.
- A call that needs an approval checks its values first, so nobody is asked about a call that cannot run. It is then stored whole as an approval in a private Thread of the person. The answer of the person in OpenKit runs it once. Core admits the one who asked again and compares the identity and digest of each statement that asked for the approval. A change of a rule, also back to the same text, ends the approval without an effect.
- While a statement restricts Actions for a caller, `kernel.records.create` and `kernel.records.batch` refuse to create records in a collection that the App exports as an Action, and name `action.call`.
- `thread.message-append` records one message of a person or their agent as a finished Turn without an Agent, in an idle Thread. `artifact.import-inline` stores a small file with the command identity and the checks of `artifact.import`. `artifact.file-read` answers with the exact bytes of one named version.
- `openkit_guide` adds what the Workspace of the work holds: the overview of its Knowledge, its running Tasks and its pinned Skills. Each part is an ordinary read of the person at that moment, a part that fails is left out, and the whole has at most 8,192 bytes.

The nearest examples in the repository are the captured call of a Worker (`runtime/worker-tools.ts`), whose approval, claim and outcome are adopted as they are, and `artifact.import`, whose writer is used as it is. The bound launch of a Worker is not adopted for the approval: an outside agent has no launch, so the credential of the request takes its place.

## Premises

1. A changed Policy statement gets a new authoring time from its publisher, so its digest changes also when its text returns to an earlier form.
2. The record of an App write and the approval live in two databases. A claimed call without a recorded end is unknown, never repeated, and the App tells whether the record exists.
3. A Light App exports creates only, so `action.read` has nothing to read.

## Effects

- Operations: `thread.message-append`, `artifact.import-inline` and `artifact.file-read` are new and `release-coupled`. `action.call` runs. `action.search` and `action.describe` also need the present ability to call. `openkit_guide` takes an optional `workspaceId`.
- `operation-admission.ts` owns `callableOperations` and `mayAlsoCall`. `policy/action-conditions.ts` reads the human statements about Action rights, and `policy/statements.ts` accepts them.
- Stored data, additive under DA-2, no table, column or migration: the Pending Request variant `action.call` in `governed_intent_json`, Policy statements about Action rights, and command receipts named `thread.message-append`. [Retained formats](../core/retained-format-register.json) has a row for each.
- An older Core refuses both new forms. With such a Policy statement it refuses the whole Policy document, so the exposure check of a product operation ends as HTTP 500, and the log names the reason. An approval of an Action that is answered there runs nothing, and the Thread shows the call as failed. A deployment that stored such a statement cannot go back to an older Core. This is accepted while release candidate data is disposable.
- The guides of NanoCore, of its source and of the App API schemas.

## Reasoning

The value of the entry is that an agent can trust what it finds: a listed Action can be called, a call has one result, and a record that it leaves is as good as one that a person made. Each of these needs the decision at the place where the effect is admitted. Discovery therefore asks that same place instead of describing it.
