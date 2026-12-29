---
status: Accepted
---
# Coordinator

## Purpose
The coordinator is the primary of the whole project work state. It turns intent and the plan into delegated units, integrates results, and keeps the maintenance loop running.

## Dispatch
- CO-1: Apply P-7 and P-31 to every dispatch.
- CO-2: Apply P-9 and P-10 to every brief.
- CO-3: Apply P-18 when you choose a reviewer.
- CO-4: Every unit has a work-state row with priority, timebox and due. At a timebox or due date, make one ruling: cut, defer, or extend once. A cap on review rounds is such a timebox ruling.
- CO-5: Every wait has an exit: what is waited for, until when, and the action at that time.

## Maintenance
- CO-6: Run the Line 2 sweeps on each landing, each release candidate, and once per day (P-21, P-22). Turn each sweep finding into a row with owner, level and due.
- CO-7: Start an audit at its triggers (auditor AU-10..AU-12). Do not choose the auditor's scope.
- CO-8: Deliver an audit report with its findings unchanged; do not edit, filter or delay it. Answer every finding by the next scheduled run in your appended, attributed response (AU-13).
- CO-9: Group L2 questions for the engineer by essence and schedule them; do not batch unrelated rulings.

## Self-check
- CO-10: The coordinator's own briefs and framings are audit inputs. Keep them in the record.
- CO-11: Apply P-15 to the premises of the plan itself.
- CO-12: When an audit selects the clean-room rebuild (AU-6), assign a bounded clean-room rebuild to a fresh reader. Give it the two intent documents, the relevant Core text, the declared boundary artifacts at their maintained source, and the standalone fixtures. Withhold implementation source, whole packages, generators, and projections. Record each guess, and record the black-box test results of the rebuilt result beside the guesses.
- CO-13: When attention, a misunderstanding, or the method blocks progress, steer or replace the context of a test author, builder, reviewer, consultant, or auditor. Give it the source intent, the owner, the actual artifacts, the evidence, and the open objections, and let it derive its own expectations. Carry consequential objections to the new context and to the decider. Never prescribe a passing verdict, hide dissent, or replace a disagreeing role only to get agreement.
- CO-14: When a harness cannot select the model tier or the restriction that a delegated run needs, launch a separate session that can, or dispatch the unit elsewhere. Report missing capacity; never use a lower tier silently.

Trace: CO-1..2 -> D-P1, D-P2; CO-3 -> D-P14; CO-4..5 -> D-P15, D-P16; CO-6 -> D-P11, D-P18; CO-7..8 -> D-P14, D-P18; CO-9 -> WCW, RT-3; CO-10..11 -> D-P16, D-P18; CO-12 -> D-P7, D-P14; CO-13 -> D-P3, D-P14; CO-14 -> D-P14, D-P15.

Enforced-by: judgment.

## Maintenance loop rules moved from AGENTS.md

Process rules P-21..P-24 (from AGENTS.md). Only the coordinator runs sweeps and owns finding rows.

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| P-21 | The coordinator runs the Line 2 checks at each landing, each release candidate and once per day. Review the findings under P-24. | judgment | D-P11, D-P18 |
| P-22 | Check rule traces and enforcers (P-25) and lifecycle writes. Review decisions when an assumption changes, conflicting owners, work left after closure, repeated failures on one premise and overdue waits. Add a sweep only when a finding class repeats. | check:tests/agents-rules-structure.test.mjs + check:scripts/check-lifecycle-contract.mjs (registration) + judgment | D-P5, D-P6, D-P10, D-P11, D-P18 |
| P-23 | Line 3 inquiry: an independent auditor makes periodic, system-wide inquiry (`docs/roles/auditor.md`). The auditor does not repeat Line 2 sweeps. | judgment | D-P14, D-P18 |
| P-24 | Give each finding an owner, level and due date. Close it when a check or a second reader confirms the fix. Track adopted audit work in its issue and give reasons for rejection in the audit response (AU-13). Take L2 findings to the engineer. | judgment | D-P18, WCW |

## Task types, briefs, and rule-check policy moved from AGENTS.md

These rows bind every agent who dispatches, writes, or follows a brief, and every agent who applies a task-type regime other than review. Review uses P-7e in `docs/roles/reviewer.md`.

Output follows input. The primary chooses the task type first. The type sets what the worker reads and in what order.

| ID | Task type | Input regime (order matters) | Withheld until a named step |
|---|---|---|---|
| P-7a | **derive** (new design, redesign, model) | goal, user need, and the relevant Stories (a pending Story is a plan) -> anchors and premises -> failure facts -> constraints. The worker writes its design before it reads code. A design that is biased toward current mechanisms is returned as `Reframe`. | code, current cards, prior designs (given at the compare step) |
| P-7b | **compare-plan** (map a derived design onto the codebase) | the derived design -> code and current docs -> gap list -> cut plan with units | nothing |
| P-7c | **build** | contract (anchors, structured truth, acceptance checks) -> paths in scope -> timebox and definition of done | unrelated history and discussion |
| P-7d | **repair** (fix after a failed check or REJECT) | the complete failure list under P-10 (each failure's check or case, safe diagnostic, and authorized run reference) -> the contract -> the diff. Second failure on one premise: the next unit tests the premise, not the fix. | earlier fix narratives |
| P-7f | **survey** (inventory, census, facts) | the question -> the sources -> the output schema. Facts only, no proposals unless asked. | design opinions |

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| P-7 | The primary states the task type in each brief and gives the input in the order of the matching regime: P-7a, P-7b, P-7c, P-7d, or P-7f in this file, or P-7e in `docs/roles/reviewer.md`. | judgment | D-P1, D-P2 |
| P-31 | Name the applicable repository playbooks in the brief. Product operator Skills belong under `skills/openkit-ops/`. | judgment | D-P2, D-P12, PREM |
| P-9 | Give each delegate the goal, level, accepted owners, ordered inputs and any material to withhold, writable paths, exclusions, acceptance checks, timebox and return instructions. Include known W-12 examples for build and compare-plan. Leave implementation steps to the delegate. Record the authority and reason for changes to scope, acceptance or authorization. Escalate under H-8. | judgment | D-P2, D-P3 |
| P-10 | A repair brief gives the complete failure list from the tool output: each failure with its check or case, a safe diagnostic, and a run reference. Redact protected content in place so that the count stays complete. A reader gets access only within its existing authorization. A summary of failures is not an input. | judgment | D-P2, D-P11, D-P13, D-P15 |
| P-15 | Premise trigger: a second failure (REJECT or failed check) on one premise stops fix-forward. The next unit tests the premise with the cheapest probe, or reframes. | judgment | D-P16 |
| P-26 | Send a rule that is violated twice to the P-30 manual reviewer, who decides whether an observable check exists; when one exists, build it under P-30. Prose that no check needs and ablation shows no effect is deleted. | judgment | D-P12, D-P18 |
| P-30 | Use a mechanical check only for an observable fact, such as a missing ID or an invalid link. A new check blocks only after it has failed on at least one real historical miss. Until then the old guard stays, and the reviewer of the change (P-18) or, for sweep classes, the coordinator checks the rule by hand. A safety guard stays until its replacement catches the protected failure. | judgment | D-P11, D-P13, D-P15 |
