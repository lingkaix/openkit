---
status: Accepted
id: decided_requests_leave_the_notification_list
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "notification.list shows a request only while it still waits. A decided request leaves the list."
discussion: "Gap row 58. The landed contract of row 42 already requires an empty list after the answer."
supersedes: none
---

# A decided request leaves the notification list

## Question

Release 0.2.0-rc.4 could still list a request after it was decided. `notification.list` now drops a row once the request is no longer pending. Must a decided request stay in that list?

## Options

- Keep decided requests in `notification.list`. Rejected. The landed contract expects the list to be empty after the answer, and the accepted text says an attention event identifies a current request.
- Delete the delivery row when the request is decided. Rejected. The record of the delivery stays. Only the list of what still waits omits it.
- Leave the list as it is. A person reads the decision on the Thread. Chosen.

## Criteria

Engineering Doctrine D-P5. `docs/core/communication.md` (Notification Boundary) says an attention event identifies a current Core request. Row 42 already landed that meaning.

## Choice

`notification.list` returns a request only while its gate is still pending. After the answer, the same list is empty for that person. The decision is on the Thread.

## Premises

1. `apps/nanocore/src/contract/answers-reach-the-worker-that-asked.test.ts` requires the list to be empty after the answer, without a Discord pairing.
2. The delivery record itself is not removed when the gate leaves pending.

## Effects

- `apps/nanocore/src/notifications/delivery.ts` is unchanged. A row whose request is no longer pending is not listed.
- No new stored field.
- A person reads what was decided on the Thread, not in `notification.list`.

## Reasoning

Putting decided requests back would turn the landed contract red and would say that a finished request still waits. The list is the set of current requests.
