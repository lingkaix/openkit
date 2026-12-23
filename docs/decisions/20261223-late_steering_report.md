---
status: Accepted
id: late_steering_report
date: "2026-12-23"
level: L1
decider: primary of CLEAN-BASE-1222
ruling: "CLEAN-BASE-1222, delegated mechanism decisions; review2-bk-opus-bd2775683 A1 and B1"
discussion: "CLEAN-BASE-1222, instructions to a running Worker (task.steer)"
supersedes: none
---

# A stored report says whether it came after the answer

## Question

A Worker can report at once that it cannot tell what became of an instruction. The answer to the person is then unknown because of that report. How does a reader tell this from a report that came after Core had stopped waiting?

## Options

- Treat every report beside an unknown answer as late. Rejected. It shows a delay that never happened.
- Compare the times of the Item revisions. Rejected. The reader would have to know how each revision came about.
- Mark the report when it is added after the answer. Chosen. The writer is the only one that knows.

## Criteria

Engineering Doctrine D-P6 and D-P13. Core anchors A-PRT-103 and A-FLT-60.

## Choice

- `steerReport.isLate` is present exactly when the report was added to an Item that already had its answer. The timeline shows `lateReport` only then.
- The Harness broker does not send an instruction for which the caller gives no recorder.

## Premises

- The answer and a report that came in time are stored in one transaction.

## Effects

- [Retained format register](../core/retained-format-register.json), family Item revisions and stream events: the optional member `isLate` of `steerReport`. This adds to [the record about the two members](20261223-steering_report_on_the_message.md).

## Reasoning

Both cases can hold the same answer and the same report, so nothing that was stored before could tell them apart.
