---
status: Accepted
id: unverifiable_workspace_candidate_stays_kept
date: "2026-12-25"
level: L2
decider: SUPERVISOR (SUP-KNW29-STO58-1225)
ruling: "SUP-KNW29-STO58-1225: A-STO-58 keeps an unverifiable unpublished candidate, closes only that Workspace, and shows the reason to the administrator"
discussion: "Review of f-test-witness-gaps-1221 (28e5fe96) found that startup recovery treated every verification error as incomplete and discarded candidate files"
supersedes: none
---
# Unverifiable unpublished Workspace candidate stays kept

## Question

When startup recovery verifies an unpublished Workspace candidate and cannot check its database or configuration (for example due to missing permissions, a read error, a busy file, a newer format version, or an unclassified error), should recovery discard the candidate as incomplete or keep its files and hold only that Workspace closed?

## Options

- Keep treating every verification failure as incomplete and discard the candidate. Rejected. A transient read failure, missing file permission, locked file, or newer release format can delete a complete candidate before live admission without notifying the administrator.
- Fail startup for the whole server when one unpublished candidate cannot be checked. Rejected. An error on one Workspace candidate must not block healthy sibling Workspaces.
- Separate "checked and not complete" from "could not be checked": discard only on proven absence, emptiness, damage, or missing required records, and otherwise keep the files and reservation, close only that Workspace through `refuseScope` (`check: 'recovery'`), and expose the reason on the existing readiness surface so a later readable start publishes it. Chosen.

## Criteria

Engineering Doctrine D-P13 and D-P15; Safety baseline S-1 and S-2 (fail closed on data-loss doubt).

## Choice

`A-STO-58` in `docs/core/storage.md` states all three sentences: an interrupted candidate is verified on startup, a complete candidate is published, a proven incomplete candidate is discarded, and a candidate that Core cannot check keeps its files with only that Workspace closed and the reason visible to the administrator. `inspectExistingWorkspaceGeneration` (`apps/nanocore/src/storage/migrate.ts`), the `verifyOnly` branch of `generationStage` (`apps/nanocore/src/storage-operations/workspace.ts`), and `recoverRestoringWorkspaces` (`apps/nanocore/src/workspace-provisioning.ts`) implement this three-way classification without changing the boolean return of `verifyExistingWorkspaceGeneration` for its other callers.

## Premises

1. `refuseScope` with `check: 'recovery'` and `withScopeAdmissionReadiness` already close only the affected Workspace and expose the quarantine reason to the administrator without introducing a second mechanism.
2. Keeping the `Restoring` reservation intact lets a subsequent startup re-check and publish the candidate once the unreadable condition clears.

## Effects

- `docs/core/storage.md`: `A-STO-58` carries all three sentences and names its three test cases in `apps/nanocore/src/storage/workspace-lifecycle-storage.test.ts`.
- `apps/nanocore/src/storage/migrate.ts`: exports `inspectExistingWorkspaceGeneration` and `IncompleteWorkspaceGenerationError` while keeping `verifyExistingWorkspaceGeneration` unchanged for existing callers.
- `apps/nanocore/src/storage-operations/workspace.ts`: `generationStage` (`verifyOnly: true`) returns a three-way outcome (`verified`, `incomplete`, `unverifiable`) across both configuration and database checks.
- `apps/nanocore/src/workspace-provisioning.ts`: `recoverRestoringWorkspaces` aborts and discards only on `incomplete`, refuses only that Workspace on `unverifiable`, and clears the recovery scope refusal when a later start publishes the candidate.

## Reasoning

Treating an unreadable, locked, or newer-version candidate as absent violates fail-closed safety against data loss. Classifying only proven missing, empty, corrupt, or record-incomplete candidates as discardable preserves every other candidate byte for byte while keeping sibling Workspaces available.
