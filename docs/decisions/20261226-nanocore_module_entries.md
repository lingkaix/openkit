---
status: Accepted
id: nanocore_module_entries
date: "2026-12-26"
level: L1
decider: sprint-quality primary (QUALITY-LEAD)
ruling: "Unit 4, December 26, rollout by complete owner starting with agents, app-update, diagnostics, entry and evaluation"
discussion: "sprint-quality unit 4, owner-pair census on 9ba828fb17 and rollout decision"
supersedes: none
---
# Check public entry files one owner at a time

## Question

How can the structure check enforce the public entry rule inside NanoCore while owners still have callers that depend on private storage code?

## Options

- Declare every imported file public. This would expose storage implementations and preserve the dependency that the check should catch.
- List the permitted callers of each private file or keep a baseline of existing imports. Both would hide dependencies that future edits could keep using.
- Wait for all owners. This would leave modules whose callers already use their entries unprotected.
- Check all imports into each declared owner and report the other owners for review. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P8, D-P11 and D-P13, and repository rules Q-3, P-12 and P-30.

## Choice

The existing structure check resolves relative imports against its production sources. The module map names each checked directory, its running owner and the files that answer an external caller’s need. TypeScript owns the exported names. An owner with no public file can declare an empty list. Removing coverage requires a visible map edit.

The composition of an owner and the storage worker assemble implementation code. The backup registry assembles copy hooks. Those imports and calls within an owner do not establish demand for an entry.

## Premises

1. The running composition identifies the owners. On `9ba828fb17` the five selected owners have 58 external imports into 12 files, with no caller changes required.
2. At `d52433cb1`, Workspace export imported Vault storage directly. With the original composition, caller and target from that commit and Vault declared private, the check rejected the import at `workspace/export-service.ts` line 40. Vault remains under manual review.

## Effects

- `docs/core/module-map.json` adds `directories[].path`, `owner` and `entries[].path` and `reason` in version 4. The bridge list stays intact.
- `docs/core/module-map.md`, Rules Between Modules, identifies the checked owners and the callers that assemble internal code.
- `scripts/check-structure.mjs` and `tests/check-structure.test.mjs` enforce entry declarations, use and access independently of the cycle and shared-decision baseline.

## Reasoning

The directory move lets an owner add private files without maintaining a file inventory. The structure check already parses the sources and resolves imports for cycle detection. Entry checks also need type references, which do not create runtime cycles.
