---
status: Accepted
id: m3_rust_guest_boundaries
date: "2026-12-11"
level: L1
decider: primary (SUPERVISOR) under engineer ruling ENG-MODULE-FIRST-1210 and ENG-M-PRIMARY-1210
ruling: ENG-MODULE-FIRST-1210, ENG-M-PRIMARY-1210, SUP-M2-SCOPE-1210 (M3 unit K5)
discussion: "Convergence Phase M: M1 module map, M2 compare-plan and the M3 minimum for Phase R"
supersedes: none
---
# Check Rust Owner Directions and Narrow the Guest Byte Allowance (M3 K5)

## Question

Before Phase R fills the Environment provider (P16), the NanoHost node link (P17) and the Worker Shim (P19), how does the repository reject a new reverse Rust dependency and keep the guest helper limited to the two Files byte operations?

## Options

- A separate Rust checker. Rejected: the owner map and the identity baseline already cover the NanoHost Rust files, so a second checker would be a second home for the same owners (DM-1).
- Symbol-level private checks for Rust paths. Rejected for now: M3 requires direction checks for the Rust pairs, and a `crate::` path names a module, not an exported item, without a full Rust resolver.
- An allowance for every Worker Shim file to the private-tree entry. Rejected: M3 permits the two operations for the one guest helper only.
- Read Rust crate paths and module declarations in `scripts/check-module-deps.mjs` for direction, and let an allowed entry narrow its importers, targets and names. Chosen.

## Criteria

- Engineering Doctrine D-P8, D-P11 and D-P15; AGENTS.md Q-3 and Q-7.
- M3 minimum K5 and ports P02 and P19: check the Rust file pairs, start from the 10 reverse provider-to-link edges, permit only `createPrivateTree` and `removePrivateTree` for `packages/worker-shim/src/credential-helper-agent.ts`, reject a wildcard, a deep import or a path through the full storage entry, and check the resolved export and its dependencies.

## Choice

For each Rust perimeter file the checker reads `crate::name` paths and `mod name;` declarations outside test items, with the M2 scan rule, and records a cross-owner pair that no allowed entry permits as a `wrongDirection` key. An allowed entry can carry `importers` and `symbols` in addition to `targets`; an entry with `symbols` admits only those names through a package export entry, and its target must import no perimeter file. A `targets` or `importers` path must belong to the entry's owner. The Worker Shim to Files entry names the guest helper, `packages/storage/src/private-tree.ts` and the two names.

## Premises

- The scan rule is the one that produced the M2 counts. Macros and paths through `use` aliases stay outside it, as M2 stated.
- `packages/storage/src/private-tree.ts` imports only Node built-in modules.

## Effects

- `scripts/check-module-deps.mjs`: Rust direction pairs; `importers` and `symbols` on allowed entries; hard errors for a narrowing path outside its owner and for a restricted target with a perimeter import.
- `docs/core/module-map.json`: the Database to Files entry with the planned `packages/storage/src/bytes.ts` target is removed, because no such file exists and the entry permitted nothing; the restricted Worker Shim to Files entry is added.
- `docs/core/module-map.md`: describes narrowed entries, the guest rule and the Rust direction check.
- `scripts/module-boundary-baseline.json`: the 10 M2 provider-to-link Rust pairs are added and the guest helper's private-tree key is removed.
- `docs/core/convergence-baseline.json`: `module-deps.wrongDirection` is 2,246 (2,237 plus 10 Rust pairs minus 1 guest key).

## Reasoning

The 10 new keys are the same pairs as M2 `rust-cuts.tsv`, and no other Rust pair is cross-owner outside the allowed directions, so the seed records existing debt and adds coverage; the larger count is not a loosening. Naming the importer and the two symbols makes the guest rule exact without a special case in code. The removed Database entry did not change any result, because every Database import of Files was already a wrong-direction key; the fill that adds a byte entry adds its allowance in the same change.
