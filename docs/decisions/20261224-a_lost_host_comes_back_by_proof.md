---
status: Accepted
id: a_lost_host_comes_back_by_proof
date: "2026-12-24"
level: L2
decider: "SUPERVISOR 2a9b2532, with the question before the engineer and this answer as the default"
ruling: "SUPERVISOR 2026-12-24 11:45Z on A-FLT-54 and transition H2, in line with the engineer ruling FENCE-RECLAIM of 2026-11-26. The text lands with sprint rc7-S1 unless the engineer objects before that."
supersedes: none
discussion: "Sprint rc7-S1, recovery after a loss; found by the test author a7ef53db while writing the cases of a lost Host"
---

# A lost Host comes back by proof

## Question

A-FLT-54 said that a Host which was declared lost must renew its Epoch before it is admitted again. Transition H2 of the lifecycle contract, and the code, admit the same Epoch again and settle its old Sandboxes one by one. Which of the two holds?

## Options

- Keep the renewal, and change H2 and the code. Rejected. A Host that only lost its network would have to end healthy work of its own, for example the shared parts of its Sandboxes, to prove a fact that Core can read from it directly.
- Remove the sentence and say nothing. Rejected. The reader would lose what protects the people whose work was on the Host.
- State the promise that both texts wanted, and leave the mechanism to H2, S11 and S13. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P7 and D-P15. A Core anchor states a guarantee; the lifecycle contract states how it is reached.

## Choice

A Host that was declared lost takes work again only after Core has its full census. A footprint that Core cannot account for is fenced and stays charged. Each place of the lost work is freed only by exact proof. A late report of an ended attempt is not accepted. A natural change of the Epoch, after a new start of the Host, stays one of the ways to prove that old work is gone.

## Premises

1. Core ends the attempt when it declares the Host lost, so no late report of that attempt can change its Turn.
2. The engineer deferred the automatic renewal of an Epoch on 2026-11-26 and kept the natural change as the last way.

## Effects

- `docs/core/fault-tolerance.md`, `A-FLT-54`: the sentence about the Epoch is replaced by the guarantee above.
- `docs/core/lifecycle-contract.json` H2, S11 and S13 stay as they are.

## Reasoning

What a person needs is that nothing of the lost work counts later, and that no two Workers change the same files. Both follow from the ended attempt and from the proof for each place. A new Epoch adds nothing to them.
