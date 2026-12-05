---
status: Accepted
id: required_feature_registry_carry
date: "2026-12-06"
level: L1
decider: supervisor
ruling: "GOV-DOCS LAND CI-FIX-1 (SUPERVISOR 06:12Z)"
supersedes: none
---
# Required Feature Registry Carry

## Question

Which current document owns the required-feature table after the legacy reset removed the schema evolution specification that held it?

## Options

- Read the table from the archive. Rejected: a `legacy:` marker is not a readable repository path, and the package test failed with it.
- Delete or weaken the alignment test. Rejected: root `AGENTS.md` V-5 forbids it, and the table would lose its only check.
- Carry the complete "Required Feature Registry" section to `docs/core/contract-evolution.md` and read the table there. Chosen.

## Criteria

- Root `AGENTS.md` DM-1, DM-8, V-5, and T-7.
- The ruling named in the front matter.

## Choice

The "Required Feature Registry" section of the archived schema evolution specification, at its last accepted text on main `44eaa7e9d`, moves unchanged to `docs/core/contract-evolution.md`, directly before "Extension Namespaces". Contract Evolution owns stability and continuity, which includes required-feature gates. The section moves whole so that its rules, its table, and its feature notes keep one home.

## Premises

- none registered

## Effects

- `docs/core/contract-evolution.md`: new section "Required Feature Registry".
- `packages/config-schema/src/schema-evolution.test.ts`: the registry alignment test reads the table from `docs/core/contract-evolution.md`.

## Reasoning

No current owner held the table, so the reset lost it from the readable tree. The carried text keeps its wording, and the package test again compares `REQUIRED_FEATURE_REGISTRY` with an owned table.
