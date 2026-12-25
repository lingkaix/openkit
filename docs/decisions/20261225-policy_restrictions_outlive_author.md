---
status: Accepted
id: policy_restrictions_outlive_author
date: "2026-12-25"
level: L2
decider: Clean base sprint supervisor
ruling: "SUP-RESTRICTION-STAYS-1225 of 2026-12-25: a restriction stays in force after its author loses authority until a current authorized human withdraws it through the full-diff widening check"
discussion: "Review of Server Policy restrictions for named persons (policy-unified-auth-1219) compared author-authority checks for permissions and restrictions"
supersedes: none
---
# Policy restrictions stay in force after their author loses authority

## Question

When the human who authored a Policy statement loses the authority that allowed them to write it, should a restriction (a prohibition, an approval requirement, or a required gate) end automatically together with permissions, or remain in force until a current authorized human withdraws it?

## Options

- End every statement, including restrictions, when its author loses authority. Rejected. Losing authority would silently widen access by lifting active prohibitions, approval requirements, or required gates, violating fail-closed safety (`D-P15`, `S-1`, `S-2`).
- Keep restrictions in force after their author loses authority while continuing to end permissive statements automatically when their author loses authority. Chosen.

## Criteria

Engineering Doctrine `D-P15` and `RT-1`; `AGENTS.md` `S-1` and `S-2`.

## Choice

`docs/core/policy.md` (`A-POL-93`) distinguishes permissive statements from restrictions. Except for a quarantine prohibition, any statement ends when its container closes, its expiry passes, or its uses are consumed. A statement that permits something also ends when its author's authority ends. A restriction, which is a prohibition, an approval requirement, or a required gate, stays in force after its author lost that authority, until a current authorized human withdraws it through the full-diff widening check.

Not every enforcement point follows this rule yet; a later change of this area completes it.

## Premises

1. The loss of one person's authority must never widen the rights of another person or agent.
2. Current authorized humans retain the full-diff widening path to inspect and withdraw any active restriction that is no longer wanted.

## Effects

- `docs/core/policy.md`, `A-POL-93`: narrows automatic author-loss termination to statements that permit something, and requires prohibitions, approval requirements, and required gates to remain in force until a current authorized human withdraws them through the full-diff widening check.
- Server Policy restrictions for named persons follow this rule immediately. Not every enforcement point follows this rule yet; a later change of this area completes it.

## Reasoning

Ending a permission when its author loses authority fails closed because no one can exercise a grant whose grantor is no longer trusted. Ending a restriction for the same reason fails open because revoking or removing one administrator or member would silently restore blocked actions. Separating permissions from restrictions keeps both cases fail-closed without blocking current authorized humans from lifting a restriction deliberately.
