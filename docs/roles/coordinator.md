---
status: Accepted
---
# Coordinator

## Purpose
The coordinator is the primary of the whole project work state. It turns intent and the plan into delegated units, integrates results, and keeps the maintenance loop running.

## Dispatch
- CO-1: Apply P-7 and P-31 to every dispatch.
- CO-2: Apply P-9..P-11 to every brief.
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
Enforced-by: CO-2 -> to-build:brief-lint; CO-4, CO-6, CO-8 -> to-build:sweep; rest judgment.

## Maintenance loop rules moved from AGENTS.md

Process rules P-21..P-24 (from AGENTS.md). Only the coordinator runs sweeps and owns finding rows.

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| P-21 | Line 2 sweeps: mechanical sweeps are part of the work process. They run on events (each landing, each release candidate) and once per day. Each sweep writes findings as work-state rows. The coordinator owns the sweeps. | to-build:sweep | D-P11, D-P18 |
| P-22 | Line 2 sweep set (start set; add a sweep only when a finding class repeats): (1) staleness: decisions with retracted or expired premises; (2) trace-up: rules with no intent-document trace as P-25 defines, principles with no rule or check; (3) enforcer gaps: an anchor or rule with no enforcer reference (P-25: a check, a planned check, a Story, or judgment); (4) duplicates and conflicts across homes; (5) drift: concept inventory and architecture card vs code, and durable writes vs `docs/core/lifecycle-contract.json` (the write-map check); (6) residue: branches, worktrees, temp files of closed units; (7) stalls: one premise ID recorded on two failures, waits past due. | to-build:sweep (wraps existing drift checks) | D-P5, D-P6, D-P10, D-P11, D-P18 |
| P-23 | Line 3 inquiry: an independent auditor makes periodic, system-wide inquiry (`docs/roles/auditor.md`). The auditor does not repeat Line 2 sweeps. | judgment | D-P14, D-P18 |
| P-24 | Every sweep or review finding, and every adopted audit finding, is a work-state row with owner, level and due date. A row closes only when a check or a second reader confirms the fix. An adopted audit finding links one issue, which holds its mutable work status; plans, seams, and knowledge snapshots link or project that status. A rejected audit finding closes with its reason in the coordinator's appended response (AU-13). L2 findings go to the engineer, grouped by essence. | to-build:sweep (row fields) | D-P18, WCW |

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
| P-7 | The primary states the task type in each brief and gives the input in the order of the matching regime: P-7a, P-7b, P-7c, P-7d, or P-7f in this file, or P-7e in `docs/roles/reviewer.md`. | to-build:brief-lint (field `type` + `inputs` order) | D-P1, D-P2 |
| P-31 | Method playbooks are repository documents. The brief names the playbooks for its task type in `inputs`. Do not package a playbook as a Skill; product operator Skills in `skills/openkit-ops/` are a separate case. | to-build:brief-lint (playbook paths resolve) | D-P2, D-P12, PREM |
| P-9 | Every delegated unit gets a structured brief. Required fields: `id`, `type`, `goal` (what is true at the end and why), `level`, `anchors` (IDs, not prose copies), `inputs` (paths and external references, ordered, current vs history marked; for `compare-plan` or `build`, include any known W-12 repository example or external reference; for `derive`, keep repository examples in `withheld`, P-7a), `withheld`, `paths` (writable), `out-of-scope`, `acceptance` (checks that decide done), `timebox` (agent-hours), `done` (return shape and signal). Optional field `updates` (what to report before `done`, when, and through which channel). Without it: send the plan first when the timebox is over 4 agent-hours, then report only key findings, direction changes, and blockers while the primary can still act on them; no routine updates. Required escalations (H-8) still apply. Steps inside the boundary are not prescribed. A later change to `goal`, `acceptance`, or authority records its source and reason. | to-build:brief-lint | D-P2, D-P3 |
| P-10 | A repair brief gives the complete failure list from the tool output: each failure with its check or case, a safe diagnostic, and a run reference. Redact protected content in place so that the count stays complete. A reader gets access only within its existing authorization. A summary of failures is not an input. | to-build:brief-lint (field `failures` required when `type=repair`) | D-P2, D-P11, D-P13, D-P15 |
| P-11 | The brief schema lives in the repo as structured truth. Once the lint exists, it runs before dispatch, and a brief that fails it is not sent. Until the lint has failed on a real historical miss, the P-30 manual reviewer checks each brief against P-9. | to-build:brief-lint | D-P11 |
| P-15 | Premise trigger: a second failure (REJECT or failed check) on one premise stops fix-forward. The next unit tests the premise with the cheapest probe, or reframes. | to-build:sweep (repeated recorded premise ID per unit) | D-P16 |
| P-26 | Send a rule that is violated twice to the P-30 manual reviewer, who decides whether an observable check exists; when one exists, build it under P-30. Prose that no check needs and ablation shows no effect is deleted. | to-build:sweep (violation count) + gov-docs-eval | D-P12, D-P18 |
| P-30 | Use a mechanical check only for an observable fact, such as a missing ID, an invalid link, or a repeated recorded premise ID. A new check blocks only after it has failed on at least one real historical miss. Until then the old guard stays, and the reviewer of the change (P-18) or, for sweep classes, the coordinator checks the rule by hand. A safety guard stays until its replacement catches the protected failure. | judgment | D-P11, D-P13, D-P15 |
