import { isDeepStrictEqual } from 'node:util';
import {
  type KnowledgeConflictDetails,
  KnowledgeConflictDetailsSchema,
} from '@openkit/app-api-schemas';
import { type ActorRef, compareCodeUnits } from '@openkit/protocol';
import { OperationError } from '../operation-error.js';
import type { NotebookProposalState } from './knowledge-records.js';
import type { KnowledgeNotebook } from './notebook.js';
import type { ActiveNotebookSuppressions } from './notebook-suppressions.js';

/** Context handed to the Knowledge Manager when a run revises an open Proposal onto head. */
export interface RevisingProposalContext {
  readonly proposalId: string;
  readonly versionNumber: number;
  readonly baseRevision: string;
  readonly candidateRevision: string;
  readonly summary: string;
  readonly changedPaths: readonly string[];
  readonly changes: ReadonlyArray<{
    readonly path: string;
    readonly previousBase: string | null;
    readonly proposed: string | null;
  }>;
}

/**
 * Resolves the target `proposalId` and `versionNumber` for a Proposal draft or revision across all
 * three scopes, checking replay before terminal-state refusal so repeating an already-decided
 * Proposal's exact draft request remains idempotent (`A-PRT-102`).
 */
export function resolveProposalDraftTarget(input: {
  readonly requestedProposalId?: string | undefined;
  readonly derivedProposalId: string;
  readonly existing: NotebookProposalState | null;
  readonly knowledgeBaseId: string;
  readonly kind: 'edit' | 'forget';
  readonly actor: ActorRef;
  readonly requestId: string;
}): {
  readonly proposalId: string;
  readonly versionNumber: number;
  readonly isExistingReplay: boolean;
} {
  const {
    requestedProposalId,
    derivedProposalId,
    existing,
    knowledgeBaseId,
    kind,
    actor,
    requestId,
  } = input;
  if (!requestedProposalId) {
    return { proposalId: derivedProposalId, versionNumber: 1, isExistingReplay: false };
  }
  if (!existing) {
    throw new OperationError('not_found', 'Knowledge Proposal was not found.', 404);
  }
  const prior = existing.versions.find(
    (entry) => entry.requestId === requestId && isDeepStrictEqual(entry.actor, actor)
  );
  if (prior) {
    return {
      proposalId: requestedProposalId,
      versionNumber: prior.versionNumber,
      isExistingReplay: true,
    };
  }
  if (
    existing.knowledgeBaseId !== knowledgeBaseId ||
    existing.kind !== kind ||
    existing.status === 'accepted' ||
    existing.status === 'rejected' ||
    existing.status === 'reversed'
  ) {
    throw new OperationError(
      'conflict',
      'Cannot add a new version to this Knowledge Proposal.',
      409
    );
  }
  return {
    proposalId: requestedProposalId,
    versionNumber: existing.latestVersion.versionNumber + 1,
    isExistingReplay: false,
  };
}

/**
 * Returns the open (`pending` or `deferred`) Proposals in `proposals` whose touched pages moved
 * between `latestVersion.baseRevision` and `headRevision`, skipping suppressed Proposals.
 */
export async function filterStaleOpenProposalsAsync(
  notebook: KnowledgeNotebook,
  headRevision: string,
  proposals: readonly NotebookProposalState[],
  suppressions: ActiveNotebookSuppressions
): Promise<readonly { readonly proposalId: string; readonly versionNumber: number }[]> {
  const open = proposals.filter(
    (proposal) =>
      (proposal.status === 'pending' || proposal.status === 'deferred') &&
      proposal.latestVersion.baseRevision !== headRevision
  );
  if (open.length === 0) return [];
  const headEntries = (await notebook.inspectRevisionAsync(headRevision)).entries;
  const stale: { readonly proposalId: string; readonly versionNumber: number }[] = [];
  for (const proposal of open) {
    const version = proposal.latestVersion;
    const changedPaths = await notebook.changedPagePathsAsync(
      version.baseRevision,
      version.proposedRevision
    );
    if (changedPaths.some((path) => suppressions.suppressedPaths.has(path))) {
      continue;
    }
    const baseEntries = (await notebook.inspectRevisionAsync(version.baseRevision)).entries;
    if (changedPaths.some((path) => baseEntries[path] !== headEntries[path])) {
      stale.push({ proposalId: version.proposalId, versionNumber: version.versionNumber });
    }
  }
  return stale;
}

