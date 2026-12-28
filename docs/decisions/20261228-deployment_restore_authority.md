---
status: Accepted
id: deployment_restore_authority
date: "2026-12-28"
level: L2
decider: Engineer, with the restore and Vault owners applying the accepted directions
ruling: "ENG-RESTORE-POINT-IN-TIME-1227, ENG-RESTORE-ACCESS-CHANNELS-1227 and Vault V10 and V11, 2026-12-26"
discussion: "Whole-deployment restore, 2026-12-28; LINE-M restore-deployment-authority-rc9, R1 e8719763 correcting the Server rotation evidence ruling 57623594"
supersedes: none
---

# Restore the captured deployment without restoring permission to act outside it

## Question

Which evidence decides ownership, access and external use when an administrator replaces a deployment with its backup?

## Options

Substituting a later owner, intersecting memberships or applying a later Policy mixes two points in time. Requiring every owner to be able to sign in rejects a valid disabled owner. Using the backup alone for credentials can undo a withdrawal. Matching local tool digests does not show that the destination still belongs to the same party. A shared deployment ID alone does not distinguish two copies with different rotation histories.

## Criteria

Engineering Doctrine D-P4, D-P6, D-P13 and D-P15; A-FLT-71, A-FLT-98, A-IDN-22, A-STO-123, A-STO-124, A-VLT-30 and A-VLT-34.

## Choice

Use the capture for Users, ownership, memberships and both Policies. Check the owner's membership independently of sign-in status. Leave a disabled owner's Workspace available for explicit administrator recovery. Compare each readable owner for outside evidence and disclose what could not be compared. Retain only proved current sign-in credentials. End grants and shares, disable external tools and require an administrator to review the restored deployment before using provider credentials or showing values. Keep confirmation separate from proof that an earlier holder stopped.

## Premises

The stopped operator establishes common lineage, known writer provenance and exclusive custody independently of the deployment ID. The backup is sealed before its own creation Audit. Requiring that event in the replaced Core would prevent repeated recovery from a verified backup without proving exclusive custody. The Server rotation owner checks compatible transition histories and the receipt owner can transfer the original live evidence. The existing restore and Host epoch records distinguish a new restore from earlier confirmations and earlier places.

## Effects

- `docs/core/fault-tolerance.md`: A-FLT-98 enforcer titles only.
- `packages/protocol/src/operations.ts`, `packages/app-api-schemas/src/vault-operations.ts` and `apps/nanocore/src/policy/default-policy.ts`: operation metadata, inputs, outputs and entry classes for `vault.restore-status`, `vault.restore-confirm` and `vault.restore-declare-place`.
- Under `apps/nanocore/src/storage/`, `membership-copy.test.ts`, `restore-keeps-endings.test.ts`, `restore-reconciles-supply.test.ts` and `restore-deployment-authority.test.ts` distinguish captured authority from outside proofs and test recovery and reauthorization. `vault-whole-restore.contract.test.ts` checks repeated recovery, conflicting rotations, withdrawal, holder history and confirmation. `restore-authority-projection.contract.test.ts` and `restore-settles-work-and-schedules.test.ts` use the corresponding restore setup.
- `apps/nanocore/src/contract/a-whole-restore-uses-the-copied-channel-settings.test.ts` and `apps/nanocore/src/storage/shared-sandbox-lifecycle.contract.test.ts` sign in the captured owner with fresh credentials when no deployment is replaced.

## Reasoning

The single-Workspace restore already separates a captured membership from effective access, but it uses a present Server outside its copy. The whole deployment contains that Server. Its Vault uses the existing Workspace merge for endings and the Server rotation owner for the transition and its receipt together. Neither a reusable password from a backup nor an earlier administrator confirmation proves current permission.
