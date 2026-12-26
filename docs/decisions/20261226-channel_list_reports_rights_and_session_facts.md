---
status: Accepted
id: channel_list_reports_rights_and_session_facts
date: "2026-12-26"
level: L1
decider: sprint-connect owner
ruling: "My channels review of e130da73f1, points 3 and 6, and the decision on connectionOwners, canManage, ready and input on 2026-12-26"
discussion: "sprint-connect, My channels review and the Channel program session rule in section 13.4"
supersedes: none
---
# Report current rights and session facts for each connection

## Question

How does a person know which connections they can manage and how to confirm an outside end?

## Options

- Infer management rights from listed Workspaces and account details. Rejected: a member who can only use a connection can see the same empty details as its manager.
- Derive readiness from the switch and input capability from the program name. Rejected: an enabled program may be absent, and two connections of the same program can negotiate different capabilities.
- Report rights from operation authorization and availability from the session owner. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P15 and A-COM-39.

## Choice

The list reports the eligible owners for creation separately from existing connections. Each connection names the caller's management right, current readiness and the last agreement on input. The last agreement keeps the form recognizable while the program is stopped. The program catalog no longer claims one direction for all connections.

## Premises

1. A view grants no right to perform a later operation.
2. The current session and its account report decide when a program can exchange messages.

## Effects

- `packages/app-api-schemas/src/channel-management.ts`, `CHANNEL_MANAGEMENT_OPERATIONS`: `channel.list.connectionOwners`, removal of `program.input`, and `connection.canManage`, `connection.ready` and `connection.input` in list and connection results.

## Reasoning

The existing authorization checks and session agreement supply the facts. The App needs neither a copy of Policy nor access to a shared account's private details.
