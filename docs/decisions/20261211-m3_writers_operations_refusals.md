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
# Track Fact Writers, Give Each Database Operation One Owner, and Keep Refusals as Floors (M3 K6)

## Question

Before Phase R fills owners in parallel, how does the repository make sure that each effect keeps one agreed writer and its existing refusal, so that a fill cannot add a second writer, a second acknowledgement or a silent success without review?

## Options

- Keep the two object-model totals. Rejected: a fill can add a writer to a fact that already has two writers, or move a hold, without changing either total.
- A new operation registry in code with owner, file family and transaction per key. Rejected: M3 creates no registry on the current branch; the D2 registry `transactionHandlers` already holds the 80 operations and dispatches each request through one FULL transaction.
- Record each operation's file family. Rejected for now: every handler runs on the bound database of its own request through the single dispatch, so a per-key file family adds no check today; the fill that adds a cross-file operation adds it.
- Keep the members and holds by identity, give each registry key one deciding owner in the module map with a single-dispatch check, and keep typed refusal constructions as floors. Chosen.

## Criteria

- Engineering Doctrine D-P6, D-P11, D-P13 and D-P15; AGENTS.md Q-2, Q-7 and V-5; `docs/core/fault-tolerance.md` Invariants on unknown outcomes and acknowledgement.
- M3 minimum K6: track the members of the 29 multiple-writer facts and 4 holds without an exit, baseline the 80 operation keys with one deciding owner, and preserve each refusal until its owning replacement passes.

## Choice

`scripts/check-object-model.mjs` compares, in repository mode, the writers (`operation @ citation path`) of each multiple-writer fact, the holds without an exit, and the production construction count of each `new <Name>Refusal(...)` class with `scripts/object-model-baseline.json`. New writers and holds fail; removed ones fail until `--write-baseline` shrinks them. Refusal counts are floors: a lower count fails, `--write-baseline` only raises a floor, and lowering one is a reviewed edit. `docs/core/module-map.json` gains `operations`: the registry location and the deciding owner of each of its 80 keys, from the M2 handler table. `scripts/check-module-deps.mjs` fails on a key without an owner, an owner entry without a key, an unknown owner, or a second reference to the registry besides its dispatch.

## Premises

- The current registry keys equal the 80 keys of the M2 D2 handler table; each M2 key has exactly one semantic owner.
- M3 counted 7 production typed-refusal construction sites with a rule that its sources do not state. The floor counts every production `new <Name>Refusal(...)` site (316 sites in 16 classes), a superset that keeps the 7 whatever their rule.

## Effects

- `scripts/check-object-model.mjs`: repository mode with the member, hold and refusal ratchet; `--root` and `--write-baseline` options; a positional model path still validates only. The printed counts are unchanged.
- `scripts/object-model-baseline.json`: new; 29 facts with 99 writers, 4 holds, 16 refusal floors.
- `docs/core/object-model.md`: describes the ratchet.
- `docs/core/module-map.json` and `docs/core/module-map.md`: new `operations` section.
- `scripts/check-module-deps.mjs`: the operation owner and single-dispatch check.

## Reasoning

Identity keys turn the two totals into reviewable members, as K1 and K2 did for imports. The deciding owner of an operation has one home next to the owner of each path, so a fill that moves an operation changes one map entry. A refusal is the fail-closed behavior that a fill must keep until its replacement passes (V-5); a floor makes its removal a reviewed change instead of a silent one. Keying the floor by class, not by file, lets a fill move a refusal between files without churn.
