---
status: Accepted
id: sandbox_that_only_waited
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "capability-gaps-1223 row 32, under A-FLT-26 and the Host object contract (T05, T24)"
discussion: "CLEAN-BASE-1222 review of a stop after a failed Create"
supersedes: none
---

# The Host may say of a Sandbox in its queue that it never started

## Question

A Sandbox can wait on the Host for a free place. When its Turn ends there, or when it waited too long, the Host answers the stop with `never_started`. Core refused this answer as soon as the Host had reported the Sandbox at all, also as queued. The storage of the Thread then stayed taken until the Host started again. Which answer proves the end of such a Sandbox?

## Options

- Keep the refusal and wait for the next process of the Host. Rejected. An ordinary stop would block a Thread for an unlimited time.
- Let the Host send an exact stop for it. Rejected. The Host stopped nothing, and the object contract names `never_started` for this case.
- Read the end from the state `forget` of the stored object. Rejected. The reader would have to know every way that leads there.
- Accept `never_started` while the reports of the Host allow it, and keep it beside a failure as the exact stop is kept. Chosen.

## Criteria

Engineering Doctrine D-P13 and D-P15. Core anchor A-FLT-26. `docs/core/nanohost-object-contract.json`.

## Choice

- Core accepts `never_started` for a Sandbox whose last report is `queued`, or `failed` as the Host said it. After any other report the answer contradicts what the Host said before, and Core refuses it.
- The process of the Host in which the Sandbox waited is the only one that can say so. Core must have sent the withdrawal, and no receipt may be open.
- A failure stays the outcome of the Sandbox. The proof is kept beside it.
- The storage goes back as it was, because the Host never attached it.

## Premises

1. One process of the Host keeps its queue as long as it lives, so it knows whether a Sandbox left it.

## Effects

- Core database, `host_desired_objects.settlement_meta_json` of a Sandbox: new optional member `neverStarted`, which is only ever `true`. No stored value changes its meaning.
- `docs/core/retained-format-register.json`: the entry of the Host desired objects names the member.
- `apps/nanocore/src/runtime/worker-work-place.contract.test.ts` owns the behavior.

## Reasoning

The Host alone knows whether a Sandbox left its queue. Core can check that its answer fits what it reported before, and needs no more than that to give the storage back.
