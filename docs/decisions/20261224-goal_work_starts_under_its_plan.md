---
status: Accepted
id: goal_work_starts_under_its_plan
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "CLEAN-BASE-1222, 12-23 19:35Z: the additive optional field is agreed before the freeze; one function answers for every launch whether what admitted the Turn still allows it"
discussion: "Review of ccfd64fba by c5d9253c, questions on the intent of a Task and on a delayed launch"
supersedes: none
---

# The work of a Goal names its intent and starts only under its Plan

## Question

[The Coordinator of a Goal gives work to Workers](20261224-goal_gives_work.md) checks the Plan, the card and the intent when the Coordinator gives a Task. Two facts are lost after that moment. The stored Task names the Plan version but not the intent, and a person can change the intent while the Plan stays. A Task can also wait for a Host until the time of its Plan is over. What does a Task keep, and what is asked again before its Worker starts?

## Options

- Derive the intent from the Plan version. Rejected. A later intent does not end a Plan version, so the version does not tell which intent was current.
- Ask only the person again before a start, as before. Rejected. The person limited the work with the time of the Plan, and work that starts later is outside of that limit.
- Stop a running Worker when the time of its Plan is over. Rejected. No accepted text says so. Its Tools already end with the Plan.
- Store the intent revision with the Task, and ask one function before each start. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P6 and D-P15. Core anchors A-POL-85 and A-POL-91.

## Choice

- **The Task names its intent.** The stored link of a Task Thread to its card has the revision of the intent under which the newest message was given. `goal.read` shows it. The same words under a later intent ask for new work.
- **One question before each start.** `launch-permission.ts` answers whether what admitted a Worker Turn still allows it: the person, the occurrence of an Automation, and the approved Plan when the Coordinator gave the work. Execution asks before it looks for a Host, when it has one, and when the place is ready, just before the Worker gets the message. A refusal ends the Turn as failed with its own code: `workspace_access_denied` for the person, `goal_task_not_allowed` for the Plan. The Coordinator then wakes as after any other end.
- **Only work that the Coordinator gave** depends on the Plan. A person who writes to a Task Thread, and the Turn that brings the outcome of a request back to its Worker, start on the authority of the person. The Tools of that Worker stay inside the Plan.

## Premises

1. A record without an intent revision comes from an older release. Core shows that it is absent and does not guess it.

## Effects

- Retained format, one added optional field: `intentRevision` in the payload of `goal_card_tasks` (`StoredGoalCardTaskV1Schema`), also in a copy of a Workspace.
- `packages/protocol`: `GoalTaskLinkSchema` has the same optional field.
- `apps/nanocore/src/contract/a-goal-gives-work-to-a-worker.test.ts` owns the behavior.

## Reasoning

The start is the last moment at which Core alone decides whether work happens. Before it nothing outside has happened, so a refusal costs nothing and needs no inspection. After it the Worker has its own check at each Tool, and a new stop reason would need an accepted rule. One function keeps the two questions together, so a further reason to refuse a start has one place.
