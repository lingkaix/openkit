---
status: Accepted
id: worker_turn_status_is_the_thread_preview
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "The status line of a Worker Turn is the Thread preview, written when the Turn is admitted. No separate status field is added."
discussion: "Gap row 58. Further facts on the Thread dashboard belong to row 55."
supersedes: none
---

# The status line of a Worker Turn is the Thread preview

## Question

Release 0.2.0-rc.4 set the Thread preview to the input of a Turn when the Turn was admitted, including a Worker Turn. Navigation has no separate status-line field. Is a status line missing?

## Options

- Add a statusLine field to navigation or the dashboard. Rejected. The preview is already that line, and a new stored field is not needed.
- Write the preview again in the dashboard. Rejected. Admission already writes it, and the dashboard already returns it together with the Turn status.
- Leave the preview as the status line. Chosen.

## Criteria

Engineering Doctrine D-P5. `docs/core/work-model.md` says a Thread is the narrative for resuming work. The preview is the latest input the Thread shows.

## Choice

Admitting a Worker Turn sets `Thread.preview` from the title of that work. `conversation.navigation` returns the Thread, so the preview is on each row. `thread.dashboard` also returns `workStatus.activeTurnStatus` and `now.status`. Nothing else is added here.

## Premises

1. `runtime/history-turns.ts` writes the preview when a Turn is created, and the Worker admission uses that write.
2. `ConversationNavigationResponseSchema` has no status-line field. The Thread it returns includes `preview`.

## Effects

- No new stored field, and no change to `thread-dashboard.ts`. Queue position and the other dashboard facts stay with row 55.
- A person reads the latest line of a Worker Turn as the Thread preview, and the Turn status on the dashboard.

## Reasoning

The release and the current admission write the same fact. Adding a second field would only rename it.
