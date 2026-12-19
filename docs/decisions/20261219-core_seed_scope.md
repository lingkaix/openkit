---
status: Accepted
id: core_seed_scope
date: "2026-12-19"
level: L2
decider: engineer
ruling: ENG-CORE-SEED-1219, ENG-HUMAN-ONE-PERCENT-1219, ENG-SIGNAL-NOT-LIMIT-1219, ENG-SELF-EXPLANATORY-DOCS-1219, ENG-CORE-SPRINT-OPUS-1219
discussion: "Engineer and SUPERVISOR, 2026-12-19, Core scope and placement design R3 with cross-family review"
supersedes: none
---

# Make Core the Seed and Decide What Stays in It

## Question

What belongs in `docs/core/`, where does everything else go, and how must a Core statement be written so that agents can derive, build, repair and grow the product from the product vision, the engineering doctrine and Core alone?

## Options

1. Keep the current definition (Core holds durable concepts, with a 10 to 40 KB size range per aspect). Rejected: it gives no test for what stays, so mechanism, restatement, plans and measurements accumulate, and a size range is a hard limit that the engineer ruled out (ENG-HUMAN-ONE-PERCENT-1219, Goodhart).
2. Map Core one-to-one onto deep modules and move module promises into module READMEs. Rejected: Core and deep modules are two layers of information organization, not a mapping (ENG-CORE-SEED-1219), and a README, a local AGENTS file or a decision record cannot be the only home of a promise.
3. Test what stays by comparing with code. Rejected: a derive task does not see code, so the answer would depend on the reader's assignment, and code and its test can agree on the same error.
4. Define Core as part of the seed, keep a statement only when it passes a three-condition keep test judged without code, place all other content by a nine-row authority table, require self-explanatory statements, and mark checkable promises as anchors with an ID and an enforcer. Chosen.

## Criteria

Engineering Doctrine D-P1 (derive before reading code), D-P6 (one writer and one home per fact), D-P7 (intent documents, Core prose, contracts and boundary tests are enough to rebuild without code), D-P9 (current rules in current files, reasons in records), D-P12 (prose only where it carries weight), D-P17 (no worker-facing targets); How Intent Flows Down. Engineer rulings ENG-CORE-SEED-1219 (the documents are the seed; product form can differ across technology), ENG-HUMAN-ONE-PERCENT-1219 (the human supplies the key intent; no hard metric or cap; no flash-fit goal), ENG-SIGNAL-NOT-LIMIT-1219 (monitors, checkers and alarms that signal are allowed; no hard limiter), ENG-SELF-EXPLANATORY-DOCS-1219 (documents, Core first, explain themselves).

## Choice

Core is part of the seed: the product vision, the engineering doctrine and Core together. The seed and the applicable structured contracts are the truth of intent and obligation; code and tests are the truth of current behavior. A statement stays in Core only when a replacement implementation must keep it, the rest of the seed does not entail it, and without it a design or review that sees no code has no correction target. Other content goes to its authority by the placement table: exact contracts to their structured owners, local promises to an identified boundary contract test, mechanism to code, reasons to decision records, procedures to cookbooks, CI inputs stay in Git, transient work state leaves the repository, restatements are deleted. Every document carries its meaning by itself and depends only on its own layer and the layers above. A checkable Core promise is an anchor with an `A-` ID and an enforcer. No size limit applies to Core documents.

## Premises

A-1. Derive tasks withhold code, so a Core statement must be judged and understood without code.

A-2. Most Core promises have no contract test yet; a promise without one stays in Core and is listed as a test gap rather than moved.

## Effects

- `docs/core/README.md`: Core Document Definition replaced by the seed framing, two truths, Keep Test, Placement, Self-Explanatory Statements and Anchors; Required Core Aspect Set gains one aspect code per document.
- `docs/core/AGENTS.md`: the 10 to 40 KB size range is removed; the keep test and the placement table apply instead.
- `docs/roles/writer.md`: new rule WR-13 (self-explanatory documents, layer dependence); ASD-STE100 added to the leading words.
- `docs/roles/exemplars.md`: the two references to the removed size range are removed.
- `docs/glossary.md`: project-specific terms Seed and Keep test, owned by `docs/core/README.md`.

## Reasoning

A keep test judged without code gives every derive, build and review task the same answer, and stating both what must be allowed and what must be refused keeps the correction target that a code-only check would erase. One placement table gives each kind of content one authority, so restatement and mechanism leave Core instead of drifting. A size range would reward cutting meaning to meet a number; the keep test and signals to the coordinator and the auditor resist entropy without a hard limit. Proposed doctrine wording for D-P7 goes to the engineer separately.
