---
status: Accepted
id: verification_calibration_monitor
date: "2026-12-28"
level: L2
decider: engineer
ruling: ENG-CALIBRATION-MONITOR-1227
discussion: "successor for the archived verification calibration program after the engineer retired its thresholds as gates"
supersedes: "mandatory falsification triggers in legacy:docs/specs/20260719-verification_calibration.md"
---

# Verification calibration thresholds stay as references, not gates

## Question

The archived Verification Calibration Program kept four falsification triggers: strict-surface mutation detection sustained below 80% across two consecutive cycles, an authority-boundary or acceptance-predicate seeded-defect catch rate below two thirds in any cycle, a declining load-bearing ratio across two consecutive quarterly maps while specification count grows, and independent-judge agreement below 90% on re-adjudicated evidence packages. A sustained violation was to trigger a recorded delegation-boundary discussion. The program was accepted and never implemented. Do those triggers still gate work or release?

## Options

- Keep the archived triggers as mandatory gates. Rejected. The engineer retired those thresholds as gates, and no formal calibration cycle exists against which they could be applied.
- Drop the named measures. Rejected. A later reviewer still needs the meaning of mutation detection, seeded-defect catch, independent agreement, the load-bearing ratio trend, and the nine execution-residue observations.
- Retire the mandatory triggers, keep the named measures as references, and report only observations that exist. Chosen.

## Criteria

Engineering Doctrine D-P13 and ranked trade-off RT-2; `AGENTS.md` H-1, DM-8, P-12 and P-13; engineer ruling ENG-CALIBRATION-MONITOR-1227.

## Choice

The falsification triggers in `legacy:docs/specs/20260719-verification_calibration.md` no longer bind as gates. Strict-surface mutation detection at 80%, seeded defects caught at two of three, independent agreement at 90%, the load-bearing ratio trend, and the nine execution-residue observations remain reference measures. A dated audit under `docs/audits/` reports each available value with its scope and evidence, and marks missing data unavailable. No figure from these measures blocks or redirects work or release. This decision adds no tool and requires no calibration run. The archive text stays intact. Issues #312 and #372 remain proposals.

## Premises

1. The archived program is marked Accepted, with implementation Not Started, and its implementation-gap clause names issues #372 and #312.
2. Before this change, neither the current `docs/audits/` directory nor the archive audit directory held a calibration-cycle record, a load-bearing map, a detection-rate trend, or a nine-measure residue reading.
3. Until this successor lands, DM-8 keeps the archived accepted clauses binding for the area they own.

## Effects

- Falsification Thresholds in `legacy:docs/specs/20260719-verification_calibration.md`: strict-surface mutation detection below 80% across two consecutive cycles, seeded-defect catch below two thirds, a declining load-bearing ratio across two consecutive quarterly maps, independent-judge agreement below 90%, and the sustained-violation discussion trigger no longer gate work, delegation, or release.
- The same archived program keeps its diagnostic reading of calibration metrics: they are not builder targets, prompt content, or gates. This record retires the remaining mandatory trigger reading.
- `docs/audits/20261228-verification_calibration.md` records which of the reference measures have comparable observations on the observed revision and which remain unavailable.
- Clean-room rebuild probes stay with `docs/roles/auditor.md` AU-6. This record does not retire them.
- Issues #312 and #372 stay proposals. This record does not implement them.

## Reasoning

The archived program already said that calibration creates no ordinary-development gate. Its falsification section still named threshold violations as triggers. Leaving those triggers in force would treat an unimplemented program as a work or release gate. Retiring the triggers and keeping the measures as references lets a reviewer read what a later observation would mean, without treating a missing cycle as a failure or as zero.
