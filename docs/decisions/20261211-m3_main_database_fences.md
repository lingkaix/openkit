---
status: Accepted
id: m3_main_database_fences
date: "2026-12-11"
level: L1
decider: primary (SUPERVISOR) under engineer ruling ENG-MODULE-FIRST-1210 and ENG-M-PRIMARY-1210
ruling: ENG-MODULE-FIRST-1210, ENG-M-PRIMARY-1210, SUP-M2-SCOPE-1210 (M3 unit K4)
discussion: "Convergence Phase M: M1 module map, M2 compare-plan and the M3 minimum for Phase R"
supersedes: none
---
# Fence Database Handle Calls and Query Candidates on Main and Literal ATTACH DATABASE (M3 K4)

## Question

Before Phase R moves database work behind the Database port (P03), how does the repository stop new synchronous database handle work on the Main thread and a connection that joins a second database file?

## Options

- A new Main-thread database checker. Rejected: `scripts/validate-main-sync-apis.mjs` already follows the static value-import closure of `apps/nanocore/src/index.ts` and keeps a shrink-only allowlist of synchronous native calls, including the 11 SQLite constructors (Q-2).
- Fence only handle-factory calls on Main. Rejected: Main code that receives a connection can add a query without a new handle site.
- Add the handle-factory and query-candidate kinds of K3 to the Main census, and a literal `ATTACH DATABASE` kind to the storage census with no allowance. Chosen.

## Criteria

- Engineering Doctrine D-P5, D-P8 and D-P11; AGENTS.md Q-2 and Q-7; `scripts/validate-main-loop-baseline.mjs` and this census guard Main-thread work.
- M3 minimum K4: fence the Main sites and test the P03 distinction between a refusal before post and an unknown outcome after post. Static reachability does not prove that Main ran a query; the runtime measurement stays with unit U1.

## Choice

`scripts/validate-main-sync-apis.mjs` records a `handle:<factory>` site for each Database handle-factory call and a `query:<method>` site for each query candidate in the Main closure, also in Database-owned files, because a handle opened or a query run on Main is synchronous work on Main whichever owner calls it. The factory names, the query-candidate rule and the operation identity have one home: `handleFactory`, `factoryMember()`, `handleFactoryCall()`, `queryCandidateCall()` and `enclosingOperation()` in `scripts/validate-storage-access.mjs`; the lexical alias resolution has one home in `scripts/lib/source-bindings.mjs`. So a Main site is found and keyed as a K3 site is: the key of every Main site of every kind, SQLite constructors included, hashes owner, enclosing operation and call. `scripts/validate-storage-access.mjs` records each string or template text that contains `ATTACH DATABASE` as a `sql:attach` site in any production file; there are none today, so any new one fails. The P03 contract test `apps/nanocore/src/storage/database-port.contract.test.ts` proves the post and acknowledgement distinction through the port.

## Premises

- The M2 counts in the Main closure are 202 factory calls and 1,575 query candidates; today's census finds 200 handle sites in 194 keys and 1,564 query sites in 1,554 keys in 942 Main modules.
- A literal `ATTACH DATABASE` is the only way that production code joins a second SQLite file to one connection; a computed SQL string is outside this static check.

## Effects

- `scripts/validate-main-sync-apis.mjs`: new `handle:<factory>` and `query:<method>` site kinds; owner and operation in every site key; lexical alias resolution.
- `scripts/main-sync-api-allowlist.json`: 200 handle sites in 194 keys and 1,564 query sites in 1,554 keys are seeded; the other 895 sites are re-keyed with owner and operation into 848 keys, at unchanged counts per file and kind.
- `scripts/validate-storage-access.mjs`: exports `handleFactory`, `factoryMember()`, `handleFactoryCall()`, `queryCandidateCall()` and `enclosingOperation()`; new `sql:attach` site kind with no allowance.
- `apps/nanocore/src/storage/database-port.contract.test.ts`: new P03 contract test by an independent test author.

## Reasoning

Both censuses already have identity keys and shrink-only allowances, so each fence costs one rule. One home for the factory names keeps the Main fence and the owner fence in step. The Main fence does not exempt the Database owner, unlike K3, because it guards the Main-loop budget, not ownership.

The independent review of the first version rejected the handle-only fence: a query on a connection that Main code received passed, an aliased factory call passed, and a call moved between operations kept its key. The query-candidate kind, the shared alias resolution and the operation identity close these three gaps with regression tests. The census stays static: U1 measures whether Main runs a query at runtime.

The second review found two more gaps with ordinary code: a local alias that shadowed an import resolved to the import, because the alias table was file-global; and a call moved between class fields, or a SQLite constructor moved between functions, kept its key. The binder-based lexical resolution and the uniform owner and operation identity close both classes (see `docs/decisions/20261211-m3_database_handle_ratchet.md`); regression tests fail on the previous version.
