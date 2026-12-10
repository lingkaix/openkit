---
status: Accepted
id: m3_owner_map_ratchet
date: "2026-12-10"
level: L1
decider: primary (SUPERVISOR) under engineer ruling ENG-MODULE-FIRST-1210 and ENG-M-PRIMARY-1210
ruling: ENG-MODULE-FIRST-1210, ENG-M-PRIMARY-1210, SUP-M1-ACCEPT-1210, SUP-M2-SCOPE-1210 (M3 units K1 and K2)
discussion: "Convergence Phase M: M1 module map, M2 compare-plan and the M3 minimum for Phase R"
supersedes: none
---
# Assign Each Production Path to One of 20 Owners and Ratchet Import Boundaries by Identity (M3 K1, K2)

## Question

Before Phase R fills modules in parallel, how does each production path get one accountable owner, and how does the repository reject a new private import, a new wrong-direction dependency or a new import cycle?

## Options

- Keep the v1 projection (M1-M9 kernel owners plus N1-N12 product areas) and its four aggregate counts. Rejected: v1 covers NanoCore only, leaves 145 files without an owner and 23 files with two, and an aggregate count lets one owner add a dependency that another owner just removed.
- Add a second map and checker beside v1. Rejected: two homes for the owner of a file (DM-1), and the old map would drift.
- Replace v1 in place with the 20 reviewed owners, named port exports and identity-keyed allowances. Chosen.

## Criteria

- Engineering Doctrine D-P6, D-P8 and D-P11; AGENTS.md Q-2, Q-3, Q-7 and DM-1.
- M3 minimum K1 and K2: one owner per production path, named public exports, 0 package-to-app edges, a symbol check seeded from existing imports, per-edge direction ratchet with types, and no new cycle edge.

## Choice

`docs/core/module-map.json` version 2 lists the perimeter, the 20 owners with path selectors and one port each (P01-P20, path and named exports), and the allowed owner directions from the M2 compare-plan. `scripts/check-module-deps.mjs` fails on an unowned or doubly owned path, an invalid port, or a package-to-app import. It keys private imports by importer, target and symbol, wrong-direction edges by importer and target, and value-import cycle edges by importer and target. `scripts/module-boundary-baseline.json` holds today's keys as allowances; they only shrink. The convergence ratchet reads the three totals instead of the four v1 counts.

## Premises

- M2 classified the production perimeter and assigned owners at `05137016b`; the same rules give the same owner for every path that still exists. Three Phase D port files in mixed directories receive their port owner (Policy, Workspace, Workspace). The orphan `apps/nanocore/src/storage/openai-agents-port.ts` goes to Execution.
- A port file can also hold private code, so only its named exports are public. A package entry in `package.json` `exports` stays public.

## Effects

- `docs/core/module-map.json`: version 2 replaces version 1 (`sourceRoot`, `ownedObjects`, `publicEntryPoints` and the M/N modules are removed; `perimeter`, `responsibility` and `ports` are added; `pathGlobs` and `allowedDependencies` keep their names).
- `docs/core/module-map.md`: describes the 20 owners, the ports, selector precedence, directions and check semantics.
- `scripts/check-module-deps.mjs`: identity ratchet replaces the aggregate counts `filesWithoutModule`, `filesInTwoModules`, `forbiddenEdges` and `nonPublicCrossModuleImports`.
- `scripts/module-boundary-baseline.json`: new allowance list.
- `scripts/check-convergence-ratchet.mjs` and `docs/core/convergence-baseline.json`: `module-deps` counts are `privateImports`, `wrongDirection` and `cycleEdges`.
- `AGENTS.md` Q-3: enforced by `scripts/check-module-deps.mjs`; the package boundary check is built.
- `scripts/check-structure.mjs` and `docs/toolchain.md`: the multi-module bridge rule reads the new `bridgeFiles` list (the 23 files that v1 mapped to two or more modules) instead of overlapping v1 globs. Its findings on today's files stay the same. A new file never enters the list, because `scripts/check-module-deps.mjs` rejects a path with two owners; this hard error replaces the v1 debt finding for a new multi-owner file.

## Reasoning

The aggregate v1 counts could not show which owner added a violation, and v1 covered one app. An identity key names the importer, so a fill that removes an edge cannot pay for a new one elsewhere. Directory globs cover single-owner directories, so new files there need no map change; mixed directories list exact paths, so a new file there needs an explicit owner decision. The TypeScript parser already used by `scripts/check-structure.mjs` reads type-only, re-export, dynamic and import-type references, which a lexer misses. Keeping the v1 overlap set as an explicit `bridgeFiles` list keeps the bridge rule unchanged while each file still gets one owner. The measured keys are close to the M2 numbers: 4,075 private file pairs (M2 3,953; ports now make only named exports public), 2,237 wrong-direction pairs (M2 2,252) and 227 cycle edges (M2 225).

The independent review of the first version found six checker gaps. Five are closed with regression tests: the package-to-app check now runs before the same-owner shortcut; an empty import or export list counts as a module load; `require` resolves extensionless `.js`, `.cjs`, `.mjs` and `.json` files and package exports use the conditions of the import form in Node key order, with the most specific matching pattern (longest prefix, then longest key) as in Node; the perimeter walk skips only `.git` and build output, so a dot-prefixed asset needs an owner; and every owner names at least one port, where a default export does not satisfy a named port export. The sixth finding, that a new file in a mixed directory gets no bridge finding, is the intended replacement described in Effects. Port IDs are labels, so a renamed ID is not a defect. One production file imports test support (`packages/worker-shim/src/adapters/deepseek-fault-probe.ts`); the perimeter excludes test support, so this edge is a finding for its owner, not a check of this record.
