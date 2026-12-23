---
status: Accepted
id: damaged_workspace_restore
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "CLEAN-BASE-1222 primary 6fea68ab, 2026-12-23, damaged Workspace in the backup and restore lane"
discussion: "CLEAN-BASE-1222 brief, backup and restore lane"
supersedes: none
---

# A good backup replaces a damaged Workspace once a person accepts the damage

## Question

A restore first keeps the Workspace that it replaces. Core calls a copy good only when it can read every record in it, so a damaged Workspace has no good copy, and no restore could replace it. How does a restore work when it is needed most?

## Options

- Refuse the restore until somebody repairs the damaged Workspace. Rejected. The backup exists for this case.
- Keep the damaged state as an ordinary backup and mark its records as unreadable. Rejected. Somebody would restore it later.
- Replace the damaged state without a copy. Rejected. Nobody could examine or save what was still good in it.
- Keep the whole tree as it was found, in one archive that nothing opens, after a person accepted exactly that damage. Chosen.

## Criteria

Engineering Doctrine D-P13 and D-P15. Core anchors A-FLT-57, A-FLT-58 and A-STO-120.

## Choice

Core takes this path only when a check proves the damage. A check that did not finish, for example after a read error or a lock, proves nothing, and the restore is refused as before. The refusal `workspace_damaged` names the failed checks and the digest of the damage. The person repeats the restore with that digest. When anything else changed or failed in between, the digest is another one, and Core asks again.

The manifest of a Workspace backup gets the optional member `asFound` with the digest of the damage, the failed checks and the archive. A bundle with this member has no inventory, is refused by verify, download and restore, and ends with its Workspace.

When the records of the people cannot be read, only the owner that the registry names keeps access.

## Premises

1. The registry in the Core database names the owner of a Workspace and its selected generation, also when the Workspace itself cannot be read.
2. A backup that every owner can read replaces the whole Workspace, so nothing of the damaged state goes on.

## Effects

- `docs/core/lifecycle-contract.json`, edges W7 and W2: the predecessor is readable, or it is proved damaged, accepted and kept.
- `ServerWorkspaceBackupManifestSchema` in `apps/nanocore/src/storage/workspace-backup-bundle.ts`: the additive optional member `asFound`. The engineer confirms it with the other retained formats before the release.
- `workspace.backup-restore`: the optional input `acceptDamagedState` and the refusal `workspace_damaged`.
- `apps/nanocore/src/contract/copies-and-deletions-need-readable-records.test.ts`: owns the cases.

## Reasoning

The person decides with the facts, because only a person can weigh a loss against the use of a Workspace. The copy is an archive in one file, because Core opens every database and reads every record file below its Data Root when it starts, and a loose damaged tree would stop it.
