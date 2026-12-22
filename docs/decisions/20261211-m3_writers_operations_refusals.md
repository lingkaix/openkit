---
status: Accepted
id: m3_writers_operations_refusals
date: "2026-12-11"
level: L1
decider: primary (SUPERVISOR) under engineer ruling ENG-MODULE-FIRST-1210 and ENG-M-PRIMARY-1210
ruling: ENG-MODULE-FIRST-1210, ENG-M-PRIMARY-1210, SUP-M2-SCOPE-1210 (M3 unit K6)
discussion: "Convergence Phase M: M1 module map, M2 compare-plan and the M3 minimum for Phase R"
supersedes: none
---
# Track Fact Writers, Declare Each Database Operation's Owner, Files and Acknowledgement, and Keep Each Refusal (M3 K6)

## Question

Before Phase R fills owners in parallel, how does the repository make sure that each effect keeps one agreed writer and its existing refusal, so that a fill cannot add a second writer, a second acknowledgement or a silent success without review?

## Options

- Keep the two object-model totals. Rejected: a fill can add a writer to a fact that already has two writers, or move a hold, without changing either total.
- A new operation registry in code with owner, file family and transaction per key. Rejected: M3 creates no registry on the current branch; the D2 registry `transactionHandlers` already holds the 80 operations and dispatches each request through one FULL transaction.
- Give each key only one owner. Rejected: one key can serve request subkinds with another deciding owner or another file (for example `transition` selects the User, Workspace or Core file for `command-receipt` and requires Core for `scheduler-work`), and one subkind (`app-kernel` rollback) is acknowledged outside the normal flush.
- Declare every stage of every subkind in the map. Rejected: the request codecs and guards already decide per-stage placement (for example the 48 `standalone-audit` stages), so a copy in the map would be a second home for the same fact (DM-1).
- Keep refusals as one floor per refusal class. Rejected: removing one refusal and adding an unrelated one of the same class keeps the count, so a known refusal can disappear without review.
- Keep the members and holds by identity, declare for each registry key (and each subkind that changes the owner, extends the families or has another acknowledgement) its deciding owner, file families and acknowledging function, check the private registry and its single dispatch inside the acknowledging function, and keep each typed refusal construction site as a floor. Chosen.

## Criteria

- Engineering Doctrine D-P6, D-P11, D-P13 and D-P15; AGENTS.md Q-2, Q-7 and V-5; `docs/core/fault-tolerance.md` Invariants on unknown outcomes and acknowledgement.
- M3 minimum K6: track the members of the 29 multiple-writer facts and 4 holds without an exit, baseline the 80 operation selectors, check one deciding owner, file family and acknowledging transaction per operation or subkind, and preserve each existing refusal until its owning replacement passes.

## Choice

`scripts/check-object-model.mjs` compares, in repository mode, the writers (`operation @ citation path`) of each multiple-writer fact, the holds without an exit, and each production `new <Name>Refusal(...)` construction site, keyed by file, enclosing operation, class and call, with `scripts/object-model-baseline.json`. New writers and holds fail; removed ones fail until `--write-baseline` shrinks them. Each refusal site is a floor: a removed or changed site fails, `--write-baseline` only adds sites, and removing one is a reviewed baseline edit that cites the replacement's passing witness.

`docs/core/module-map.json` gains `operations`: the registry location, its acknowledging function `flush`, the writer call `write` whose transaction commits the dispatch, the route `maintainDatabase` that acknowledges some requests before the dispatch, the eight file families that the writer opens (`app`, `communication`, `core`, `nanohost`, `server-work`, `unscoped`, `user`, `workspace`), and 120 entries. The 80 key entries keep the M2 deciding owners and declare the families of the operation's unspecialized path. The 40 `<key>/<subkind>` entries cover the subkinds with another deciding owner (for example `transition/scheduler-work` by Execution, `server-work-owner/admit-call` by Gateway, `nanohost-owner/capture-gate` by Files), with families beyond the key's (for example `capability/user-permission` on the User file, `execution-attempt/simulator-final` on the NanoHost file), or with another acknowledgement (`app-kernel/rollback` by `maintainDatabase`). `scripts/check-module-deps.mjs` fails on a key without an entry, an entry without a key, an unknown owner or family, a subkind literal that no perimeter source contains, an exported registry, a second registry reference besides the dispatch, a dispatch function that is exported, not called exactly once inside `flush`, or called outside the callback that `flush` passes to `write(...)`. It derives two facts from the code and compares them with the map in both directions. Routes: a call of a declared route inside the `then` branches of enclosing `if` statements whose conditions together test `<x>.operation === '<key>'` (and optionally `<y>.kind === '<subkind>'`) sends that key or subkind to the route, with each `||` operand as one path and nested conditions combined; the entry must declare that acknowledgement, and an entry that declares a route must be sent there. Scope guards: a throwing `if` at the top of a handler, or at the top of a branch that tests a subkind, narrows the families that the selected file (`<x>.scopeDb.scope`) can have; the entry of that key or subkind (or the key entry when the subkind has none) must not declare a family that the guard refuses. A guard in any other branch limits only that branch and is not read.

