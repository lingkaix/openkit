---
status: Accepted
id: goal_completion_selection
date: "2026-12-27"
level: L1
decider: CONNECT-LEAD under ENG-GOAL-MVP-1227 and ENG-FORMAT-GRANT-020-1224
ruling: "Goal MVP design confirmation, point 28, 2026-12-27 16:20 UTC"
discussion: "Independent review of Goal completion coverage and stale requests, 2026-12-27"
supersedes: none
---

# Keep the selection check on the Goal completion request

## Question

How can Core distinguish two offers with the same summary and unresolved card names but different work behind them?

## Options

- Match only the submitted list. Rejected: a caller could leave selected work out.
- Match the entire Goal change revision. Rejected: adding a note would invalidate the offer.
- Use the pending request's governed intent to bind the selected work. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6 and D-P15. [Work Model](../core/work-model.md) A-WRK-9 and A-WRK-20.

## Choice

Core compares the current selection with the one it captured on the pending request. The public candidate and the person's final disposition carry the same disclosure. The check belongs to the request, not to the summary or the card revision.

## Premises

1. A verdict is not an edit of the card that the Worker received.
2. A person's decision already names the exact pending request.

## Effects

- `apps/nanocore/src/goals/goal-decisions.ts`: `goalIntent` for `goal.completion.accept` carries `selectionDigest` alongside the candidate. The accepted candidate retains the disclosure, not a second copy of the check.

## Reasoning

The same card can have a different requirement or another attempt when the person responds. A separate selection check detects that change even if the same card is still outstanding.
