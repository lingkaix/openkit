---
status: Accepted
id: workspace_deletion_pending
date: "2026-12-22"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "CLEAN-BASE-1222 4aca009b-9854-4d9c-b1b1-5a59f6611caf and 6fea68ab admission delegation 10ce7474-55e9-4ab3-9b3d-33744443d3f5"
discussion: "CLEAN-BASE-1222 archive continuation, 6901bd50-8a82-466e-9b5a-40f7209e6455 and 582d5f70-172d-48c9-bfc2-0314c363d23b"
supersedes: none
---
# Show when an archived Workspace still awaits deletion

## Question

How does a person distinguish an ordinary archive from an archive whose requested deletion has not completed?

## Options

- Return a refusal after archive. Rejected because the archive already took effect.
- Return only Archived. Rejected because it hides the unfinished deletion from the person who can finish it.
- Project the existing deletion intent on the archive answer and the Workspace read. Chosen because neither a new state nor a second writer is needed.

## Criteria

Engineering Doctrine D-P5, D-P6, D-P13 and D-P15.

## Choice

The two answers expose an optional pending flag. Continuation uses the original archive request and rechecks current authority. An authorized person can inspect the pending Workspace or finish deletion without reopening other operations.

## Premises

1. The Workspace registry retains `delete_after` between W5 and W8.
2. The Policy Kernel evaluates current human and credential facts separately from the storage worker's check of the original request.

## Effects

- `packages/app-api-schemas/src/workspace-operations.ts`: `workspace.archive.outputSchema.deletionPending`.
- `packages/app-api-schemas/src/workspace-sharing.ts`: `WorkspaceReadResponseSchema.deletionPending` for `workspace.read`.
- `apps/nanocore/src/operation-admission.ts`, `apps/nanocore/src/auth/operation-authorizer.ts` and `apps/nanocore/src/policy/workspace-access.ts`: current owner or administrator access to pending deletion and scoped command replay.

## Reasoning

The archive receipt and registry answer different questions. The receipt identifies the completed command. The registry reports the current state, including an outstanding deletion after a restart.
