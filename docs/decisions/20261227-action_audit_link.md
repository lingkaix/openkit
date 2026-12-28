---
status: Accepted
id: action_audit_link
date: "2026-12-27"
level: L1
decider: LINE-M under the engineer's approved Action and evidence decisions
ruling: "ENG-SPC-RULES-1227, ENG-FORMAT-GRANT-020-1224, independent review 26aebdc4 section 8, LINE-Q 32b11cd1"
discussion: "Action request history and the authorized Workspace Audit reader, 27 December"
supersedes: none
---

# Follow an approved write through Workspace Audit

## Question

How can an authorized reader distinguish the approved Action from a nearby call without disclosing its arguments?

## Options

The isolated link builder took caller-supplied event IDs. Its example could pass without a single stored event. Persisting a second history would duplicate the Gateway and Gate evidence. Returning the prepared request in Audit would disclose private values.

## Criteria

Engineering Doctrine D-P6, D-P13 and D-P15, A-EVD-4, A-EVD-7, A-EVD-8 and A-POL-111 apply.

## Choice

Use the existing Gate decision and capability admission and finish events, as the Worker delivery case does. Link the Gate resource to the approval ID in the admission summary and both call events by capability call ID. Keep the actual write request ID distinct from the approval ID.

## Premises

1. Audit filters events by current Thread visibility before returning Workspace results.
2. The approval ID names a Gate resource. Only a protocol request UUID fits the Audit request ID.
3. Declared target names distinguish the affected fields. Target values belong in authorized detail.

## Effects

- NanoCore `generative-kernel/action-calls.ts` includes effect and bounded target field names in the existing capability admission summary. The call retains its original private Thread and Turn.
- `contract/m3-joined-actions.test.ts` reads the decision and both call events through `audit.workspace-list` and checks a second reader with Workspace access. This replaces the constructed link example in `generative-kernel/action-lifecycle-m3.test.ts` and its unused builder in `generative-kernel/action-decision.ts`.

## Reasoning

The existing reader checks actual access to the Thread. Event identity, actor, request and outcome come from their writers. Summary text grants no authority.
