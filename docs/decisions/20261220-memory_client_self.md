---
status: Accepted
id: memory_client_self
date: "2026-12-20"
level: L1
decider: SUPERVISOR
ruling: SUP-MEMORY-SELF-1220 under ENG-USER-TOKEN-1219
discussion: "Supervisor ruling on User-scoped clients and personal Memory, 2026-12-20"
supersedes: none
---

# Limit User client access to personal Memory

## Question

How can a User authorize a client to save a page and read their own Memory without granting general API access?

## Options

A general API grant would reach unrelated self operations. Treating the client as a signed-in human would lose its credential and issuer checks. An operation-specific self grant keeps both boundaries.

## Criteria

Engineering doctrine D-P6 and D-P15, [Identity](../core/identity.md) and [Policy](../core/policy.md).

## Choice

The current User client can create a new personal page and read or list its own pages and Sources. Core derives the owner from the authenticated User. Existing native notebook checks continue to guard each read and publication.

## Premises

A client may deliver external content. It has no authority to select another User, approve a proposal, register a Source or edit an existing page.

## Effects

- `packages/app-api-schemas/src/memory.ts` admits a User bearer for `memory.create` with `knowledge.write` and for `memory.read`, `memory.list`, `memory.source.read` and `memory.source.list` with `knowledge.read`. The two settled Source projections change for v0.2.0.
- `apps/nanocore/src/operation-resolvers.ts` and `apps/nanocore/src/policy/workspace-access.ts` restrict the association to the selected self operation and the current client and issuer chain. No new retained credential or general `api.call` grant is needed.

## Reasoning

The existing scoped notebook owner knows which bytes a User owns. Its read checks also protect creation, suppression and model-facing disclosure. Keeping those checks in place preserves the same bounds for remote clients.
