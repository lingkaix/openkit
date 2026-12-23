---
status: Accepted
id: goal_gives_work
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "state-t1-1222, row 30: the direction of plan-goal-gives-work-1224 is right; policy.write and the Vault Tools of the Coordinator stay out"
discussion: "CLEAN-BASE-1222 plan row 30, brief goal-gives-work-1223"
supersedes: none
---

# The Coordinator of a Goal gives work to Workers

## Question

The Coordinator proposes a Plan and a person approves it, but it can start no Worker, so a Goal comes to no result. How does it give work, what limits that work, and what does a Goal do with a Worker that still runs when the Goal ends?

## Options

- Let the Coordinator call `task.start` as the person. Rejected. Nothing would tie the Task to its card, and the approved Plan would limit nothing.
- Give the Coordinator a queue of its own with a scheduler for Tasks. Rejected. The admission of Worker Turns already keeps the order, the occupancy of a Host and the recovery after a crash.
- Restore `policy.write` and the Vault Tools that the Coordinator of v0.2.0-rc.4 had. Rejected for now. The approved Plan gives the limits and each request can only narrow them. A Worker gets its secrets through the setup of its Agent and the rights of the person.
- One Tool that starts a Task or sends the next message to one, through the admission that a person uses too. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6 and D-P15. Core anchors A-POL-85 and A-POL-91; the Goal Mode and delegation tree sections of the Work Model; the Coordinator Thread section of the Runtime Model.

## Choice

- **Giving work.** The Tool `goal.task.dispatch` names a card, the card revision, the Plan version and the intent revision that the Coordinator read, an Agent, and the request. Without a Thread it starts a Task; with a Task Thread of this Goal it sends that Worker the next message. One write stores the Thread, the link to the card, the Task, the Turn, the request and the reference Item in the Coordinator Thread. A changed Plan, card or intent refuses it.
- **Two limits.** The person must be able to start this Agent now, and the approved Plan must give the Agent and every resource that the request names. The time of the Plan must not be over. Losing one of them stops new work.
- **The Worker of a Task** gets the Tools that its own setup, the rules for the person, the approved Plan and the resources of its newest request all give. Core hides any other Tool and refuses its call, also after an approval. A Worker that another person starts in a Task Thread gets no Tools.
- **The same call gives the same Task.** When a crash or a lost answer cuts off a Coordinator Turn, the next one can ask for the same work again. It gets the Task that exists. Once a Coordinator Turn has completed since then, the Coordinator knows of the Task, and the same words ask for new work.
- **The end of a Worker Turn wakes the Coordinator** once, also when it failed or when Core crashed before the Worker started.
- **An end waits for the Worker.** When a person cancels a Goal or a card, or accepts the result, nothing new starts, open requests can no longer be approved, and Core asks each running Worker to stop. The Task, the card and the Goal say that they are stopping and end when the Worker has ended. When nobody knows what the Worker did, its Task ends as failed.
- **A use count is refused.** A Plan whose limits have a number of uses is refused with `goal_domain_invalid`, because nothing counts the uses. A time limit works.

## Premises

1. A Plan version never changes, so its limits can only be over, not different.
2. The Tools of the Coordinator run one after the other, so a Turn never has two open calls of this Tool.
3. The Sandbox and the sessions of a Worker belong to Execution, which closes and counts them by itself. The record of a Task therefore names no unresolved part of them, and the Task can end before its Sandbox is cleaned up.

## Effects

- `docs/core/lifecycle-contract.json`, object Task: the edges K3, K5, K6 and K7 have a writer. The contract itself does not change.
- `packages/app-api-schemas`: `goal_domain_invalid` also covers a use count; the operations and their forms stay.
- `apps/nanocore/src/contract/a-goal-gives-work-to-a-worker.test.ts` owns the behavior.

## Reasoning

A Task is a Worker Thread with one more fact: the card that it works for. So everything that a Worker Thread already has, its order, its Host, its files, its questions and its recovery, works for a Task without a second mechanism, and a person who opens the Thread sees what every other Worker Thread shows. The Goal adds only what a Thread does not know: who may ask for the work, what the approved Plan gives, and when the work counts as over. The strict point is the start, because it reads the rights and the Plan in the same write that admits the Turn.
