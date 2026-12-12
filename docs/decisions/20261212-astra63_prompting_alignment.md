---
status: Accepted
id: astra63_prompting_alignment
date: "2026-12-12"
level: L2
decider: engineer
ruling: ENG-ASTRA63-GUIDE-1212
discussion: "decision-log row ENG-ASTRA63-GUIDE-1212"
supersedes: none
---
# Judgment, Task Completion, Updates, and Reader-First Writing (Pilot)

## Question

Which parts of the GPT-6.3 prompting guidance (independent judgment, task completion, progress updates, writing for others) do the root rules miss, and how are they added without growing prose that has no effect?

## Options

- Rewrite the root rules and role files in the style of the guidance. Rejected: the current texts are already plain and present tense, and a rewrite without a comparison breaks D-P12 and D-P17.
- Change nothing, because D-P3, D-P14 and P-29 imply the points. Rejected: no rule tells a worker how to answer a challenge, what to report before done when the brief is silent, how to change approach after an ordinary failure, or that a changed deliverable needs agreement first. H-6, H-8, S-2 and P-6 already keep independent work going under their named blocks, and P-9 and P-29 already own acceptance and close evidence; the gaps are only the points above, and they cost review rounds and rework.
- Add one short rule per real gap, keep every rule that already covers a point, remove nothing until a comparison decides it, and run the additions as a pilot. Chosen.

## Criteria

- ENG-ASTRA63-GUIDE-1212.
- Doctrine D-P2, D-P3, D-P12, D-P13, D-P14, D-P16 and D-P17.
- Root `AGENTS.md` P-26 and the root word ceiling.

## Choice

Root `AGENTS.md` gets W-13 (judge any challenge to your work on its merits: keep a sound position with evidence, investigate when unsure, correct a mistake), W-14 (know the acceptance checks, change approach within scope, finish the unblocked work and report what remains and why, agree and record a changed deliverable under P-9, claim completion only against the current acceptance checks), T-7 (a requester names audience and purpose; a writer follows the required format, leads with the reader's decision or action when there is one and otherwise with the result, keeps required evidence and reasons, and omits internal deliberation), and a P-9 optional field `updates` with a default used only when the brief sets none (plan first when the timebox is over 4 agent-hours, then only key findings, direction changes and blockers; no routine updates; H-8 escalations still apply). H-8, P-7e and P-29 stay as they are.

Pilot measures, judged on the process and never on workers, over delegated units that start after this change until 2026-12-26:

- M1 (W-13): in complete challenge-and-answer exchanges, the share of position changes that neither give evidence nor name a specific mistake; a missing answer counts as unknown.
- M2 (W-14): returns that leave unblocked work undone, and deliveries of a different result without agreement.
- M3 (P-9 `updates`): with the same direction error and the same feedback conditions fixed in advance, the number of cases corrected before the first implementation, and routine status messages per unit.
- M4 (T-7): reader-first close and engineer reports in a sample of ten.

Decision rule, the same for every measure. For each rule, replay the same cases with and without that rule, including its brief wording, with the production model and reasoning settings fixed. Historical records only select the cases. If evidence is missing or no case qualifies, report an inconclusive result to the pilot owner on 2026-12-26. Otherwise keep the rule if at least one measure improves and none gets worse; M4 also needs at least eight of ten. In every other conclusive case, remove the rule with a new record.

## Premises

- none registered

## Effects

- Root `AGENTS.md` W-13, W-14 and T-7 are added.
- Root `AGENTS.md` P-9 gets the optional field `updates` and its default.
- The "Root rules that this role applies most" lines of `docs/roles/builder.md`, `reviewer.md`, `test-author.md`, `consultant.md` and `writer.md` name the new rules.

## Reasoning

Cross-family review only helps when both sides yield to evidence and not to pressure. Workers that stop a whole unit on one blocker, or report nothing until a wrong direction is finished, cause the rework that the engineer ranks as the main cost. Each added rule is short, sits at its owner, and stays only if its measure shows an effect.
