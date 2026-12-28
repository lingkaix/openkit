---
status: Accepted
id: workspace_restore_secret_report
date: "2026-12-27"
level: L1
decider: CONNECT-LEAD
ruling: "Workspace restore presentation, 2026-12-27, decisions 2c5c7fcd and 9127f349, applying A-VLT-30"
discussion: "Workspace restore examples and saved secret outcomes, 2026-12-27"
supersedes: "none"
---

# Report saved secrets separately from permission to use them

## Question

How can an administrator distinguish content that stays from content that returns or needs to be supplied again?

## Options

- List every saved secret in the copy as returning. This implies that an earlier version replaces the current one even when the current withdrawal wins.
- Treat any unreadable record as loss of the current Vault. A damaged file says nothing about whether the Vault can be read.
- Present the Vault owner's decision separately from the end of grants. Chosen because it reports content and permission without exposing values or asking clients to decide which version wins.

## Criteria

Engineering Doctrine D-P6, D-P8 and D-P15. A-VLT-30, A-FLT-64 and A-STO-31.

## Choice

The comparison and result share a paragraph for saved secrets under Kept. When the copy supplies the encrypted content, the report describes it under Comes back instead. An unknown difference between two states is distinct from not knowing which state supplies the secrets. Only the latter prevents replacement on this ground.

## Premises

1. The saved content and the permission to use it have separate owners.
2. An accepted damaged original is sealed. It cannot supply a later comparison.

## Effects

- `packages/app-api-schemas/src/workspace-snapshot-operations.ts` adds `presentation.savedSecrets` to `WorkspaceRestorePreviewComparisonSchema` and `WorkspaceRestoreResultSchema` and `saved_secrets_unknown` to `WorkspaceRestoreBlockerSchema.code`.
- `apps/nanocore/src/workspace/restore-report.ts` renders the owner's facts once for the administrator command and Web.

## Reasoning

A count can describe the effect without exposing the identity of a secret. Neither a list of references nor the fact that a grant ended establishes whether content returned.
