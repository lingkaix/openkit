---
status: Accepted
id: module_map_names_the_running_modules
date: "2026-12-24"
level: L1
decider: Documentation truth sprint primary
ruling: "SUPERVISOR brief docs-truth-sprint-1224, which assigns the module map to the sprint"
discussion: "Comparison of the old map with the tree at 94e73341d: 375 of 873 path selectors named nothing, 203 production files had no owner, and most named ports were gone"
supersedes: none
---
# The module map names the modules that run

## Question

The module map described the structure before the refactor of 2026-12-22. What does it describe now, and how much of it is worth keeping by hand?

## Options

- Repair every path, port and permitted import of the old map. Rejected. No check reads them, the composition of the process already holds the list of modules, and a second copy goes stale again.
- Delete the map. Rejected. A reader needs one page that leads from a concern to its owner, and the structure check reads the list of files that serve several owners.
- Name the running modules, their responsibility and the place where their code starts, and leave the rest to the code. Chosen.

## Criteria

Engineering Doctrine D-P2, D-P6 and D-P8; the placement table of `docs/core/README.md`, which leaves mechanism to code and tests.

## Choice

`docs/core/module-map.md` lists the parts of the system and the owner modules that `apps/nanocore/src/composition/modules.ts` creates, with the rules that keep them apart. `docs/core/module-map.json` keeps only the list of files that serve several owners. The path selectors, the numbered ports, the permitted import directions and the operation table end.

## Premises

1. `scripts/check-structure.mjs` is the only program that reads `docs/core/module-map.json`, and it reads only `bridgeFiles`.
2. The composition stops the start of the process when two modules offer the same operation, so the owner of an operation is a fact of the code.

## Effects

- `docs/core/module-map.md` and `docs/core/module-map.json` as described. Four entries of `bridgeFiles` named files that no longer exist and leave the list; the other entries stay, so the check refuses the same new code as before.
- The numbered ports that earlier decision records cite are history.
- The check for an import past the entry of a module (`AGENTS.md` Q-3) takes its modules from the composition when it is built.
- `docs/roles/exemplars.md` names examples of the current structure.
- `AGENTS.md` section DM names `docs/core/truth-index.json` as the generated index; the Markdown form does not exist.
- `docs/core/README.md` and `docs/core/AGENTS.md` no longer give rules for specifications and change records, which the repository does not have.

## Reasoning

The old map tried to be exact about every file, and nothing noticed when it stopped being true. A short page that points to the composition stays true with little care, and a check can derive the exact part from the code when one is built.
