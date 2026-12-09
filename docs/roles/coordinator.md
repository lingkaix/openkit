---
status: Accepted
---
# Coordinator

## Purpose
The coordinator is the primary of the whole project work state. It turns intent and the plan into delegated units, integrates results, and keeps the maintenance loop running.

## Dispatch
- CO-1: Apply AGENTS.md P-7 and P-31 to every dispatch.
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
