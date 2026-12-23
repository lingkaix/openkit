---
status: Accepted
id: action_discovery_parity
date: "2026-12-23"
level: L1
decider: Builder of HUB-SPRINT-1222 with the SUPERVISOR
ruling: "HUB-SPRINT-1222, SUPERVISOR decisions of 2026-12-22 and the answer to its NEEDS-FORMAT of 2026-12-23: the stored additions are additive under DA-2 and land with their feature (ENG-FORMAT-OCP-1220, ENG-RC-DATA-1213); the order of overlapping requests by the direction of 2026-12-23 after an independent proposal (SUP-HUB-A4-DIRECTION-1223, ENG-TRADEOFF-1222)"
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
- Decide again as the last step before the reply, and answer again when anything changed. Built and rejected. The facts are loaded before they are evaluated, so a change between the two still passes, and each further check only moves that gap. No reader can tell such an answer from one that left a moment earlier.
- Count every change of rights in memory and compare the count at the reply. Rejected. Each writer that can end a right must report it, and one that does not fails without a sign. The gain is only the order of two overlapping requests.
- One decision for discovery and call, one stored approval that holds the whole call, and three plain operations for the record. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6, D-P13 and D-P15. [Policy](../core/policy.md), [Mediation](../core/mediation.md#operation), [Pending Requests](../core/protocol.md#pending-request-semantics) and [Generative Apps](../core/generative-apps.md#durable-authority-and-lifecycle). Repository rules S-1, S-2, DA-2, DA-3 and Q-2.

## Choice

- The admission of an operation also answers whether the caller could call it now. The Tool list, the search with its counts and the contracts of `/mcp`, and `action.search` and `action.describe`, show only what passes. Everything else looks like something that does not exist. An Action whose call a person can approve is shown to the caller of that person, and not to a Worker, which cannot ask.
- An ordinary human Policy statement can prohibit `action.discover`, `action.read` or `action.execute`, or ask for an approval of `action.execute`, for people in one exact Workspace. The same check as for Tools reads it. `prohibit` wins.
- `action.call` runs the pinned Action through the ordinary record write of its App. The request ID is bound to the App, its first input and its first caller.
- A call that needs an approval checks its values first, so nobody is asked about a call that cannot run. It is then stored whole as an approval in a private Thread of the person. The answer of the person in OpenKit runs it once. Core admits the one who asked again and compares the statements that asked for the approval, and the number of Policy writes recorded then (A-POL-105). Each change of the Policy, also one that is taken back, ends the approval without an effect. The person or the agent then asks again with a new request ID.
- One call at a time runs under a request ID of an App. The order is held in the one Core process that owns the Data Root; what an earlier call left is in the App or in the approval, so the order needs no record of its own. When two people use one ID at the same moment, one of them has it and the other one gets a conflict at once, so nobody is asked about a call that can never run. A call looks for the record of the App before the approval, because an approval whose end could not be stored still has its record there.
- While a statement restricts Actions for a caller, `kernel.records.create` and `kernel.records.batch` refuse to create records in a collection that the App exports as an Action, and name `action.call`.
- `thread.message-append` records one message of a person or their agent as a finished Turn without an Agent, in an idle Thread. `artifact.import-inline` stores a small file with the command identity and the checks of `artifact.import`. `artifact.file-read` answers with the exact bytes of one named version.
- `openkit_guide` adds what the Workspace of the work holds: the overview of its Knowledge, its running Tasks and its pinned Skills. Each part is an ordinary read of the person at that moment, a part that fails is left out, and the whole has at most 8,192 bytes.
- An answer is correct when it was true at some moment between the arrival of its request and its reply. A request and a change of rights that overlap may come in either order; a request that is sent after Core answered the change uses the new rights. Each request therefore loads the authority facts once, after it arrived, and decides with them; nothing keeps these facts for another request (A-POL-23). Three parts follow from it. Discovery of operations (the Tool list, the search and the contracts) tells texts of the release and no data of a Workspace, so it needs nothing more. A read of Workspaces is admitted once more after its data is collected: what lies in a Workspace that the caller may no longer read is left out or the read is refused, and a read on wider rights than the caller has now is refused as `access_changed`, so no answer holds what was written after the right ended. The Actions of an App are content of a Workspace too, so `action.search` and `action.describe` ask again after their read whether the caller may call, and show nothing when that ended. The writer of a change reads the membership again in its own transaction (A-STO-14). A change that was admitted before a Token or an administrator right ended may still finish; one that is sent after that is refused and stores nothing. A Worker is checked against its launch as before.
- `/mcp` writes the Audit record of a call before the reply leaves, and tells the answer that it has. It does not decide again after the record.

The nearest examples in the repository are the captured call of a Worker (`runtime/worker-tools.ts`), whose approval, claim and outcome are adopted as they are, and `artifact.import`, whose writer is used as it is. The bound launch of a Worker is not adopted for the approval: an outside agent has no launch, so the credential of the request takes its place.

## Premises

1. A Policy revision in this repository is a digest of the content, so it is the same again after a change that is taken back. The recorded Policy writes only grow in number. An operator can load an older admitted file by hand without a new record, so the statements are compared too.
2. The record of an App write and the approval live in two databases. A claimed call without a recorded end is unknown, never repeated, and the App tells whether the record exists.
3. A Light App exports creates only, so `action.read` has nothing to read.

## Effects

- Operations: `thread.message-append`, `artifact.import-inline` and `artifact.file-read` are new and `release-coupled`. `action.call` runs. `action.search` and `action.describe` also need the present ability to call. `openkit_guide` takes an optional `workspaceId`.
- `operation-admission.ts` owns `callableOperations`, and decides for a read that shows Actions whether the caller may call them (`mayCallActions`), at the start and in each `recheckAdmission`. The admission of `prepareOperation` holds the one rule for the content of a read, for JSON operations, the file routes and `/mcp`: it checks a read of one Workspace again before the answer starts and gives every route `recheckAdmission`; a read of several Workspaces ends with `stillReadableWorkspaces`. The export of a Knowledge package uses it for each part that it sends, so an export stops when the right ends. The download of an Artifact version, a backup or an archive sends bytes that were fixed before its request was admitted, so it is checked before the first byte only. `policy/action-conditions.ts` reads the human statements about Action rights, and `policy/statements.ts` accepts them.
- Stored data, additive under DA-2, no table, column or migration: the Pending Request variant `action.call` in `governed_intent_json`, Policy statements about Action rights, command receipts named `thread.message-append`, and receipts named `action.call` in the database of an App. [Retained formats](../core/retained-format-register.json) has a row for each.
- An older Core refuses both new forms. With such a Policy statement it refuses the whole Policy document, so the exposure check of a product operation ends as HTTP 500, and the log names the reason. An approval of an Action that is answered there runs nothing, and the Thread shows the call as failed. A deployment that stored such a statement cannot go back to an older Core. This is accepted while release candidate data is disposable.
- The guides of NanoCore, of its source and of the App API schemas.

## Reasoning

The value of the entry is that an agent can trust what it finds: a listed Action can be called, a call has one result, and a record that it leaves is as good as one that a person made. Each of these needs the decision at the place where the effect is admitted. Discovery therefore asks that same place instead of describing it. The order of requests that overlap a change is not one of these needs. A run in which every state is perfect costs more parts that can fail, and an ordinary failure does not reach the difference.
