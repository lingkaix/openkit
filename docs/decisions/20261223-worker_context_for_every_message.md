---
status: Accepted
id: worker_context_for_every_message
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "CLEAN-BASE-1222 primary 6fea68ab, order of 12-23 on what a Worker can read before it works"
discussion: "capability-gaps-1223, rows 4 and 24; review2-primary-31ab55ef0, findings A1 and A2"
supersedes: none
---

# Every Worker that gets a message gets the knowledge that fits it, and a Turn names its accepted model

## Question

The archived specification of the Worker Context Package gives selected Knowledge pages to a direct Task only. A message from a conversation, the next message to the Worker of a Thread and an Automation got them only when a person had asked for a selection, which no entry offers. What does a Worker read before it works, and what happens when a part of that is not there?

A person can also leave the model to the default. The default can change before the work starts, or before the person sends the same request again. Which model does the work use, and what does the answer say?

## Options

- Keep the selection for direct Tasks. Rejected. The agent works without the right knowledge in exactly the entries that people use most.
- Have the Worker ask for everything. Rejected as the only way. It costs a round before each piece of work, and a Worker does not know what it could ask for.
- Select for every Turn that brings a message. Chosen.
- Refuse the work when the search or the notebook is not available. Rejected. The Worker can ask later with its Tool, and the package says what is missing.
- Resolve the default model again when the work starts. Rejected. The person would get another model than the one that was accepted.
- Store the accepted model with the Turn. Chosen.

## Criteria

Engineering Doctrine D-P2, D-P6 and D-P13. The requirement of `docs/core/work-model.md` that Core supplies selected Knowledge through prepared Context Packages, and `docs/core/knowledge.md` on what proves a delivery.

## Choice

Each Worker Turn that brings a message of a person gets an overview of the notebook of its Workspace, the pages that Core finds for the message, the Material of the Thread and the Artifacts that the person selected. The number of pages stays the archived one. Core reads all of it with the rights of the person whose work it is, less what the rules of the Thread close to the Agent. An Agent that may work for a Thread but not read it starts with the message alone. When the search or the notebook is not available, the work starts without that part, and the package names it as unavailable. A Worker does not get the overview of the notebook of the server. Only administrators read that notebook, and a Worker of an administrator writes into a Thread that the whole Workspace can read.

The Material of a Thread leaves its queue after the Host acknowledged the start of the Turn. Work that failed before that keeps its Material.

A message that only points to Artifacts is a message. The Worker is told which ones it got.

A Worker Turn keeps the logical model that was accepted, chosen or by default. The work runs with that model, and a repeat of the request answers the same one. The identity of a request keeps what the person sent, so an open choice and a named model are two requests.

## Premises

1. The trace beside the package proves what a Worker got. A search result alone does not.
2. A Tool of the Worker answers a question to the Knowledge Manager while it works.

## Effects

- `legacy:docs/specs/20260703-worker_context_package.md`: this record replaces the clauses that limit the Knowledge selection to a direct Task, that refuse the start when pages or the search are not available, and that add the overview of the Server scope for an administrator. Its other clauses on the package, the trace and the budget stay.
- `packages/protocol/src/models/turn.ts` and `apps/nanocore/src/storage/retained-work-metadata-v1.ts`: a Turn gets the optional field `logicalModelId`. Absence means that no model was recorded.
- `docs/core/retained-format-register.json`: the family "Worker Context Packages and their delivery records" is new.
- `apps/nanocore/src/runtime/worker-context.contract.test.ts`: owns what a Worker gets to read.
- `apps/nanocore/src/conversation/conversation-gives-work-to-a-worker.contract.test.ts`: owns the accepted model and a message without words.

## Reasoning

OpenKit is worth something to a team when its agents get the right knowledge without a person who carries it to them. A selection that most entries never reach does not do that. The other parts only keep the promise honest: a missing part is named, and what was accepted is what runs.
