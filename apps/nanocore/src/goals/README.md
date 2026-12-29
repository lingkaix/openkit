# Goals

This directory owns living-board Goals, human-confirmed Goal delegations, three-axis cards, board change batches, typed entries, timed cadence wakes, and the Goal Coordinator.

## Entry files

- `goal-commands.ts` is the Goal command and query surface (`goal.create`, `goal.intent.revise`, `goal.settings.update`, `goal.pause`, `goal.resume`, `goal.card.*`, `goal.change.propose`, `goal.entry.add`, `goal.conversation.link`, `goal.completion.accept`, `goal.cancel`, `goal.read`, `goal.graph`).
- `goal-delegation.ts` validates and resolves human-authored Goal delegations bound to `intentHistory` (whole Goal or card subtree).
- [Work grants](../policy/work-policy-grants.ts) bind each delegation to the original Workspace membership or administrator authority. [Identity](../auth/identity-tx.ts) checks the original administrator Token and, for a session, the original session as well. Changing the preferred Token does not replace the recorded Token or end its authority. A new or revised grant uses the current selection. A local administrator grant depends on the same deployment, local mode and local User.
- `goal-results.ts` resolves a Task Turn's final answer and Artifact versions, verifies the delivery basis through all dependencies and counts distinct formal returns. Each continuation adds an attempt to the same Task link. A later attempt never changes the basis of an earlier one.
- `goal-board-check.ts` derives card execution statuses, relation graph invariants, stagnation checks, and board issues without storing derived state.
- `goal-decisions.ts` applies revision-checked board change batches and Goal completion acceptance in one transaction.
- `goal-evidence.ts` resolves the original message, its receiving Task and its file keeper. Worker preparation and source reads use the current reader and output Thread. The notebook applies that same destination to Goal Rules and upkeep.
- `goal-task-admission.ts` binds a follow-up from a person or a Worker outcome to a new attempt in the transaction that admits its Turn. The original handoff still limits what the Task may use.
- `goal-task-operations.ts` and `goal-task-plan.ts` dispatch Worker Tasks, pin exact upstream inputs, assemble layered card context, and enforce Policy Kernel delegation boundaries on launch and effect.
- `goal-coordinator.ts` runs the single-run Coordinator work loop alongside parallel human conversation Threads and timed cadence scans. Both inputs include readable decisions and active Rules for their receiving Thread. Only the work Turn takes queued Worker messages.

Read the [source guide](../README.md) first.
