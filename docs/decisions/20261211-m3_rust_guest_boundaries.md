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

For each Rust perimeter file the checker reads `crate::name` paths and `mod name;` declarations outside test items, with the M2 scan rule, and records a cross-owner pair that no allowed entry permits as a `rustDirection` key, a count of its own beside `wrongDirection`. An allowed entry can carry `importers` and `symbols` in addition to `targets`; an entry with `symbols` also names `importers` and one exact `specifier`, and admits only those names imported through that specifier. The specifier must resolve through a package export to the entry's target, and the target must export each name. In the importer, each restricted name may only be the callee of a direct call: a re-export, a namespace import, an export, an assignment, an argument or an object property makes the value available to other code and is a hard error. The target must import no perimeter file. A `targets` or `importers` path must belong to the entry's owner. The Worker Shim to Files entry names the guest helper, `packages/storage/src/private-tree.ts` and the two names.

## Premises

- The scan rule is the one that produced the M2 counts. Macros and paths through `use` aliases stay outside it, as M2 stated.
- `packages/storage/src/private-tree.ts` imports only Node built-in modules.

## Effects

- `scripts/check-module-deps.mjs`: Rust direction pairs as the new `rustDirection` count; `importers`, `symbols` and `specifier` on allowed entries; hard errors for a narrowing path outside its owner, for a restricted target with a perimeter import or without a restricted name, for a specifier that does not resolve to the target and for a restricted name that escapes its importer.
- `docs/core/module-map.json`: the Database to Files entry with the planned `packages/storage/src/bytes.ts` target is removed, because no such file exists and the entry permitted nothing; the restricted Worker Shim to Files entry is added.
- `docs/core/module-map.md`: describes narrowed entries, the guest rule and the Rust direction check.
- `scripts/module-boundary-baseline.json`: the 10 M2 provider-to-link Rust pairs are added under `rustDirection` and the guest helper's private-tree key is removed.
- `scripts/check-convergence-ratchet.mjs` and `docs/core/convergence-baseline.json`: `module-deps` gains the count key `rustDirection` (10, first introduction); `wrongDirection` is 2,236 (2,237 minus 1 guest key).

## Reasoning

The 10 new keys are the same pairs as M2 `rust-cuts.tsv`, and no other Rust pair is cross-owner outside the allowed directions, so the seed records existing debt and adds coverage; the larger count is not a loosening. Naming the importer and the two symbols makes the guest rule exact without a special case in code. The removed Database entry did not change any result, because every Database import of Files was already a wrong-direction key; the fill that adds a byte entry adds its allowance in the same change.

The independent review of the first version found two gaps in the guest rule and one in the count: a second package export name for the same file passed, the helper could export a permitted name again for other Worker Shim files, and adding the Rust pairs to `wrongDirection` raised a count that the predecessor check (`--predecessor`) requires not to rise. The exact specifier, the forwarding check and the separate first-introduction count close them with regression tests. Grouped Rust `use crate::{...}` paths stay outside the M2 scan rule.

The second review found two more gaps with ordinary edits: deleting the package export or renaming a target name left the check green, and an exported object literal with the two names forwarded them to another file. A list of forwarding forms cannot be complete, so the check now states the positive rule: the importer may only call the names, and the specifier and the names must resolve. Regression tests fail on the previous version.
