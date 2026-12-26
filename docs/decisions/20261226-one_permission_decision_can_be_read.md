---
status: Accepted
id: one_permission_decision_can_be_read
date: "2026-12-26"
level: L1
decider: Access seat 416e6323; format seat 28e5fe96 for the operation and the names that it reads
ruling: "gh-652: a person opens why something was allowed or refused; only an administrator gets the comparison with the present Policy, and a record that cannot name its rules says so"
discussion: "Issue 652. The list of permission decisions showed the outcome of a decision, and no page showed the reason of one."
supersedes: none
---

# One permission decision can be read

## Question

A person sees that a Tool call was allowed or refused. How do they learn why, and what may the answer say about the Policy of today?

## Options

- Filter the list in the client. Rejected. The list has pages, so an old decision is not in the part that was loaded.
- Decide again with the Policy of today. Rejected. That is another decision, with other facts, and it would look like the reason of the first one.
- Add the names of the rules to each stored decision now. Rejected for this change. It changes a stored format and has its own unit; this operation reads what the records hold.
- Read one record, and compare the text of the statements that it names. Chosen.

## Criteria

Product Vision, people can see what happened and why; Engineering Doctrine D-P5, D-P6, D-P13 and D-P15.

## Choice

`permission.decision-read` gives one decision of a Workspace as `permission.workspace-list` gives it, to the same readers. An unknown decision, a decision of another Workspace or of the server, and one of a Thread that the reader may not open give one same answer. A current administrator also gets `rules`: each Policy statement that the record names, its part in the decision and whether its text is the same today.

## Premises

1. The same text does not mean that the statement would decide the same today. The answer therefore speaks of the text only.
2. A decision that a gate stopped names the gate by its earlier decision. The final decision alone cannot say that no rule took part.
3. A stored kernel trace holds names without their origin, and the ID of a statement can be any text. Only a name that nothing else can have proves a statement, and only the exact names of Core prove that none took part. Every other name leaves the answer open.

## Effects

- `permission.decision-read` in `packages/app-api-schemas/src/governance-operations.ts` and `packages/protocol/src/operations.ts`: a new operation, `release-coupled`, with the right `audit.read`.
- `ReadWorkspacePermissionDecisionResponseSchema` and `PermissionDecisionRuleSchema` in `packages/app-api-schemas/src/audit.ts`: new. `rules` is absent for a reader who is not an administrator, null when the record cannot name its rules, and empty when the record shows that none took part.
- Row "Workspace permission, Audit and Vault use" in `docs/core/retained-format-register.json`: the names of matched kernel rules now have a reader. No stored field changes.

## Reasoning

The record is the only witness of the reason. The answer adds nothing to it, except a comparison that only an administrator can use.
