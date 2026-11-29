---
status: Accepted
date: "2026-11-29"
decider: Engineer
---
# v0.2.0 In-Place Breaking Changes

## Decision

v0.2.0 is an explicit authorized reset for the dev, a1 and a2 deployments only. Each named deployment receives a fresh installation without retained 0.1 data. v0.2.0 has no reader for 0.1 retained data, no migration path from 0.1, and no general user reset procedure.

The v0.2.0 in-place window ends at the v0.2.0 tag. Inside that window, a settled App API operation may change in place. The breaking list is the `### Breaking operation changes` section under `## Changes since the previous candidate` in `release-notes/v0.2.0.md`, not a separate file. A landing that changes an operation replaces that operation's recorded digest and adds one line for that change. The line form is ``- `operation id` `old digest` → `new digest` — non-empty reason``.

The consequence is that v0.2.0 carries all breaking changes in one step. The cleanup creates no compatibility reader, deprecated shim, dual write, migration path, or reusable reset procedure.

This ruling does not change authorization, security, credential handling, retention holds, or revocation. Those obligations stay binding.

[Contract Evolution](../core/contract-evolution.md#retained-data-continuity) owns the reset boundary and the operation-change allowance.

## Reason

The engineer ruled: "0.1 deployments exist only on dev, a1 and a2, with no production data. v0.2.0 carries all breaking changes at once. The three hosts get a fresh install without retained data. 0.1 is not a frozen guarantee; the purpose of the incompatible 0.2 is to clean up in one step."

The engineer also ruled: "A settled App API operation may change in place inside the v0.2.0 window; the landing replaces the recorded digest and adds one line to one breaking list that feeds release-notes/v0.2.0.md; the allowance ends at the v0.2.0 tag."

## Rejected Alternatives

- Carry 0.1 retained data forward through a reader or migration: the named deployments have no production data, and a migration path would keep complexity that v0.2.0 exists to remove.
- Keep every settled App API operation digest unchanged during the v0.2.0 window: the cleanup would need parallel shapes or later fragmentation without protecting production data.
- Provide a general user reset procedure: the authorization names dev, a1 and a2 only.

## Revisit When

A 0.1 deployment outside dev, a1 and a2 is found, production data is present on a named deployment before cutover, or a request asks to extend in-place operation changes beyond the v0.2.0 tag.

## Affected Owners

- [Contract Evolution](../core/contract-evolution.md)
- [Control Kernel And Service Storage](20261120-control_kernel_and_service_storage.md)
- [Contract Stability Baseline](../specs/20260715-contract_stability_baseline.md)
- [Release Management](../specs/20260829-release_management.md)
- [App Update Delivery](../specs/20260910-app_update_delivery.md)
