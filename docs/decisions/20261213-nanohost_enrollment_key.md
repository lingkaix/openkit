---
status: Accepted
id: nanohost_enrollment_key
date: "2026-12-13"
level: L2
decider: engineer
ruling: ENG-FORMAT-ALL-1212, ENG-MULTI-HOST-1212
---

# Allow Several NanoHost Identities In One Deployment

## Question

How can a Data Root retain a second NanoHost identity without weakening the first identity's enrollment checks?

## Options

Keep the deployment unique, give each Host a separate deployment, or keep one deployment and key each Host by its integration identity.

## Criteria

The Data Root owns the deployment ID. Enrollment must reject a duplicate active identity and preserve the Token history of a decommissioned identity. The settled operations must still address the configured default.

## Choice

Keep the identity primary key and remove the unique index on deployment. For example, after Host A enrolls in deployment D, Host B can enroll in D. A second enrollment of active A in D fails. If A's identity row is missing, its Token history in D still blocks that pair. The decommissioned row permits reactivation of the same pair and preserves its creation time.

## Premises

The [Data Root enrollment rule](20261207-nanohost_enrollment_deployment_identity.md) still applies. The [fresh installation rule](../core/contract-evolution.md#retained-data-continuity) permits an in-place change to the v0.2.0 baseline.

## Effects

- The [retained format register](../core/retained-format-register.json) changes the reader boundary for NanoHost integration identities and transport metadata.
- The NanoHost extension baseline keeps `nanohost_integration_identities.identity_id` unique and permits repeated `deployment_id` values. The Token owner index covers the exact pair.
- `enrollNanoHostTransportIdentity` in `auth/nanohost-transport-native.ts` checks that pair before inserting the first Token. The operation checks the Data Root deployment before delivery.
- `nanohost.enroll` and `nanohost.runtime-target` retain their default target and request digests. This change adds no target selector or dispatch behavior.

## Reasoning

A deployment identifies the Data Root. Each Host has its own enrollment history. The existing identity primary key and Token owner index cover both lookups, so another index would duplicate the keys.
