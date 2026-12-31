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

export function composerDraftKey(workspaceId: string, surface: string): string {
  return `${workspaceId}\0${surface}`;
}
