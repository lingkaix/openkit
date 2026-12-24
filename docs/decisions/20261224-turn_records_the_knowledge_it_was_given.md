---
status: Accepted
id: turn_records_the_knowledge_it_was_given
date: "2026-12-24"
level: L2
decider: engineer, through the format grant for v0.2.0; the direction by the SUPERVISOR
ruling: "SUP-ROW51-NOTIFY-1224 (engineer direction of 12-24, which replaces SUP-ROW51-DIRECTION-1224), its clarification of 12-24 06:2xZ, and ENG-FORMAT-GRANT-020-1224"
discussion: "CLEAN-BASE-1222 plan row 51, after two rejected repairs; clean-room report cleanroom-row51-1224"
supersedes: none
---

# A Turn records the Knowledge that it was given

## Question

An answer of the Assistant can rest on a page of a notebook. The page can be changed or withdrawn later, or while the run still works on the answer. The guarantee stands at the point of use: the agent works from the latest version, or it is told that it does not. How does a run know what an earlier answer rests on, and what happens then?

## Options

For the record:

- Read the citations out of the text of the answer. Rejected. The model writes that text. It can leave a page out, or write a paragraph that looks like a citation. Finding the text also needed a scan of every Thread of the Knowledge Manager.
- Store the structured citations. Rejected. The model still chooses them, so a page that was used and not named stays unknown.
- Copy the pages of each Turn to every later Turn. Rejected. The copies grow with the conversation, and they are a second home of the same fact.
- Record every page when it is given, on the Turn that asked. Chosen.

For a page behind an earlier answer:

- Refuse every later message, as before. Rejected. One ordinary edit of a page would end the conversation of a person, who has only one in each Workspace.
- Start again without the earlier answers, and hide them from the agent. Rejected. An answer that reached the conversation cannot be taken back, so hiding it protects nothing, and the agent loses what it still needs.
- Keep the answers and say nothing. Rejected. The model would repeat an old text as the current one.
- Keep the answers, and tell the model which of them rest on which changed or withdrawn pages. Chosen.

For a page that this run was given itself:

- Publish the answer and tell the next run. Rejected. A-POL-121 and A-POL-122 do not let a run publish on a source that changed or went away during the run.
- Refuse the message in every case. Rejected. The run can read the new text, and it often has the budget for it.
- Have the model read a changed page again, once, and refuse only when that does not help. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6 and D-P15. Core anchors A-POL-59, A-POL-121, A-POL-122 and A-POL-123.

## Choice

- **Record.** A search records the pages that it selects, as before. The overview of a notebook is recorded in the same retrieval trace when it is given to the Knowledge Manager for a question, or to a Worker with its message. What `thread.history.read` shows of an answer is recorded with the pages behind that answer. The Turn names each trace, so that Core notices a lost one ([own decision](20261224-turn_names_its_retrieval_traces.md)).
- **States.** A page is withdrawn when it was removed or forgotten, or when it is closed to the readers of the answer or to a model, also through what it rests on. A page that is open and has another text is changed. An overview that keeps every earlier line, in the same order and as often, is not changed: each new page adds a line to it.
- **Earlier answers.** They stay in the conversation and in the context of the model. Beside the message of the person, the model gets a list of the earlier answers whose pages were changed or withdrawn since, the newest first and bounded, with at most ten pages of each, and it is told when the list is not complete. `thread.history.read` says the same beside each answer that it shows. Nothing is hidden, nothing starts again, and no message is refused for it.
- **Lost record.** When nobody can tell what an answer rests on, because its record or the notebook cannot be read, the model is told that the sources of this answer cannot be checked. Core logs the loss, and a backup names what is lost.
- **This run.** When the model stops, Core compares every page that the run was given itself with the notebook of this moment. When somebody else changed one, the model is told once, and it reads again and answers in the same Turn. A changed page counts as read again only when the model was really told about it, and a Tool call that got the new text returned a result to the model. When the page was withdrawn, or when the model did not get the new text, the answer is not published. The refusal `knowledge_changed` names the pages, and the person can send the message again. What the run changed itself through `knowledge.tell` or `memory.tell` is no reason, and neither is a page that stands only behind an earlier answer.
- **Stored format.** `selected[].reference.objectId` of a retrieval trace also accepts `index`, the overview. Requests, responses, pinned pages, excluded pages and Proposals still refuse it.

## Premises

1. A model can rest an answer on everything that it was given, whether it says so or not.
2. A retrieval trace never changes after it is written, and its Turn owns it.

## Effects

- `KnowledgeRetrievalTraceSchema` and `KnowledgeRetrievalTraceReaderSchema` in `packages/protocol/src/models/knowledge-records.ts`: the page ids of `selected`.
- `apps/nanocore/src/knowledge/knowledge-given.ts` owns the record and the comparison, `apps/nanocore/src/internal-agents/rolling-context.ts` what a model is told beside the message, `apps/nanocore/src/internal-agents/history-tool.ts` what it is told beside a shown answer, and `apps/nanocore/src/conversation/assistant-reply.ts` the check of a running answer.
- `apps/nanocore/src/conversation/assistant-names-changed-knowledge.contract.test.ts` owns the behavior.

## Reasoning

Harm is stopped where a stale fact is used, not where it is remembered. The Knowledge Manager already compares everything that it was given, and not what it cited, before its answer leaves. A later run needs the same set, so the same moment has to record it. The record then tells the model what its answers rest on, and the model has the Tools to look again. Retrieval gives a withdrawn page to nobody, as before.

Limits stay. `knowledge.tell` and `memory.tell` answer with a summary that the Knowledge Manager wrote, without a record of the pages behind it on the Turn that asked. The Goal Coordinator is not told about its earlier answers. An answer whose sources could not be checked leaves no mark on the Turn that read it through `thread.history.read`. All three are open findings.
