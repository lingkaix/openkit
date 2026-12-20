---
status: Accepted
id: core_reference_refresh
date: "2026-12-20"
level: L1
decider: SUPERVISOR
ruling: SUP-DOCS-REF-REFRESH-1220
discussion: "Core scope sprint, reference refresh and Policy coverage ruling of 20 December 2026"
supersedes: none
---

# Identify the Missing Technical Administration Check

## Question

Which evidence can a reviewer use to check the authority required for technical administration?

## Options

- Cite the current transport test. It refuses standard input and output transport even for an administrator, so it cannot distinguish valid administrator authority from ordinary membership.
- Mark the promise for review until a test exercises the authority boundary.

## Criteria

Engineering Doctrine D-P6 and D-P13 require an identifiable owner and evidence that tests the claimed property.

## Choice

Record the coverage gap and keep the authority requirement unchanged.

## Premises

A-1. The former named case no longer exists in `apps/nanocore/src/auth/qp2-inline-authority.test.ts`. Its replacement tests the accepted transport.

A-2. The check for a positive original generation and closure coverage moved within the command reader.

## Effects

- [Policy A-POL-60](../core/policy.md#technical-administration) now identifies review as its enforcer.
- The [Fault Tolerance decision](20261219-core_seed_fault_tolerance.md#effects) points to the current location of the same generation check.

## Reasoning

Rejecting an unavailable transport says nothing about which credential would authorize an available operation.
