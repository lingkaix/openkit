---
status: Accepted
id: a_workspace_connection_ends_with_a_membership
date: "2026-12-26"
level: L2
decider: engineer, through the format grant for v0.2.0; the format reviewer of sprint-quality for the stored field; the design by the sprint-connect owner
ruling: "ENG-FORMAT-GRANT-020-1224, with the independent review of Channel management and the format review of 2026-12-26"
discussion: "sprint-connect, section 4.5, Channel management"
supersedes: none
---
# A Workspace connection ends with one membership

## Question

A Workspace connection stops when the member who supplied its access leaves. How does Core know this after the same person has joined again?

## Options

- Compare the person only. Rejected. A return then revives access that had ended, without a decision of a present member.
- Write a hold into the connection when the member leaves. Rejected. Every way to leave a Workspace, and every restore, would need this second write.
- Compare the time of joining or the revision of the membership. Rejected. Two joins can have the same time, and a revision can repeat after a restore.
- Store the identity of the membership with the key, and compare it with the present one. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P6 and D-P15; A-COM-40.

## Choice

Each stay of a person in a Workspace has its own identity. The connection keeps the identity of the stay for which its key was given. Core refuses the connection when the value is missing, unknown or different. A new key from a present member, who can be the same person after their return, stores a new value. If Core cannot prove the present stay of this member, it makes no key and the earlier one stays as it is.

## Premises

1. A change of role keeps the identity of a stay. A return after a removal gets a new one.
2. A readable restore keeps the identity. After an unreadable one nobody can prove an earlier stay, so the connection needs a new key.

## Effects

- `packages/channels/src/records.ts`, `ConnectionSchema.membership`: the stored value, in the configuration family of `docs/core/retained-format-register.json`. A connection of a person or of the Server has none.
- `apps/nanocore/src/policy/operation-authorizer.ts`, `currentMembershipId`: the one place that reads the present stay.

## Reasoning

The end of a membership is one fact with one owner. Deriving the refusal from it at each use leaves no second record that a removal could miss.
