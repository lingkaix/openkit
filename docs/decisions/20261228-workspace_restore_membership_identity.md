---
status: Accepted
id: workspace_restore_membership_identity
date: "2026-12-28"
level: L2
decider: Engineer
ruling: "H-8 984eda3f, 2026-12-28, relayed by LINE-M 3c6924da"
discussion: "Restore of a Workspace with a Channel connection or a personal Vault share outside its copy, 2026-12-28"
supersedes: "a_workspace_connection_ends_with_a_membership, premise 2 only"
---

# Keep the identity of a membership only for the same active stay

## Question

When does restoring one Workspace preserve the identity used by a Channel key or a personal Vault share outside the backup?

## Options

Keeping the ID on every readable restore revives an old key after a readable removal. Changing every ID ends a valid connection even when both records prove the same stay. Removing the member or changing the member's rights substitutes later internal state for the captured state.

## Criteria

Engineering Doctrine D-P4, D-P6 and D-P15; A-POL-35, A-COM-40 and A-VLT-34.

## Choice

Keep the captured member and revision. Compare the active membership IDs in the captured and present Workspace for that User. Use a new ID when they do not prove the same stay. The whole-deployment path keeps captured identities and resets external connections and shares separately.

## Premises

1. The existing membership writer keeps the ID on a role change and allocates a new one on return after removal.
2. A readable database can show that a stay ended. An unreadable membership family cannot prove continuity. Both Channel keys and personal shares refer to a particular stay.

## Effects

- `docs/core/policy.md`, A-POL-35: the identity condition for a single Workspace restore.
- `apps/nanocore/src/auth/membership-copy.ts`, `restoreCapturedPeople`: use the same membership ID allocation as return after removal in `storage-operations/workspace.ts`.
- `apps/nanocore/src/contract/a-person-manages-their-channels.test.ts`: a readable removal does not restore a key. `apps/nanocore/src/storage/membership-copy.test.ts` and `apps/nanocore/src/storage/vault-share-lifecycle.test.ts` distinguish the returned member from the earlier stay.

## Reasoning

One identity at the membership writer lets both consumers reject an old grant without a second write outside the Workspace. A change of ownership alone does not end a stay.
