---
status: Accepted
id: one_workspace_has_no_offline_command
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "SUPERVISOR 2026-12-23 23:56Z, SUP-PARITY-FULL-1223: row 59 is retired with a record, the successor is restore-as-new-workspace-1223"
discussion: "capability list of the merge, row 59"
supersedes: none
---

# One Workspace is saved and restored through Core, not with an offline command

## Question

In release 0.2.0-rc.4, `openkit-restore workspace` captured, checked, inspected and restored one Workspace while Core was stopped, and could move an Archived Workspace to another deployment with its identity. The one storage shape has no such commands. Must they be built again before the merge?

## Options

- Build the commands again on the new storage. Rejected. A second writer of the Workspace records beside Core needs its own checks of who owns the data and what is current. That is the mechanism that this migration removed.
- Keep the old commands. Rejected. They read and write the former storage.
- Use the operations of a running Core for one Workspace and the offline command for the whole deployment, and build the restore into a new Workspace next. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6 and D-P15. AGENTS.md DA-1: the obligation is on stored data, not on a command.

## Choice

| What an operator wants | With this release |
|---|---|
| Save or check one Workspace | `workspace.backup-capture` and `workspace.backup-verify`; Core also saves each Workspace once a day |
| Get a damaged or older Workspace back | `workspace.backup-restore`. Damage stays in its own Workspace, so Core runs and can do it |
| Get a deployment back while Core is stopped | `openkit-restore --backup-root ... --data-root ...` |
| Take the content of a Workspace elsewhere | `workspace.export` |
| Put a backup beside the Workspace that exists now, or into another deployment | Not possible. The restore into a new Workspace comes next; a move that keeps the identity is designed after it |

## Premises

1. The move to another deployment is a real loss of this release. It was possible only with both deployments stopped and an Archived Workspace. No Story asks for it, and no deployment is known that needs it now.
2. A Workspace that cannot be read stops only itself, not Core.

## Effects

- `openkit-restore` accepts only the restore of a whole deployment.
- The rules on MOVE in `docs/core/storage.md` stay as they are. They bind the move when it is offered again.
- A backup or a prepared move that release 0.2.0-rc.4 made is not changed and not removed.

## Reasoning

The offline commands existed because a damaged Workspace could stop Core. That reason is gone. Two uses are missing: a second copy of a Workspace, and a move to another deployment. A restore under a new identity serves the first, and most of the second, without a second writer.
