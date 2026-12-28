---
status: Accepted
id: a_workspace_can_refuse_channels
date: "2026-12-26"
level: L2
decider: engineer, through the format grant for v0.2.0; the format reviewer of sprint-quality for the stored key; the design by the sprint-connect owner
ruling: "ENG-FORMAT-GRANT-020-1224, with the format review of 2026-12-26 for the stored key; Channel design, tenth version, section 12.2 and section 10, answer 10; SUP-CHANNEL-REFUSE-ASYM-1225"
discussion: "sprint-connect, section 4.5, Channel management"
supersedes: none
---
# A Workspace can refuse Channels

## Question

How does a member stop Channels into a Workspace, and what happens when this change or a restore fails halfway?

## Options

- A rule in the Workspace Policy document. Rejected. That document accepts statements only about one Thread and one exact person.
- A new operation. Rejected. The settings of a Workspace already have one command with replay, a base check and Audit.
- One optional field in `workspace.update`, stored as one optional key in the settings file. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P5, D-P6 and D-P15; A-COM-40 and A-STO-124.

## Choice

A refusal starts in memory before the file is written and stays there after any failure, also when the outcome of the write is unknown. Permission ends the block only after the running configuration has the new value. A restore of a Workspace reads the present settings itself, after the freeze, and writes the refusal into the copy.

## Premises

1. A refusal that is reported as failed must not leave Channels open.
2. The database of a Workspace can be damaged while its settings file still holds a refusal. So the restore does not depend on the records that it replaces.
3. A refusal protects. A Server restriction on a person must not prevent it, but it still applies to every other change in the same command.

## Effects

- `packages/protocol/src/requests/workspace.ts`, `UpdateWorkspaceRequestSchema.channels`: `on` or `off`; an update without the field changes nothing about Channels.
- `packages/protocol/src/models/workspace.ts`, `WorkspaceRecordSchema.channels`: `off` while the Workspace refuses Channels, otherwise absent.
- `packages/config-schema/src/workspace.ts`, `WorkspaceConfigWorkspaceSchema.channels`: the stored key that `docs/core/retained-format-register.json` lists under Workspace metadata.
- `apps/nanocore/src/operation-admission.ts`, `permitWorkspace`: a command that only refuses Channels ignores Server restrictions on the caller. A command that allows them also needs `workspace.configure`.

## Reasoning

The restore of a Workspace reports an added refusal as the Audit event `workspace.channels.keep-refusal` and in the Workspace record that the App shows. The stored restore report keeps its form, so an interrupted restore of an earlier version can still be finished.
