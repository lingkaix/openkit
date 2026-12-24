---
status: Accepted
id: artifact_review_outside_a_goal_stays_in_its_list
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "An Artifact Review outside an open Goal stays in attention.list. It does not by itself mark the Thread needs-you."
discussion: "Gap row 58. Review of 5f8062353 finding B2 already required this."
supersedes: none
---

# An Artifact Review outside a Goal stays in its own list

## Question

Release 0.2.0-rc.4 counted every open Artifact Review when it decided that a Thread needs a person, including a review that is not about an open Goal. The current navigation counts that review only when the Goal is open. Must navigation count the review again?

## Options

- Count every open Artifact Review toward needs-you. Rejected. A landed review required the opposite, and `docs/core/work-model.md` says Action Center must not replace the Thread narrative.
- Drop the review from attention.list as well. Rejected. The person still has to find it.
- Leave navigation as it is, and keep the open review in attention.list. Chosen.

## Criteria

Engineering Doctrine D-P5. The accepted text in `docs/core/work-model.md` (Human Attention) decides where the release was wrong. A change of that meaning would go to the primary first.

## Choice

`conversation.navigation` stays idle unless a deciding action waits or the review is about an open Goal. An open Artifact Review remains a row of `attention.list`. A person opens that list.

## Premises

1. The review of 5f8062353, finding B2, required that an ordinary Artifact Review alone does not promote a Thread to needs-you.
2. `attention.list` already returns an open Artifact Review. The Goal does not filter that list.

## Effects

- `apps/nanocore/src/conversation/navigation.ts` is unchanged. A review counts there only when `goalOpen` is set and the Thread is in review.
- No new stored field and no new operation.
- A person who is not inside an open Goal finds the review in `attention.list`, not as a needs-you row of navigation.

## Reasoning

Restoring the release count would undo a landed review. The person loses no way to find the review, because the attention list still has it.
