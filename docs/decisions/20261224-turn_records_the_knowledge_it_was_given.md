---
status: Accepted
id: turn_records_the_knowledge_it_was_given
date: "2026-12-24"
level: L2
decider: engineer, through the format grant for v0.2.0; the direction by the SUPERVISOR
ruling: "SUP-ROW51-DIRECTION-1224 and ENG-FORMAT-GRANT-020-1224"
discussion: "CLEAN-BASE-1222 plan row 51, after two rejected repairs; clean-room report cleanroom-row51-1224"
supersedes: none
---

# A Turn records the Knowledge that it was given

## Question

An answer of the Assistant can rest on a page of a notebook. When that page is withdrawn, no later run may get the answer again. How does a later run know what an earlier answer rests on, and what happens to the conversation?

## Options

- Read the citations out of the text of the answer. Rejected. The model writes that text. It can leave a page out, or write a paragraph that looks like a citation. Finding the text also needed a scan of every Thread of the Knowledge Manager.
- Store the structured citations. Rejected. The model still chooses them, so a page that was used and not named stays unknown.
- Copy the pages of each Turn to every later Turn. Rejected. The copies grow with the conversation, and they are a second home of the same fact.
- Never use an answer again that used Knowledge. Rejected. A question about an answer that still holds would find nothing.
- Record every page when it is given, on the Turn that asked. Chosen.
- For the conversation: refuse every later message, as before. Rejected. One ordinary edit of a page would end the conversation of a person, who has only one in each Workspace.
- For the conversation: leave out only the Turn whose page was withdrawn. Rejected. A later answer can repeat an earlier one, and no record tells which one did.
- For the conversation: go on with the words of the person alone, and say so. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6 and D-P15. Core anchors A-POL-59, A-POL-122 and A-POL-123.

## Choice

- **Record.** A search records the pages that it selects, as before. The overview of a notebook is recorded in the same retrieval trace when it is given to the Knowledge Manager for a question, or to a Worker with its message. What `thread.history.read` shows of an answer is recorded with the pages behind that answer. The Turn names each trace, so that Core notices a lost one ([own decision](20261224-turn_names_its_retrieval_traces.md)).
- **Check.** A later run reads only the traces of the Turns that it uses again. A page holds while it is open and has the same bytes. The overview also holds while every line that it had is still in it, because each new page adds a line. A trace or a notebook that cannot be read is an error, and the run is refused.
- **Restart.** When a page does not hold any more, Core stores one Item of the type `status` in the running Turn. From then on, every run gets only the words of the person from before that Item, and everything after it.
- **During a run.** What the run was given itself is checked in the same way before each model call and before its answer is stored. A page that changes meanwhile refuses that run. What the run changed itself, through `knowledge.tell` or `memory.tell`, is no reason to refuse it.
- **Stored format.** `selected[].reference.objectId` of a retrieval trace also accepts `index`, the overview. Requests, responses, pinned pages, excluded pages and Proposals still refuse it. The id of the new Item is derived from `["context-restart", turnId]`, and later runs find the restart by it.

## Premises

1. A model can rest an answer on everything that it was given, whether it says so or not.
2. A retrieval trace never changes after it is written, and its Turn owns it.

## Effects

- `KnowledgeRetrievalTraceSchema` and `KnowledgeRetrievalTraceReaderSchema` in `packages/protocol/src/models/knowledge-records.ts`: the page ids of `selected`.
- `apps/nanocore/src/runtime/core-run-turns.ts`: the derived Item id `context-restart`.
- `apps/nanocore/src/knowledge/knowledge-given.ts` owns the record and the check, `apps/nanocore/src/internal-agents/rolling-context.ts` the restart, and `apps/nanocore/src/internal-agents/history-tool.ts` which earlier answers are shown.
- `apps/nanocore/src/conversation/assistant-drops-withdrawn-knowledge.contract.test.ts` owns the behavior.

## Reasoning

The Knowledge Manager already compares everything that it was given, and not what it cited, before its answer leaves. A later run needs the same set, so the same moment has to record it. The restart keeps the cost of a complete record small: without it, every page more in the record would be one more way to lose a conversation.

Two limits stay. A trace that is already stored protects the pages of its search, but an answer from before this change that used only the overview has no record of it, and that record cannot be rebuilt. And `knowledge.tell` and `memory.tell` answer with a summary that the Knowledge Manager wrote, without a record of the pages behind it on the Turn that asked; the Goal Coordinator does not check its earlier answers either. Both are open findings.
