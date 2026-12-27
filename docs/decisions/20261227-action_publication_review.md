---
status: Accepted
id: action_publication_review
date: "2026-12-27"
level: L1
decider: LINE-M under the approved Action registry and Policy decisions
ruling: "ENG-ACTION-PLAN-GO-1226, ENG-SPC-RULES-1227, LINE-M 5c7b64a4 and c8ca9bb7"
discussion: "Action authoring answer section 6.3 and the Action publication review of 27 December"
supersedes: none
---

# Check restrictions where a catalog change takes effect

## Question

How can the Gateway keep a restriction effective when another binding, version or catalog starts supplying an Action?

## Options

Reviewing only the proposal missed direct selection and shared server re-entry. Accepting a restriction list from the client let it omit a rule. Reading admitted Policy inside the storage worker imported Main's Policy compiler into the native worker. Checking only available local entries could reveal a shared credential after removal.

## Criteria

Engineering Doctrine D-P6, D-P8 and D-P15, A-MED-12, A-POL-119 and A-POL-124 apply. The local identity rule comes from the Agent supply invariants and legacy:docs/specs/20260907-mcp_catalog_management.md.

## Choice

Reuse the connector review's admitted Policy projection and Supply's existing publication transaction. Main reads the projection after admission. The writer compares the Policy write count with the current Core view and evaluates the switch against the catalog under its revision check. The existing catalog composition rule determines which shared servers a Workspace sees. Completed replay uses the original command identity.

## Premises

1. The Workspace and Server catalog writers share the storage worker. A Workspace write can read Core through its declared Core view.
2. The catalog retains a removed local entry. Its identity still hides the shared binding.
3. A changed version can select another tenant at the same endpoint. The original definition can become current again.

## Effects

- NanoCore `catalog/connector-review.ts`, `catalog/catalog-operations.ts` and `capability/server-mcp-operations.ts` supply current restrictions to the selection and binding calls in `catalog/supply-storage.ts`. No public command or retained field changes.
- `catalog/resource-catalog.ts` and `catalog/restriction-hold.ts` check source and class changes. `generative-kernel/external-actions.ts` applies the same local identity and shared disable rule to search, resolution and authorized preview.
- `contract/action-preview-boundary.test.ts` covers removal, shared re-entry and return to an earlier version. The existing storage and Worker controls use the same admitted Policy supplier.

## Reasoning

A Workspace can lose access while another Workspace continues using the same definition. Checking each affected Workspace at publication preserves that distinction without storing a second version history.
