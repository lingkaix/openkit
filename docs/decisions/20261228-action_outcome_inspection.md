---
status: Accepted
id: action_outcome_inspection
date: "2026-12-28"
level: L1
decider: LINE-M under the approved Action and evidence decisions
ruling: "ENG-SPC-RULES-1227, LINE-M 5018bf42 and bf6a71b7, independent representation review 14ae40e2380c, LINE-Q 36e612ca, 079e1fce, a57c4927 and 7645a343"
discussion: "Action caller contract 3a5a60283029, 28 December"
supersedes: 20261227-action_audit_link
---

# Inspect an outside Action without sending it again

## Question

How can a person recover the outcome after losing a reply, and how can an administrator identify a selection that prevents Worker launch?

## Options

Invoking the Action can send a new request if Core has no proof of the first one. A summary can omit information and a single page can omit the decision. A second history duplicates the owners. A current catalog shows neither the Agent's loaded selection nor what a past Turn could use.

## Criteria

Engineering Doctrine D-P6, D-P8, D-P13 and D-P15, A-MED-8/16/17, A-PRT-58/60/103–109, A-FLT-2, A-POL-65/67/104, A-VLT-3/32–33 and A-EVD-4/7/8 apply.

## Choice

Project the Gate and the Gateway call inside the existing Workspace Audit read. Use the authorized Gate preview for exact values. Share the launch resolver with an administrator read for the selected Agent and Workspace. A completed Core call and an acknowledgment from the destination are different facts.

## Premises

1. A denied request can have a Gate but no outside call. The deciding person can differ from the requester.
2. The Worker Tool that asked for consent and the Tool that used the grant have separate identities. A direct read can lack retained binding evidence.
3. An empty response can mean acceptance without completion. An injected response, an old root and an unverified optional field cannot attest the destination's acknowledgment.

## Effects

- This supersedes only the summary-based join in [the earlier decision](20261227-action_audit_link.md). `packages/app-api-schemas/src/audit.ts` adds `actionLinks` to the Workspace page. The Workspace reader in `apps/nanocore/src/audit-events.ts`, `history/action-approval-operations.ts` and `entry/audit-operations.ts` retains the visibility and page boundary. The original events remain unchanged.
- `packages/app-api-schemas/src/pending-request.ts` adds `action` to the available approval effect. `history/approval-effect.ts` and `generative-kernel/action-calls.ts` use the same complete effect for disclosure and grant admission.
- `packages/app-api-schemas/src/action-operations.ts` types `currentSelection` and `usableGrants` and permits only `http-202-accepted` for an optional `destinationObservation` on a write. `catalog/connector-compiler.ts` does not treat a cancelled body as a complete reply. `capability/gateway-storage.ts` excludes unverified observations from sanitized exports and keeps them separate from retry evidence. This change activates no observation writer and changes no retained record.
- `packages/protocol/src/operations.ts` and `packages/app-api-schemas/src/connector-operations.ts` add `administration.connector-worker-check`. `capability/server-mcp-operations.ts` checks current administrator and Workspace access. `runtime/worker-supply.ts` supplies the same per-selection decision to launch and inspection.
- `packages/app-api-schemas/src/index.test.ts` includes an empty link list for a Goal event. The MCP description case in `packages/app-api-schemas/src/action-operations.test.ts` distinguishes the default write question from the current approval decision under A-POL-102/104. It checks both boolean values, required write evidence and omitted read evidence.
- `contract/m3-joined-actions.test.ts`, `contract/worker-connector-delivery.test.ts` and `contract/worker-connector-selection.test.ts` exercise the public projections. `catalog/connector-compiler.test.ts` and `storage/action-receipt-fault-isolation.test.ts` cover cancellation, unverified evidence and export.

## Reasoning

The existing winning finish, Gate decision and authorized Workspace page already own the relevant facts. Joining those records lets a reader distinguish an unanswered request, an actual refusal and a recorded effect without granting a new right to act.
