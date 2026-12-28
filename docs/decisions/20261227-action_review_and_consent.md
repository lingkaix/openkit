---
status: Accepted
id: action_review_and_consent
date: "2026-12-27"
level: L1
decider: LINE-M under the approved Action registry and Policy decisions
ruling: "ENG-ACTION-PLAN-GO-1226, ENG-POLICY-DEFAULTS-1226, ENG-SPC-RULES-1227, LINE-M 921316b5"
discussion: "Server connector authoring answer sections 6 and 9, and LINE-M Gateway convergence"
supersedes: none
---

# Check the reviewed proposal and the authority for the exact Action

## Question

How does Core distinguish the proposal that an administrator reviewed, the call that a person approved and the result that the caller may still read?

## Options

A caller-supplied restriction list or grant status can omit a restriction. A local Connection label can identify several different destinations. Repeating an approved call after a lost reply can repeat its effect. A second approval or Policy store would split authority between owners.

## Criteria

Engineering Doctrine D-P6, D-P13 and D-P15, A-MED-8/12, A-POL-102–107/118/119/124, A-PRT-58–61 and A-VLT-32/33 apply.

## Choice

Use the confirmed catalog, the admitted Policy and the Vault. Stage and select carry the review identity through the existing Supply command and replay checks. At use the Gateway asks the Policy owner for a decision with the exact subject and target. The existing Gate binds a pending call. The same-transaction Turn Audit identifies the original session for asynchronous re-entry, not its authority. The existing receipt owns a write outcome. The existing captured Tool call owns a Worker approval.

## Premises

The catalog revision changes on publication. Policy writes and re-selection invalidate older reviews. Vault material can change without a catalog edit. The catalog contains scoped identities and nonsecret settings, and an admitted credential has an identity and material version. A new sign-in is not the original sign-in.

## Effects

- `packages/app-api-schemas/src/action-operations.ts`: `action.connector-check.input.connection`, `action.describe.output.authority` for external Actions and `action.read.input.requestId`. The projection excludes credential identifiers and the internal evaluation trace.
- `packages/app-api-schemas/src/connector-operations.ts`: `administration.connector-stage` and `administration.connector-select` use `expectedProposalDigest` and `expectedPolicyWrites` for general connectors. Stage uses `proposedEndpoint`; select uses `confirmedVersionHeaders`. `administration.connector-list` reads the confirmed Server entries and revision for an administrator.
- `packages/protocol/src/operations.ts` and `scripts/operation-stability.json`: register `administration.connector-list` as a release-coupled read. The OpenAPI document and the operator CLI project the operation definitions.
- NanoCore `catalog/connector-review.ts`, `catalog/resource-catalog.ts`, `catalog/supply-storage.ts` and `capability/server-mcp-operations.ts` enforce the confirmed selection, grant and restriction checks. The Policy write count is checked again at publication.
- NanoCore `operation-admission.ts`, `generative-kernel/action-calls.ts`, `generative-kernel/external-actions.ts`, `history/action-approval-operations.ts` and `runtime/worker-tools.ts` bind and recheck the current issuer chain, occurrence, approved arguments, Policy and exact Connection. The Connection digest includes the scoped source, endpoint, nonsecret catalog settings, audience, binding revision and active credential identities and versions. No new stored field is needed.
- NanoCore `contract/connector-review.test.ts`, `contract/connector-grant-use.test.ts`, `contract/m3-joined-actions.test.ts` and `contract/worker-connector-selection.test.ts` cover activation, replay, changed authority, consent and Turn completion.

## Reasoning

The Supply command, Gate and capability call answer different questions. Their existing identities keep replay separate from a new attempt. Only the current authority owner can decide whether the result may be disclosed.
