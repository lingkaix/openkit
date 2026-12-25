---
status: Accepted
id: tests_signal_only_their_own_processes
date: "2026-12-25"
level: L1
decider: SUPERVISOR, with the primary of the Host work
ruling: "SUP-PROBE-PIDNS-1225: put the general part of the rule into the test author rules"
discussion: "A temporary probe ended every session of a development machine, two times on one day"
supersedes: none
---
# Tests signal only their own processes

## Question

Which processes may a test signal, and where may a case run that is meant to harm processes?

## Options

- Leave it to the care of each author. Rejected. The author and the reader of the probe both missed the danger.
- Forbid every signal to a parent or a process group. Rejected. The stop of a Worker, of a server under test and of an installer needs it.
- Allow a signal only to a process that the test started and that is proved to be the same one, and keep harmful cases in their own PID namespace or in a Sandbox. Chosen.

## Criteria

Engineering Doctrine D-P13 and D-P15; the safety baseline S-1 (destructive action) in `AGENTS.md`.

## Choice

The test author rules get TA-15. The case that refuses to start in a wrong place protects also a person who runs the test on their own machine.

## Premises

1. When the parent of a process has ended, the process gets another parent, on a desktop often the service manager of the user. A signal to "my parent" then ends every session of that user.
2. The number of an ended process can be used again by an unrelated one.

## Effects

- `docs/roles/test-author.md`: TA-15 is new.

## Reasoning

The probe let a child kill its parent, to show what remains when a Worker ends its own supervisor. That supervisor was gone earlier than expected, so the signal reached the service manager. A check of the number and a namespace of its own each prevent this; the harmful case needs both, because its subject is the failure itself.