## Premises

- The current registry keys equal the 80 keys of the M2 D2 handler table; each M2 key has exactly one semantic owner.
- M3 counted 7 production typed-refusal construction sites with a rule that its sources do not state. The floor keeps every production `new <Name>Refusal(...)` site (316 sites in 307 keys, 16 classes), a superset that keeps the 7 if they use that form; a refusal returned in another form (an error code value, an untyped `Error`) is outside this check.
- The families and subkinds come from a read-only survey of every handler and its callees at `b13306648` (each row cites the guard line); all 44 handlers with a single top-level scope guard agree with the declared families, and so do the guards at the top of subkind branches. Normal requests commit in the FULL transaction of the selected file before `flush` acknowledges them; reads of other files inside a handler are query-only peer reads, not second commits.
- These checks are drift ratchets for cooperating agents, as stated in `docs/decisions/20261211-m3_database_handle_ratchet.md`.

## Effects

- `scripts/check-object-model.mjs`: repository mode with the member, hold and refusal ratchet; `--root` and `--write-baseline` options; a positional model path still validates only. The printed counts are unchanged.
- `scripts/object-model-baseline.json`: new; 29 facts with 99 writers, 4 holds, 307 refusal site keys (316 sites).
- [Module map](../core/module-map.md) (retargeted from retired `object-model.md`): describes the module ownership and operation structure.
- `docs/core/module-map.json` and `docs/core/module-map.md`: new `operations` section with `registry`, `families` and `entries`.
- `scripts/check-module-deps.mjs`: the operation entry, private-registry, single-dispatch, transaction, route and scope-guard checks.

## Reasoning

Identity keys turn the two totals into reviewable members, as K1 and K2 did for imports. The deciding owner of an operation has one home next to the owner of each path, so a fill that moves an operation changes one map entry. A refusal is the fail-closed behavior that a fill must keep until its replacement passes (V-5); a floor makes its removal a reviewed change instead of a silent one. Keying each refusal by its site makes a fill that moves a refusal show the removal and the addition in one reviewed baseline diff; a class count could not show which refusal went away.

The independent review of the first version found three gaps, all closed with regression tests: an unrelated refusal of the same class paid for a removed one; an exported registry let a second file dispatch without any check failing; and the map gave one owner per key with no file family or acknowledgement. The survey also found that the M2 owner of six keys (`schema-application`, `recovery-history`, `recovery-safety`, `recovery-move-out`, `recovery-cleanup`, `nanohost-epoch-kernel`) prepares or executes a decision that another module computes (Knowledge, Execution or Vault), and that `write` applies a restore tuple that Workspace decides. These entries keep the reviewed M2 owners; the V release review and the owner reviews decide whether to move them.

The second review found three more gaps with ordinary edits: the map could give `transition/scheduler-work` the Workspace family although its branch refuses every file except Core; it could drop or change the `app-kernel/rollback` acknowledgement although the message handler routes rollback to `maintainDatabase`; and the dispatch could move before the `write` call inside the same `flush`, separating the handler from the commit that acknowledges it. A declared fact that no check reads can drift, so the check now derives routes and guards from the code and pins the dispatch inside the transaction callback. Regression tests fail on the previous version. One refusal key changes its operation name (`bindNanoHostOwner.prepareNanoHostBackend`), because class fields and assigned functions now name the operation; its count is unchanged. The next review found that the first route reader read each enclosing condition alone, so an equivalent nested form of the rollback route (an outer operation test, an inner kind test) failed with a correct map; the reader now combines the conditions, with a regression test.
