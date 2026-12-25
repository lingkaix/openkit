---
status: Accepted
id: accepting_a_review_loses_no_files
date: "2026-12-25"
level: L2
decider: SUPERVISOR, as the design channel of the engineer
ruling: "s2-canary-docs-1225: the accepted reason of the accept rule moves into the repository as a Core promise with its deciding test"
discussion: "Comprehension test of the visible-work sprint: a reader could not find the reason of the accept rule in the repository"
supersedes: none
---
# Accepting a review never loses files that can still arrive

## Question

Core refuses to accept a review of Worker files while more files can still arrive at the same place. The rule and its test are in the code, but no Core document says why it is owed. What does Core state?

## Options

- Leave the rule to the code and the test. Rejected. A later change could remove the wait as a needless delay, and nothing would say that files are lost by it.
- Wait until the Sandbox has stopped, or until no Worker runs. Rejected. A Sandbox stays open after a Turn, so a person would wait although nothing can arrive any more.
- Accept at once and refuse the files that arrive later. Rejected. The work of a Worker would be lost.
- Wait exactly while a Worker of the same work slot can still deliver files that Core has not recorded. Chosen.

## Criteria

Engineering Doctrine D-P6 and D-P15; the Keep Test of `docs/core/README.md`; the Guarantee Tiers of `docs/core/doctrine.md`.

## Choice

A-STO-122 states the promise, its reason and its limits. It has tier 1, because it protects work that a person has not yet decided about. The states of a Sandbox and of a Host that decide whether files can still arrive belong to the code.

## Premises

1. Core refuses arriving files when the accepted state of the work slot is no longer the one that they were collected from.
2. Core knows from its own records which Workers of a work slot still owe their files.
3. One storage worker runs the check and the acceptance in one transaction, so no request for files can start between them.

## Effects

- `docs/core/storage.md`: A-STO-122 is new.

## Reasoning

A person who accepts a review expects to decide about the files that they see, and not to discard files that they were never shown. The cost is a short wait with a stated reason.
