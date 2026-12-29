---
status: Accepted
id: pending_question_identity
date: "2026-12-29"
level: L2
decider: SUPERVISOR with LINE-M under ENG-FORMAT-GRANT-020-1224
ruling: "Quality hunt D15, duplicate IDs at creation return 400 invalid_request and stored duplicates return 409 recovery_required. LINE-M de8cd7a3 reviewed the contract."
discussion: "Quality hunt Q3, duplicate questions and stale answers, December 29, decisions-qh.md D14–D16 and D35–D38"
supersedes: none
---

# Distinguish invalid question input from a damaged pending request

## Question

What can the person answering a question do when two prompts share one answer slot?

## Options

Treating every duplicate as invalid input asks the person to correct a stored request they cannot change. Refusing to read old duplicates hides what they need to inspect. Choosing one prompt risks applying an answer to the wrong question.

## Criteria

Engineering Doctrine D-P4, D-P6 and D-P15. Protocol A-PRT-56, A-PRT-57 and A-PRT-71 require durable publication, one winning decision and inspection when the records disagree.

## Choice

Reject an ambiguous request while its author can correct it. If an already stored request is ambiguous, keep it available for inspection and require recovery before accepting a new answer or withdrawal.

## Premises

Each question has one answer slot keyed by its ID. The person reads the completed request Item. The pending record decides whether an answer can still win.

## Effects

- [Protocol](../core/protocol.md#pending-request-semantics) adds A-PRT-134. A-PRT-57 continues to govern exact replay. The implementation is L1.
- `PendingQuestionsSchema` replaces independent array checks in `runtime/openkit-work-supply.ts` and `runtime/worker-tool-operations.ts`. The shared Gate comparison replaces the local uniqueness check in `storage-operations/workspace.ts` and joins answer validation in `history/gate.ts`, which previously accepted any answer object.
- The distinction clarifies the duplicate-ID clause of the September 30 pending request contract in light of its missing-owner rule and the May 31 human attention contract. Retained Item decoding stays unchanged.

## Reasoning

A stale answer can consume the one decision before the correct answer arrives. Matching every requested field to the person’s answer prevents that loss. Matching the request to its Item also catches a changed prompt that still uses the same ID.
