import {
  type KnowledgeConflictDetails,
  KnowledgeConflictDetailsSchema,
} from '@openkit/app-api-schemas';
import { compareCodeUnits } from '@openkit/protocol';
import { OperationError } from '../operation-error.js';
import type { KnowledgeNotebook } from './notebook.js';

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
