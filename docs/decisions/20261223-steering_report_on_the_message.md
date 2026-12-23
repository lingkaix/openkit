---
status: Accepted
id: steering_report_on_the_message
date: "2026-12-23"
level: L1
decider: primary of CLEAN-BASE-1222, after a clean-room design by an independent consultant
ruling: "CLEAN-BASE-1222, delegated mechanism decisions; ENG-CLEANROOM-ON-REJECT-1222; CR-STEER-ACK-1223 and its ruling on the input obligation"
discussion: "CLEAN-BASE-1222, instructions to a running Worker (task.steer)"
supersedes: none
---

# The message of an instruction keeps the answer and the report of the Worker apart

## Question

A person sends an instruction into a running Worker. When may Core tell the Worker software to forget its report about that instruction, and what does the person see when the report comes after Core stopped waiting?

## Options

- Confirm the report first and store it afterwards. Rejected. A crash in between loses the only evidence.
- Keep one result, and let the unknown answer at the end of the wait stand for the report. Rejected. A late acceptance and a report that never came leave the same record, and Core confirmed a report that it had not stored.
- Replace the unknown answer with the late report. Rejected. A repeat of a completed request would get another answer than the first one.
- Keep the answer and the report as two members of the message Item. Chosen; the independent design came to the same rule.
- Keep the report in a table of its own. Rejected. The Item already names the command that carried the instruction, and a second record could disagree with it.

## Criteria

Engineering Doctrine D-P5, D-P6 and D-P15. Core anchors A-PRT-103, A-PRT-105, A-PRT-106, A-FLT-60 and A-FLT-75.

## Choice

- `steerDisposition` is the answer to the person. The first one that is stored stays.
- `steerReport` is what the Worker reported, with the SHA-256 of the report. It is stored with the answer, or added once beside an unknown answer. A report that contradicts what is stored changes nothing.
- Core confirms a report with the empty 204 only when the Item holds exactly this report.
- A request whose Item has no answer, and that nobody delivers any more, gets `recovery_required`. `steer_outcome_unknown` is a stored answer.
- The timeline shows an instruction as sending only while Core waits for it, and a late report beside the answer.

## Premises

- One Harness instance works on one command at a time, and repeats a report with the same bytes until it gets the empty 204.
- A Core that starts again takes no report from a Harness session of the process before it. The outcome of that instruction stays unproved.

## Effects

- [Retained format register](../core/retained-format-register.json), family Item revisions and stream events: the optional member `steerReport` of a user-message Item. An Item without it proves no report.
- App API operation `thread.timeline`: the optional member `steer.lateReport`.
- App API operation `task.steer`: `recovery_required` for an instruction without a stored answer, where it was `steer_outcome_unknown`.
- The transitions of the Item in the lifecycle contract are unchanged. A member that is added to an Item that is sealed as Incomplete follows the rule for late evidence of transition I2.
- The obligation to prove that the Worker processed the instruction (A-FLT-76) is not part of this record. It belongs to the owner of the execution attempt.

## Reasoning

The earlier attempts failed review because the memory of the process stood in for a stored fact. With two stored facts, each reader and each interruption point can tell what is known from the Item alone.
