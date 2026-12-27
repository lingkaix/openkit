---
status: Accepted
id: operations_agent_administration_entry
date: "2026-12-26"
level: L2
decider: engineer
ruling: "ENG-UPGRADE-OPS-AGENT-1225, SUP-OPS-AGENT-ANCHOR-1226 for the Core text and ENG-FORMAT-GRANT-020-1224 for the stored forms"
discussion: "Operations agent review of 2026-12-26, sprint-knowledge section 6 and core-text-operations-agent-1226.md"
supersedes: none
---

# Let the Assistant review Worker image maintenance in a Server administration Thread

## Question

Who can investigate a Worker image update that needs judgment when no person requested the work, and where can administrators find the recommendation?

## Options

- Keep only the mechanical notice. It identifies a blocked update but leaves each administrator to reconstruct its history.
- Use a person's private administration conversation. This would disclose private context to a run that nobody requested and tie the history to one administrator.
- Choose the Assistant's administration entry with a narrowed agent principal and one Server-owned Thread. The current administration team can review the work across changes of personnel.

## Criteria

Product Vision §9.1, Engineering Doctrine D-P4, D-P5, D-P6 and D-P15, and A-POL-4, A-POL-64, A-POL-67, A-POL-80 and A-POL-93.

## Choice

The engineer chose mechanical selection for compatible images and a bounded review for changed defaults or layout and repeated audited failures. One current Server Policy statement supplies the operations of the review and identifies the responsible administrator. The Assistant can recommend an activation and can submit a finding to the Knowledge Manager for a person's decision. Current administrators retain control of both decisions.

## Premises

A-1. The Server-owned Thread record and the Assistant's administration entry already support work that persists across a change of administrator.

A-2. The maintenance permission identifies one Agent and one responsible human. An earlier grant expresses no consent to autonomous reads or proposals.

A-3. A typed maintenance outcome and committed Audit events distinguish a case needing judgment from an attempt that never reached a write.

## Effects

- `docs/core/policy.md` extends A-POL-64 to autonomous administration and names the contract cases in `apps/nanocore/src/administration/operations-agent.contract.test.ts`.
- `docs/core/architecture.md` explains the second way Core starts the Assistant's administration entry and identifies the Thread owner.
- `packages/protocol/src/models/policy-v1.ts` extends the `worker-environment-maintenance` member of `PolicyGrantV1Schema` with optional `agentOperations`. The Workspace subset stays unchanged.
- `docs/core/retained-format-register.json` records the Server administration Thread and its Turn actor in “Thread and Turn records” and the optional operation list and rollback limit in “Server Policy permission to select a Worker image”.

## Reasoning

The Worker image selection in `worker-environment-maintenance.ts` already checks the author's current authority and the rules that restrict it. Sharing that evaluation keeps the two uses of the grant consistent. Reusing the Server Thread and the Turn request identity keeps a case visible and prevents a second recommendation for the same Agent, target image and reason.
