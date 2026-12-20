---
status: Accepted
id: external_agent_requester_migration
date: "2026-12-20"
level: L2
decider: engineer
ruling: ENG-FORMAT-OCP-1220 (decision log 2026-12-20 03:56Z), applied by SUP-FORMAT-OCP-APPLY-1220
discussion: "d20-prefreeze-edits independent review rounds 1-2 and the canary escalation SUP-PFE-AUTHORITY-1220, 2026-12-20"
supersedes: none
---

# Admit External-Agent Requester In Retained Workspace Data Through An Appended Migration

## Question

How does the `external-agent` requester kind enter the retained `pending_requests` data shape before the format freeze, given ENG-FORMAT-OCP-1220's classification of the three pre-freeze edit groups?

## Options

1. Edit the Workspace `0000_baseline.sql` CHECK in place. Rejected: the post-cutover rule in `apps/nanocore/drizzle/README.md` requires schema-changing releases to append one SQL file per scope, and boot verifies the installed baseline hash — an in-place edit breaks every populated root's identity check.
2. Defer the value to its feature landing. Rejected: the need (#955 external access) is present, and ENG-FORMAT-OCP-1220 classifies a new value in a closed core authority set as a core change belonging to the pre-freeze format package. The freeze is not a permanent ban: after it, the same admission remains possible through an accepted one-way migration (A-EVO-19), but as a core change with L2 sign-off at the freeze boundary. Deferral would only re-classify present need into that costlier path.
3. Append an additive Workspace migration that rebuilds `pending_requests` with the widened CHECK, while runtime readers continue to fail closed on the value. Chosen.

## Criteria

- ENG-FORMAT-OCP-1220: formats are closed for the core and open for extension; the engineer approved the three pre-freeze shapes in direction. SUP-FORMAT-OCP-APPLY-1220 classified each group by `docs/core/contract-evolution.md` A-EVO-13..19: requester kind `external-agent` is a new value in a closed core authority set — core, lands before freeze, as an appended additive Workspace migration instead of a baseline edit.
- DA-2: unknown core values fail closed at readers; the data shape may admit a value before any runtime producer or consumer accepts it.
- `apps/nanocore/drizzle/README.md`: after the cutover, schema-changing releases append one SQL file per affected scope; both baseline hashes and existing populated roots stay intact.

## Choice

One appended migration `0001_external_agent_requester_kind.sql` in the Workspace journal: SQLite cannot widen a CHECK in place, so the table is rebuilt row-by-row with rowids preserved, its three indexes and two goal-scope triggers recreated verbatim, and the rewrite pass disabled for exactly the rename (`PRAGMA legacy_alter_table` toggled inside the migration and restored at its end) because no references need rewriting and the rewrite parse cannot see the dropped table. Nothing else changes: the raise codec, the owner decode boundary, and every other runtime reader keep refusing `external-agent` as an unknown core value until its feature lands; both baseline files stay byte-identical.

## Premises

- The three pre-freeze shapes were fixed by the 12-13 OCP consensus; the rework never changed them, only their classification and landing vehicle.
- No producer of `external-agent` rows exists yet; the migration prepares retained data shape only. Principal binding, Thread binding, revocation and delivery ship before runtime issuance opens.
- The security-trigger response levels R2-R4 are a service-owned journal, additive — they land with the evaluators at activation, not pre-freeze. The Task `budgetReserved` field is an additive optional field on a strict authority-bearing shape — it lands with rr-budget-ledger, not pre-freeze. Both groups and their proofs travel with their features and are no part of this record.

## Effects

- The Workspace journal gains entry idx 1; fresh roots and populated roots reach the same widened data shape, the populated path proven by an upgrade test that carries rows and rowids across the rebuild.
- Runtime behavior is unchanged: raising, decoding or routing an `external-agent` request fails closed exactly as before (`closedValue` at `src/runtime/pending-requests.ts`, recovery_required at the read boundary).
- The decision itself is the engineer's (ENG-FORMAT-OCP-1220). Final sign-off on this landing as a completion remains with the engineer; nothing in this record claims that gate.
- Wider consequence per the ruling, recorded here for traceability only: the remaining format package is re-classified into core-meaning changes versus additive extensions under d20-format-reclass, and the post-cutover path is proven per journal under f20-additive-migration-proof.

## Reasoning

A closed core authority set fails unknown values closed at admission (A-EVO-14), and its membership evolves only through accepted one-way migrations (A-EVO-19) — after the freeze as a core change with L2 sign-off, never through a reader that tolerates or coerces. The value therefore enters the data shape now, inside the pre-freeze package the ruling assigns it to; but an in-place baseline edit destroys the identity every existing root is verified against. The appended migration is the only shape that satisfies both constraints, and it doubles as the first exercise of the post-cutover path the system will use for every later additive change. Keeping the runtime readers closed costs nothing — no producer exists — and preserves the DA-2 invariant that unknown core values stop at the boundary rather than routing through a default branch.
