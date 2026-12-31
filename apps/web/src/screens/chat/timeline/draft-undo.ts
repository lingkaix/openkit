import { defineAccountState } from '../../account/generation';
/** Discarding a draft for 10 s. Undo restores it until this window ends. */
export const DRAFT_DISCARD_UNDO_MS = 10_000;

export interface DiscardedDraftUndo<T> {
  readonly draft: T;
  readonly expiresAt: number;
}

export function discardedDraftUndo<T>(draft: T, now: number): DiscardedDraftUndo<T> {
  return { draft, expiresAt: now + DRAFT_DISCARD_UNDO_MS };
}

/** At `expiresAt` the undo expires and the draft stays discarded. */
export function restoreDiscardedDraft<T>(undo: DiscardedDraftUndo<T>, now: number): T | null {
  if (now >= undo.expiresAt) return null;
  return undo.draft;
}

const seeds = defineAccountState(() => new Set<string>());

export function composerDraftKey(workspaceId: string, surface: string): string {
  return `${workspaceId}\0${surface}`;
}

function composerSeedIdentity(key: string, requestId: string): string {
  return `${key}\0${requestId}`;
}

export function discardComposerSeed(key: string, requestId: string): void {
  seeds().add(composerSeedIdentity(key, requestId));
}

export function restoreComposerSeed(key: string, requestId: string): void {
  seeds().delete(composerSeedIdentity(key, requestId));
}

export function clearDiscardedComposerSeeds(): void {
  seeds().clear();
}

/** Composer mount seed. Discard clears the copy and leaves the command record intact. */
export function seededComposerDraft<T extends { input?: string; requestId?: string }>(
  draft: T | undefined,
  key: string
): T | undefined {
  if (!draft?.requestId || !seeds().has(composerSeedIdentity(key, draft.requestId))) return draft;
  return {
    ...draft,
    input: '',
    files: undefined,
    artifactRefs: undefined,
    requestId: undefined,
    workerStorageChoice: undefined,
    reasoningEffort: undefined,
  } as T;
}
