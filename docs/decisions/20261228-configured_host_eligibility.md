---
status: Accepted
id: configured_host_eligibility
date: "2026-12-28"
level: L2
decider: "Engineer for multi-Host dispatch and delegated independent format reader for the retained member"
ruling: "ENG-MULTI-HOST-1212, SUP-M4-TWO-TARGET-1227 (0484cdb7), M4-FORMAT-READ-R2 (3337c28e and 3d69f0a9) under ENG-FORMAT-GRANT-020-1224"
discussion: "M4-FORMAT-READ-R2 c31a9f31, approved schema diff ced470241d978328a15dc8e3a5b8001a539aa4ba47e355a1186e768eec9b56c2"
supersedes: "Only the single-Host cardinality clauses in the archived contracts listed under Effects"
---
# Explicit Host eligibility in server configuration

## Question

How can a server dispatch work to two enrolled Hosts without restoring authority to every machine ever enrolled in the Data Root?

## Options

- Deriving eligibility from enrollment or retained Epochs would let an omitted predecessor take new work.
- Replacing the default with a list would change retained files and leave enrollment, credential delivery and diagnostics without their existing target.
- Adding an optional list beside the default preserved those operations and gave the operator explicit control over dispatch.

## Criteria

Engineering Doctrine D-P4, D-P6, D-P8 and D-P15, retained data continuity under A-EVO-17/18/65/88, Host ownership under A-RUN-7/16/24/25 and writer exclusion under A-FLT-74.

## Choice

The approved design added optional `nanohost.additionalIdentityIds` beside `identityId`. The startup projection supplies the membership check for dispatch and permanent fencing. Each connection still needs its own active enrollment for this deployment and the current transport revision.

## Premises

- [Enrollment by identity in a deployment](20261213-nanohost_enrollment_key.md) already permits distinct identities in one Data Root. Its default operations, credential slots and enrollment rules remain unchanged.
- The existing Host fence operations can address identifiers through 256 characters. Changing the legacy default bound would invalidate some retained files.

## Effects

- `packages/config-schema/src/server.ts` and `server.test.ts` add and exercise `OpenKitNanoHostConfigSchema.additionalIdentityIds`. Each new identity is distinct from the default and its peers, unpadded, secret-free and 1 through 256 characters long. Omission and an empty list keep default-only eligibility.
- `apps/nanocore/src/config/runtime-config.ts` and its tests classify the member as restart-required. `composition/hosts.ts`, `hosts/nanohost-transport-admission.ts`, `hosts/nanohost-place.ts` and `hosts/host-fence.ts` bind allocation and both fence checks to startup membership. `contract/two-hosts-balance-and-fence.test.ts` exercises the listener and placement through Core.
- In the archive tagged `legacy-docs-20261205`, only the single-Host restriction changes in `20260628-nanocore_config_identity_contract.md` line 54, `20261116-nanohost_transport.md` line 55, `20260802-nanohost_runtime_and_transport.md` line 102 and `20260629-worker_runtime_communication_model.md` lines 30 and 40. The dedicated listener, rendezvous, TLS, slot ownership and restart fence are unchanged.

## Reasoning

The existing startup reload path for `nanohost.identityId` keeps a changed file from authorizing a new peer in a running process. The existing Host fence check protects each configured online Host. A configuration edit cannot establish the physical end of a writer. Older strict readers reject the new member even when empty, so downgrade requires preserving the original configuration and evidence, stopping and fencing affected writers and restoring compatible default-only configuration with the member omitted.
