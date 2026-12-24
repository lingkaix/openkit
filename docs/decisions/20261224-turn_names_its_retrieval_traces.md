---
status: Accepted
id: turn_names_its_retrieval_traces
date: "2026-12-24"
level: L2
decider: engineer, through the format grant for v0.2.0; the standard by the CLEAN-BASE-1222 primary 6fea68ab
ruling: "ENG-FORMAT-GRANT-020-1224; CLEAN-BASE-1222, 12-24 05:01Z, 05:10Z and SUP-ROW51-LEGACY-1224: the database of the Turn knows which record proves what the Turn was given, a lost record refuses, a Turn from before this change is not read as given nothing, and a Core that does not know the field refuses the Turn"
discussion: "CLEAN-BASE-1222 plan row 51, finding A2 of review2-bk-303629fe8; format review by c5d9253c"
supersedes: none
---

# A Turn names the retrieval traces of what it was given

## Question

What a Turn was given of Knowledge is recorded in files, the [retrieval traces](20261224-turn_records_the_knowledge_it_was_given.md). A file can be lost. A folder without files then looks like a Turn that was given nothing, and the next run is not told that a page behind the answer was withdrawn. How does Core know that a trace is missing?

## Options

- Use a record that exists. Rejected, because none fits. The first Item of a Knowledge Manager Turn names the Turn that asked, but not what it was given, and a search has no such Item. The checkpoint and the Context Package of a Worker name its first search alone, and other agents have neither. `internalExecution` is public, no Worker has it, and it is written before anything is given. `externallyInfluenced` says nothing about the pages.
- One digest over all traces of the Turn. Rejected. It cannot tell a file that was written before a crash, and never given, from one that belongs to the Turn.
- Only a flag that something was given. Rejected. A trace that was replaced, or one of two that was lost, would pass.
- A list of each trace with the digest of its file, on the Turn. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6 and D-P15. Core anchors A-POL-59 and A-POL-123; `A-EVO-17`, `A-EVO-48`, `A-EVO-64` and `A-EVO-65` in Contract Evolution.

## Choice

- The stored record of a Turn has `knowledgeTraces`: the id and the digest of each of its retrieval traces. A new Turn has an empty list, so "was given nothing" is a stored fact.
- Core stores the trace, then names it on the live Turn, and only then gives the pages to a model or a Worker. When one of these steps fails, nothing is given.
- Every reader takes the named files alone. A file that is lost or has other bytes never reads as nothing given. A file that no Turn names was never given.
- Every Turn with the list requires the new registered feature `openkit.turn-knowledge.v1`, also when the list is empty, and no other Turn does. A Core that does not know the feature refuses the Turn. A list without the feature is refused too.
- A Turn with the feature and without the list lost it. Like a lost file, that is a fault of the storage and no reason to refuse a conversation: Core logs it, a later run is told that the sources of the answer cannot be checked, and a backup names what is lost. Such a Turn takes no new trace.
- A Turn without both comes from before this change. Its conversation goes on as before, and nobody is told anything about it. No stored data is converted.
- The list is private. It is no part of the public Turn or of an event. An export says what happened and carries neither the list nor the feature. A backup carries both, and names a trace that is lost.

## Premises

1. The file of a trace never changes after it is written.
2. A Turn takes no new trace after it ended.

## Effects

- `apps/nanocore/src/storage/retained-work-metadata-v1.ts`: `knowledgeTraces`, the allowed value of `requiredFeatures`, and the rules for both.
- `packages/config-schema/src/schema-evolution.ts` and `docs/core/contract-evolution.md`: the entry `openkit.turn-knowledge.v1`.
- `docs/core/retained-format-register.json`: the family "Thread and Turn records".

## Reasoning

The Turn owner is the only one that knows a Turn for certain, and it already writes its row in one transaction. The digest makes the file as good as a row, without a second copy of its content. A Turn from before this change has no list, also in a backup that is restored later. The missing feature tells it from a Turn that lost its list.
