import { isUtf8 } from 'node:buffer';
import { parseReferenceScope, parseReferenceUri } from '@openkit/protocol';
import type { LightAppMeaningResolution } from '@openkit/protocol/retained';
import { readWorkspaceSkillContentOffMain } from '../catalog/supply-storage.js';
import { mayRead } from '../knowledge/notebook-audience.js';
import {
  loadNotebookForHead,
  readHeadOffMain,
  viewOf,
} from '../knowledge/workspace-knowledge-service.js';
import { fileWorkerReadPinnedNotebookPage } from '../storage/file-worker-client.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import type { StorageCaller } from '../storage/storage-caller.js';

export interface LightAppMeaningInput {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly caller: StorageCaller;
  readonly reference: string;
  readonly signal?: AbortSignal | undefined;
}

/**
 * Reads one pinned Workspace page or Skill for `kernel.apps.get`.
 * A missing or unreadable pin stays unavailable and does not block the App (A-GEN-4).
 * Server pages, raw sources, and other owners stay unavailable.
 */
export async function resolveLightAppMeaning(
  input: LightAppMeaningInput
): Promise<LightAppMeaningResolution> {
  const unavailable = { reference: input.reference, status: 'unavailable' as const };
  try {
    const parsed = parseReferenceUri(input.reference);
    const scope = parsed && parseReferenceScope(parsed.reference.scopeId);
    if (!parsed?.contentDigest || !scope) return unavailable;
    if (scope.family === 'skill') return await readSkillMeaning(input, parsed, scope, unavailable);
    if (scope.family !== 'page' || scope.kind !== 'workspace') return unavailable;
    if (scope.workspaceId !== input.workspaceId) return unavailable;
    const content = await readPinnedPage(
      input,
      scope.knowledgeBaseId,
      parsed.reference.objectId,
      parsed.contentDigest
    );
    return content === null
      ? unavailable
      : { reference: input.reference, status: 'available', content };
  } catch {
    return unavailable;
  }
}

async function readSkillMeaning(
  input: LightAppMeaningInput,
  parsed: NonNullable<ReturnType<typeof parseReferenceUri>>,
  scope: NonNullable<ReturnType<typeof parseReferenceScope>>,
  unavailable: { readonly reference: string; readonly status: 'unavailable' }
): Promise<LightAppMeaningResolution> {
  if (scope.family !== 'skill' || scope.kind !== 'workspace') return unavailable;
  if (scope.workspaceId !== input.workspaceId || !parsed.contentDigest) return unavailable;
  const result = await readWorkspaceSkillContentOffMain(input.dataRoot, {
    caller: input.caller,
    workspaceId: input.workspaceId,
    entryId: parsed.reference.objectId,
    digest: parsed.contentDigest,
    path: 'SKILL.md',
    signal: input.signal,
  });
  const bytes = Buffer.from(result.contentBase64, 'base64');
  if (!isUtf8(bytes)) return unavailable;
  return { reference: input.reference, status: 'available', content: bytes.toString('utf8') };
}

/** Reads one page through its own history. A closed origin stays unavailable. */
async function readPinnedPage(
  input: LightAppMeaningInput,
  knowledgeBaseId: string,
  objectId: string,
  contentDigest: string
): Promise<string | null> {
  const head = await readHeadOffMain(input.dataRoot, input.workspaceId, input.caller, {
    signal: input.signal,
  });
  if (!head.head || head.head.knowledgeBaseId !== knowledgeBaseId) return null;
  const loaded = await loadNotebookForHead(
    input.workspaceId,
    resolveDataRootPath(input.dataRoot, 'workspaces', input.workspaceId),
    head.head,
    input.signal
  );
  const view = viewOf(input.dataRoot, loaded, { caller: input.caller, signal: input.signal });
  const pinned = await fileWorkerReadPinnedNotebookPage(
    {
      repoPath: view.repoPath,
      revision: loaded.head.notebookCommit,
      identity: view.identity,
      objectId,
      contentDigest,
    },
    input.signal
  );
  if (pinned.content === null || pinned.origins === null) return null;
  const [readable] = await mayRead(view.scope, [pinned.origins]);
  return readable ? pinned.content : null;
}
