---
status: Accepted
id: channel_poll_ends_with_the_request
date: "2026-12-26"
level: L1
decider: CONNECT-LEAD
ruling: "sprint-connect Part A, held next and HTTP cancellation, Channel design section 13"
discussion: "sprint-connect, program address acceptance cases"
supersedes: none
---
# End a waiting poll with its HTTP request

## Question

What proves that an idle program receives the next offer without a disconnected request taking its place?

## Options

- Return an empty result as soon as the queue is empty. Rejected. The program has to ask repeatedly to find an offer.
- Race only the HTTP response against a timer. Rejected. An abandoned worker wait can still occupy the session.
- Tie the worker wait to its existing reply port. Chosen. A new request gets a separate port even on the same session.

## Criteria

Engineering Doctrine D-P5, D-P13 and D-P15; A-COM-43.

## Choice

The acceptance cases observe a ready poll before creating an offer. One case first disconnects a previous HTTP request on that session. Both expect the first numbered send in the waiting response, within the program's response budget.

## Premises

1. The manager can observe the latest program request without receiving its contents.
2. A send-only confirmation gives the program work without a second program request.

## Effects

- `apps/nanocore/src/contract/a-person-manages-their-channels.test.ts`: the two `holds a ready poll` cases for the program address under A-COM-43.

## Reasoning

The existing per-request reply port identifies which wait to end. It needs neither a persisted request identifier nor a second session owner.
