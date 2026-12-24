---
status: Accepted
id: proposal_is_checked_when_it_is_handed_in
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "Finding of the review of 81c2675a3 (c5d9253c, 2026-12-24 00:07Z)"
discussion: "capability list of the merge, rows 37 and 38"
supersedes: none
---

# The base of a proposal is compared with the package of its Worker once, when the Worker hands it in

## Question

A Worker proposes the next revision of a Material. The proposal names the revision that the Worker got. The archived text (`legacy:docs/specs/20260713-work_resource_interaction_model.md`, lines 347 and 349) asks Core to compare this name with the Context Package of the Worker when the proposal is handed in, and again when a person decides. Must the second comparison be built?

## Options

- Compare again with the package at the decision. Rejected. The package is a file on the side of the work. When it is lost, a person can no longer accept a text that is complete and correct, and nothing is protected by that.
- Compare once, and keep the result in the Review. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6 and D-P13. AGENTS.md DM-1: every fact has one home.

## Choice

When a Worker hands in a proposal, Core refuses it unless Material, revision and digest are the ones in the package of this Worker. The Review keeps the three values, and they never change. From then on the Review is the only home of the fact. At the decision Core checks what can have changed since: the stored bytes of the version, the stored text of the base revision, and whether the base is still the current one.

## Premises

1. The Review and the base revision are rows of the same Workspace database, and the transaction of the decision reads both.

## Effects

- In the archived text, lines 347 and 349: the comparison with the Context Package at accept, refine and redo is retired. The other checks of these lines stay.
- `apps/nanocore/src/artifact-review-storage-operations.ts`: `decide` does not read the package.
- `apps/nanocore/src/contract/reviewed-work-goes-back-to-its-worker.test.ts` shows the refusal at the hand-in and the checks at the decision.

## Reasoning

A second reading of the same unchanged fact finds only the loss of a file, and the answer to that loss would punish the person who decides.
