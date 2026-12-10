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
# Ratchet Database Handle-Factory Calls and Query Candidates Outside the Database Owner (M3 K3)

## Question

Before Phase R fills the Database port (P03), how does the repository reject a new place outside Database that opens a SQLite connection, obtains a database handle or runs a query on a connection that it received?

## Options

- Add a new checker for database access. Rejected: `scripts/validate-storage-access.mjs` already parses every production source, keys each physical-access site by file, kind and expression hash, and keeps a shrink-only baseline (Q-2).
- Track only handle-factory calls and rely on them to bound queries. Rejected: a function that receives a connection from its caller can add a query without any new open or factory call, so handle sites do not bound where a query outside Database starts.
- Track every `get`, `all` or `run` call. Rejected: these names are shared with many non-database receivers.
- Add a `handle:<factory>` and a `query:<method>` site kind (the M2 query-candidate rule) to the existing checker, exempt files that the module map assigns to Database, and seed today's sites. Chosen.

## Criteria

- Engineering Doctrine D-P5, D-P8 and D-P11; AGENTS.md Q-2, Q-3 and Q-7.
- M3 minimum K3: reject new foreign SQLite opens, handle escapes and unsupplied connections, so that a raw handle does not enter a first port.

## Choice

`scripts/validate-storage-access.mjs` records a `handle:<name>` site for each call of a named Database handle factory (the `open*Db` family, the read-connection helpers, `getCoreDb` and `tryOpenImmutableArchivedWorkspaceDb`) in a file that `docs/core/module-map.json` does not assign to Database. It also records a `query:<method>` site for each `prepare`, `pragma`, `exec` or `transaction` call whose receiver text names a database (`sqlite`, `db` or `database` as a word), the M2 query-candidate rule, in every production file, Database files included: the census inventories the candidates, and the foreign-owner rule applies to the factories. A production file is a file inside the module-map perimeter; the perimeter exclusions remove tests, test support and fixtures, as in the M2 inventory, so a test-only change adds no handle or query site. The file-write and SQLite kinds keep their scope. The TypeScript binder resolves each callee to its nearest lexical declaration (`scripts/lib/source-bindings.mjs`), so the check finds a factory through a renamed import, a namespace member, a destructured binding, a local alias in any scope, a default parameter value and parentheses, and a parameter or local declaration that shadows an import is not mistaken for it. A callee that resolves to an import of the SQLite module keeps the `sqlite` kind, also when its local name looks like a factory. The key of every site hashes the owner, the enclosing operation (the named functions, methods, accessors, class fields, classes and variables around the call, `<module>` at top level) and the call text, so a call that moves to another operation or whose file moves to another owner gets a new key; this is the M3 call-site identity of owner, file, enclosing operation and call. The owner comes from `assignOwners()` in `scripts/check-module-deps.mjs`, which also rejects a port whose path belongs to another owner, so both checks read one validated map. The baseline holds today's sites and only shrinks.

## Premises

- A function that receives a handle from its caller is supplied; a function that calls a factory obtains its own connection. A factory call outside Database is therefore an unsupplied connection or a handle escape.
- The factory names are the M2 inventory of handle factories; a new factory in Database needs its name added here before callers outside Database can use it without detection.
- The query-candidate rule is the M2 receiver rule that measured 1,766 candidates in the whole perimeter; a receiver with another name (for example `scopeDb`) is outside it.
- The check is a drift ratchet for cooperating agents that write ordinary code, not containment against code that hides a call on purpose. A call that the parser can resolve to a factory name is detected; a computed member name, `Reflect.apply`, `.call` or `.apply` on a stored function and `eval` are outside static detection.

## Effects

- `scripts/validate-storage-access.mjs`: new `handle:<factory>` and `query:<method>` site kinds; Database-owned files may call the factories, and their query candidates are inventoried; every site key includes owner and operation; a module map that fails validation stops the check.
- `scripts/lib/source-bindings.mjs`: lexical binding resolution shared with `scripts/validate-main-sync-apis.mjs` and the restricted-name check of `scripts/check-module-deps.mjs`.
- `scripts/check-module-deps.mjs`: exports `assignOwners()`, which validates that each port path belongs to the owner that names it; the module boundary result is unchanged.
- `scripts/storage-access-baseline.json`: 178 handle sites in 174 keys and 1,743 query sites in 1,731 keys are seeded (119 of them in 11 Database files); the 287 file-write sites in 273 keys and 12 SQLite opens are re-keyed with owner and operation, at unchanged counts per file and kind except two `write` calls on a `FileHandle` parameter, which the file-global alias table had matched by name only (the writable `open` of each handle stays a site); two byte-write sites in `packages/storage/src/private-tree.ts` (`mkdtemp`, `rm`), which the P02 Files port commits added without a baseline entry, are added.

## Reasoning

The existing checker already gives identity keys, a shrink-only baseline and parsing that sees aliases, so a new site kind costs one rule and one seed. Reading the owner from the module map keeps one home for file ownership (DM-1). M2 counted 181 calls outside Database with its own extractor; the seed is today's measured set. The `worker-runtime` domain counts that already fail on main (exports 82 to 84, cross-directory imports 10 to 11) are outside this change.

The independent review of the first version found five checker gaps. All are closed with regression tests that fail on that version: an aliased, namespace, destructured or parenthesized factory call was missed; a SQLite import with a factory-like local name was counted as a handle; a call that moved between operations kept its key; the storage scan accepted a port owned by another module; and overlapping package export patterns resolved to the first match instead of the most specific one (see `docs/decisions/20261210-m3_owner_map_ratchet.md`). This was the second review failure on the scope of the checker (P-15), so the third premise above states that scope, and later reviews test the check against it.

The third review found three more gaps inside that premise, each with ordinary code: a local alias in one function hid a factory call in another, because the alias table was file-global; a site moved between class fields, a direct SQLite open moved between functions, and a file moved to another owner kept their keys; and the Database files' 119 query candidates were outside the census. Instead of a fix for each form, this change closes each class: the binder gives lexical scope, every site of every kind carries owner and operation, and the census covers every production file. Regression tests fail on the previous version.

The fourth review found a false red: the census also counted handle and query sites in `*.test-support.ts` files, which the module map leaves outside the perimeter, so a correct test-only change failed `pnpm check:repo`. Handle and query sites now count only inside the perimeter, and a regression test keeps the same call in a perimeter file a site; 29 keys and 30 sites in test-support and fixture files leave the baseline, and no site is added. The same review found that a factory given as a default parameter value was missed; the binder now follows a parameter initializer. A known limit stays: two methods of the same name on different object literals in one file share an operation label, so a call that moves between them keeps its key. A distinct method name or a named function gives such a call its own key.
