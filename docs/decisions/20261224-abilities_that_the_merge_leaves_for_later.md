---
status: Accepted
id: abilities_that_the_merge_leaves_for_later
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "Engineer 2026-12-24 01:13Z, ENG-MERGE-CORE-FIRST-1224: only the parts of the kernel, the foundation and the areas without compromise hold the merge; 01:28Z, ENG-GOAL-SHAPE-ONLY-1224: Goal mode keeps its present shape"
discussion: "capability list of the merge, rows 39, 46, 47, 52 to 55, 58 and 60"
supersedes: none
---

# Which abilities of 0.2.0-rc.4 come back after the merge

## Question

The new storage base moved every owner module, and the merge was measured against everything that 0.2.0-rc.4 could do. Some smaller abilities are not back yet. Which of them must be there before the merge to `main`, and what does OpenKit do without the others?

## Options

- Wait for all of them. Rejected. The base would stay apart from `main` for days, and other work would continue on the old one.
- Merge, and call the missing abilities equal. Rejected. A person who used one of them has to know that it is gone.
- Let an ability hold the merge only when its absence lets something happen that must not happen, leaves data or a Sandbox without a way out, or lacks a mechanism that later work stands on. Record the others here. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P5, D-P13 and D-P15; the sections "Ranked trade-offs" and "Non-goals".

## Choice

These abilities come later. Until then OpenKit refuses, waits for a person or shows less, and nobody gets more rights than before.

- **Administration.** The Assistant can repair the rule that a Worker needs to read the one repository of its Workspace. Every wider correction of a configuration waits for a person.
- **Policy gates.** A saved gate stops a call to an outside tool. An Agent as the one who decides about a gate does not come back yet.
- **Secrets.** The Sandbox itself does not deliver a secret (`20261224-sandbox_provider_delivery_comes_later.md`), and nobody delivers one by hand into a running Sandbox (`20261224-a_person_takes_a_secret_back_from_one_worker.md`).
- **Goals.** The Coordinator does not write Policy inside its Goal, has no Tools for credentials and runtime evidence, does not show its Tool calls in the Thread, and does not use Knowledge Sources as proof of completion. A Goal shows the permission that its Worker waits for. When Knowledge behind an earlier answer of the Coordinator changed, it is not told.
- **Knowledge.** The daily maintenance does not learn from conversations, `knowledge.ask` does not use the Knowledge of the server, and the use of Knowledge and Memory has no usage records. A busy maintenance says that it did not take a message.
- **Assistant.** It does not get the overview of the notebook before each answer, and it searches older conversation by the text, not by a pattern.
- **Views.** A Thread does not show the place in the queue, the environment of a run, the waiting requests of the Tasks of a Goal, the usage, a change of the model and the Policy result of a Tool call. The search of the App does not find text Items.
- **Operation.** A message to a Thread whose Worker still ends is refused after 20 seconds instead of waiting, a refused release has no second attempt, and a cancel notification of a Worker call has no effect.

The files that a Worker changed are not yet a review (`20261224-changed_worker_files_are_not_yet_a_review.md`), and one Workspace has no offline command (`20261224-one_workspace_has_no_offline_command.md`).

## Premises

1. Every operation id of 0.2.0-rc.4 is still in the catalog, so a caller gets an answer and not an unknown operation.
2. Each point was compared in the code of both versions. A point under "Operation" was not proved by a run.

## Effects

- The notes of the next release name these abilities as known gaps.
- No contract and no stored shape changes. The clauses of the archived documents about these abilities keep their force until a successor lands (DM-8).

## Reasoning

A missing view costs a person a look at another place. A missing gate, a missing deletion or a Sandbox that nobody ends costs trust or data. The line between the two decides what holds the merge, and not how many points are open.
