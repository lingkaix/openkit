---
status: Accepted
id: earlier_release_root_refusal
date: "2026-12-28"
level: L1
decider: LINE-M
ruling: "SUP-STARTUP-ROOT-CONSENSUS-1228, SUP-EARLIER-ROOT-NO-CONVERTER-1228, LINE-M 29443acb"
discussion: "cleanroom-startup-root-1228-consensus.md"
supersedes: none
---

# Refuse an earlier-release Data Root or whole-Server backup before any database open

## Question

How does this release admit a Data Root or a whole-Server backup, now that stopped conversion of an earlier-release root is no longer offered?

## Options

Keeping the stopped converter would preserve an upgrade path and would also keep a second configuration authority beside SQLite. Scanning every database for S2 heads before refusing a mixed root would still open storage before the authority decision. Treating `layoutVersion` 1 or `backupFormatVersion` 1 as release identity would refuse or admit roots without evidence. Admitting a markerless earlier Core journal and upgrading it in place would convert an earlier release without a proved current spine.

## Criteria

Engineering Doctrine D-P4, D-P6, D-P13 and D-P15; A-STO-43.

## Choice

After the restore hold and the Data Root lock, refuse any root whose `config/server.jsonc` is present, unreadable, or not a regular file, before any database open. Apply the same marker decision to a verified whole-Server backup before destination replacement. For a markerless source, inspect the verified Core journal on a private copy before upgrade and refuse a prefix that stops before `0015_s2_runtime_config_spine`. Pending migrations after 0015 remain ordinary upgrades. Other retired files stay inert. The stopped converter leaves the repository.

## Premises

`config/server.jsonc` is the sole legacy file marker. Absence of that file proves neither a current nor an earlier release. The RC8 Core journal ends at `0008_drop_old_vault_forms`. Standing S2 configuration starts at `0015_s2_runtime_config_spine`. Restore hold and lock errors keep their existing codes and still run first.

## Effects

- `apps/nanocore/src/config/boot-config.ts` owns the earlier-release decision and the operator refusal.
- `apps/nanocore/src/index.ts` takes the restore hold, then the lock, then the marker check, before Data Root admission.
- `apps/nanocore/src/storage/db.ts` inspects the Core journal on the private admission copy and refuses a prefix that stops before 0015.
- `apps/nanocore/src/workspace/data-root-backup.ts` and `apps/nanocore/src/workspace/data-root-restore.ts` refuse an earlier-release backup before destination replacement and before upgrade.
- `apps/nanocore/src/config/a1-root-converter.ts` is removed.
- This record supersedes the stopped-conversion effects of `docs/decisions/20261228-s2_runtime_config_spine.md`. That landed record stays unchanged.

## Reasoning

A live process must not open an earlier-release database in order to decide that the root is earlier. The file marker is enough when it is present. When it is absent, the Core journal on a private copy is the existing verified evidence. A proved pre-S2 source cannot become eligible because staging later migrated it.