/**
 * Returns every path in `touchedPaths` whose bytes differ between `seenFiles` and `headFiles`
 * (absence counts as content). Used by `A-KNW-4`, `A-KNW-14`, and `A-KNW-26` across all three
 * notebooks so concurrent edits of disjoint pages proceed while concurrent edits of the same page
 * are refused without overwriting text.
 */
export function findConflictingPaths(
  seenFiles: Readonly<Record<string, string>>,
  headFiles: Readonly<Record<string, string>>,
  touchedPaths: readonly string[]
): string[] {
  const conflicting: string[] = [];
  for (const path of new Set(touchedPaths)) {
    if (seenFiles[path] !== headFiles[path]) {
      conflicting.push(path);
    }
  }
  return conflicting.sort(compareCodeUnits);
}

/** Builds the closed `409 conflict` refusal when a touched page moved since `baseRevision`. */
export function changedPageConflictError(paths: readonly string[]): OperationError {
  const pageIds = paths
    .filter((path) => !path.startsWith('@sources/') && path.endsWith('.md'))
    .map((path) => path.slice(0, -'.md'.length));
  const details: KnowledgeConflictDetails = KnowledgeConflictDetailsSchema.parse({
    reason: 'changed_page_conflict',
    ...(pageIds.length > 0 ? { pageIds } : {}),
  });
  return new OperationError(
    'conflict',
    'A page in this change was updated after the revision it started from.',
    409,
    { details }
  );
}

/** Builds the closed `409 conflict` refusal when an accepted Proposal fails validation on head. */
export function headCheckFailedError(message: string, pageIds?: readonly string[]): OperationError {
  const details: KnowledgeConflictDetails = KnowledgeConflictDetailsSchema.parse({
    reason: 'head_check_failed',
    ...(pageIds && pageIds.length > 0 ? { pageIds: [...pageIds] } : {}),
  });
  return new OperationError('conflict', message, 409, { details });
}

/** Refuses with `409 conflict` (`changed_page_conflict`) if any touched path moved on head. */
export function assertTouchedPathsUnchanged(
  seenFiles: Readonly<Record<string, string>>,
  headFiles: Readonly<Record<string, string>>,
  touchedPaths: readonly string[]
): void {
  const conflicting = findConflictingPaths(seenFiles, headFiles, touchedPaths);
  if (conflicting.length > 0) {
    throw changedPageConflictError(conflicting);
  }
}

/**
 * Verifies that `seenRevision` lies in the published history of `notebook` (no stacks or
 * unpublished bases) and loads both `seenFiles` and `headFiles` (reading once when equal).
 */
export async function resolveEditBaseAsync(
  notebook: KnowledgeNotebook,
  seenRevision: string,
  headRevision: string
): Promise<{
  readonly seenFiles: Readonly<Record<string, string>>;
  readonly headFiles: Readonly<Record<string, string>>;
  readonly headRevision: string;
  readonly rebased: boolean;
}> {
  await notebook.assertPublishedAncestryAsync(seenRevision);
  if (seenRevision === headRevision) {
    const headFiles = await notebook.readContentAsync(headRevision);
    return { seenFiles: headFiles, headFiles, headRevision, rebased: false };
  }
  const [seenFiles, headFiles] = await Promise.all([
    notebook.readContentAsync(seenRevision),
    notebook.readContentAsync(headRevision),
  ]);
  return { seenFiles, headFiles, headRevision, rebased: true };
}
