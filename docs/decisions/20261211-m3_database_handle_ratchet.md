---
status: Accepted
id: m3_database_handle_ratchet
date: "2026-12-11"
level: L1
decider: primary (SUPERVISOR) under engineer ruling ENG-MODULE-FIRST-1210 and ENG-M-PRIMARY-1210
ruling: ENG-MODULE-FIRST-1210, ENG-M-PRIMARY-1210, SUP-M2-SCOPE-1210 (M3 unit K3)
discussion: "Convergence Phase M: M1 module map, M2 compare-plan and the M3 minimum for Phase R"
supersedes: none
---
# Ratchet Database Handle-Factory Calls Outside the Database Owner (M3 K3)

## Question

Before Phase R fills the Database port (P03), how does the repository reject a new place outside Database that opens a SQLite connection or obtains a database handle?

## Options

- Add a new checker for database access. Rejected: `scripts/validate-storage-access.mjs` already parses every production source, keys each physical-access site by file, kind and expression hash, and keeps a shrink-only baseline (Q-2).
- Track every query candidate (`prepare`, `exec`, `get`, `all`, `run` on a receiver) as a blocking key. Rejected: the method names are shared with non-database receivers, the M2 count is 1,766 candidates, and a query needs a handle, so the handle sites already bound where a query outside Database can start. The M2 extractor stays the measurement tool for query candidates.
- Add a `handle:<factory>` site kind to the existing checker, exempt files that the module map assigns to Database, and seed today's sites. Chosen.

## Criteria

- Engineering Doctrine D-P5, D-P8 and D-P11; AGENTS.md Q-2, Q-3 and Q-7.
- M3 minimum K3: reject new foreign SQLite opens, handle escapes and unsupplied connections, so that a raw handle does not enter a first port.

## Choice

`scripts/validate-storage-access.mjs` records a `handle:<name>` site for each call of a named Database handle factory (the `open*Db` family, the read-connection helpers, `getCoreDb` and `tryOpenImmutableArchivedWorkspaceDb`) in a file that `docs/core/module-map.json` does not assign to Database. The owner comes from `assignOwners()` in `scripts/check-module-deps.mjs`, so both checks read one map. Direct SQLite opens keep their existing `sqlite` kind. The baseline holds today's sites and only shrinks.

## Premises

- A function that receives a handle from its caller is supplied; a function that calls a factory obtains its own connection. A factory call outside Database is therefore an unsupplied connection or a handle escape.
- The factory names are the M2 inventory of handle factories; a new factory in Database needs its name added here before callers outside Database can use it without detection.

## Effects

- `scripts/validate-storage-access.mjs`: new `handle:<factory>` site kind; Database-owned files are exempt; a module map that fails validation stops the check.
- `scripts/check-module-deps.mjs`: exports `assignOwners()`; the module boundary result is unchanged.
- `scripts/storage-access-baseline.json`: 187 handle sites in 139 keys are seeded; two byte-write sites in `packages/storage/src/private-tree.ts` (`mkdtemp`, `rm`), which the P02 Files port commits added without a baseline entry, are added.

## Reasoning

The existing checker already gives identity keys, a shrink-only baseline and parsing that sees aliases, so a new site kind costs one rule and one seed. Reading the owner from the module map keeps one home for file ownership (DM-1). M2 counted 181 calls outside Database with its own extractor; the seed is today's measured set. The `worker-runtime` domain counts that already fail on main (exports 82 to 84, cross-directory imports 10 to 11) are outside this change.
