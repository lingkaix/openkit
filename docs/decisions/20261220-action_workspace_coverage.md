---
status: Accepted
id: action_workspace_coverage
date: "2026-12-20"
level: L1
decider: Action registry and agent hub program owner
ruling: ENG-PRO-SCOPE-1219
discussion: "ACTION-INVENTORY-TA-1220, ACTION-REGISTRY-DESIGN-V2-1219 section 3"
supersedes: none
---

# Test foreign Workspace admission for Action operations

## Question

Which Action and connector operations can the Workspace caller exercise through the existing HTTP authorization fixture?

## Options

An invented Action reference could hide a lookup failure. Counting an administrator refusal as Workspace coverage would credit the wrong decision. Ignoring nested Workspace selectors would leave the connector operations unclassified.

## Criteria

[Operation mediation](../core/mediation.md#operation), [administrator eligibility](../core/policy.md#administrator-eligibility) and engineering doctrine D-P13 and D-P15 require evidence that reaches the relevant admission check.

## Choice

The HTTP fixture uses the second Workspace's real Light App export for pinned requests and checks refusal before lookup or dispatch. The inventory explains the earlier administrator check for each connector operation.

## Premises

1. The caller has a credential limited to the first Workspace.
2. Administrator admission precedes catalog scope checks even for the caller's own Workspace.

## Effects

- In `apps/nanocore/src/cross-workspace-authorization.test.ts`, `ROWS` and `COVERED_CASES` cover `action.search`, `action.describe`, `action.read` and `action.call` with an HTTP 403 response, the Workspace refusal code, disclosure checks and unchanged state.
- The same inventory records specific coverage gaps for `administration.connector-stage`, `administration.connector-inspect`, `administration.connector-select`, `administration.connector-disable` and `administration.connector-remove`. No test runner case is skipped.

## Reasoning

The existing Light App record cases supply the foreign Workspace and mutation snapshots. The Action operation tests show how to pin a real export by app ID, Action ID, digest and revision. Together these let the fixture exercise admission even while dispatch remains closed.
