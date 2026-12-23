---
status: Accepted
id: attempt_abandonment_proof
date: "2026-12-23"
level: L1
decider: primary of CLEAN-BASE-1222
ruling: "CLEAN-BASE-1222, delegated mechanism decisions; review2-bk-opus-80c3d7ae7 A1, B1 and B2"
discussion: "CLEAN-BASE-1222, the end of work that a lost Worker left behind"
supersedes: none
---

# The abandonment of a stopped attempt names what it frees and keeps its proof

## Question

A Worker is lost and nobody proves what became of it. What does an administrator have to see and name to free the Turn, the Thread and the session, and what does Core keep about that decision?

## Options

- Read the scopes and the missing handoffs from a separate operation. Rejected. `administration.cleanup-read` already shows the attempt, and a second view could disagree with it.
- Keep only the names of what was freed. Rejected. The rows behind the decision change later, and then nothing shows why it was allowed.
- Keep a copy of every row. Rejected. The decision rests on a few facts, and the rest has its own owner.
- Keep, for each scope, the handoffs that never arrived and the fact that ended its writer, and the physical claims as they were. Chosen.
- Demand the proof that the Sandbox stopped. Rejected. The abandonment exists for the case in which that proof does not come, and it frees no physical claim.

## Criteria

Engineering Doctrine D-P5, D-P6, D-P13 and D-P15. Core anchors A-FLT-30, A-FLT-54 and A-FLT-80, and the abandonment sentence of [Evidence](../core/evidence.md).

## Choice

- An attempt that is `closing` shows the member `abandonment` in `administration.cleanup-read`: the revision, the logical scopes with their missing handoffs, and the physical claims that stay held. `administration.attempt-abandon` repeats the first two exactly.
- The Turn is free because it has ended: its Workspace takes no more output for it. Core reads how it ended before the decision, and an ended Turn does not change.
- The Thread and the session are free because the attempt is `closing`: Core admits a call of a Worker only for an attempt that is open, and an attempt never opens again.
- The Audit event `scheduler.scoped-abandonment` commits with the end of the attempt. It keeps each scope with its missing handoffs and the fact that ended its writer, the end of the Turn, the state and the cause of the attempt, what was known of the Worker session, and each Sandbox and Volume that stays held with its state. A later change of those rows does not change it.
- The event answers a repeat alone, because the live rows go on. So it answers only when it is whole and agrees with itself: the digest of the request with its actor, revision and scopes, and the remaining scopes with what was held. Otherwise the repeat gets `recovery_required`.
- The storage owner checks in the transaction of the decision, and before it answers a repeat, that the person administers the deployment at that moment. The admission of the request does not stand in for it.

## Premises

- An ended Turn is final, and the phase of an attempt only goes forward.
- A Sandbox and a Volume are freed only by the proof of their Host, whatever was abandoned.

## Effects

- App API operation `administration.cleanup-read`: the optional member `abandonment` of an `execution-attempt` item. The operation still needs an administrator and changes nothing.
- App API operation `administration.attempt-abandon`: the refusal `forbidden` also when the authority ends between the admission and the decision.
- [Retained format register](../core/retained-format-register.json), family Attempt abandonment decisions.
- `legacy:docs/specs/20260703-durable_scheduler_design.md`, section Governed Attempt Abandonment, still binds: the exact selection, the current administrator in the deciding owner, the proof in the same transaction, and the answer to a repeat from the first decision. Its original grant and its exclusion set are now the attempt and the physical claims of its Host; there is no separate exclusion record.

## Reasoning

The proof has to outlive the rows that it was read from. The three facts that end the writers are few and final, so the event can hold them, and a reader needs no other record to see why the Thread was free while the Sandbox was still held.
