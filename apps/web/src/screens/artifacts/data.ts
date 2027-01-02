import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { ArtifactMediaTypeSchema, MAX_ARTIFACT_FILE_BYTES } from '@openkit/protocol';
import type { QueryClient } from '@tanstack/react-query';
import { useQuery } from '@tanstack/react-query';
import { defineForm } from '../../app/change-form';
import { useCoreClient } from '../../app/core-client';
import type { ChangeSnapshot } from '../../app/sent-change';
import { changeKey } from '../../app/sent-change';
import { useCurrentWorkspaceId, useThreads, useWorkspaces } from '../chat/data';
import { goalKeys, useArtifact } from '../goal/data';
import { sha256ArtifactFile } from './file-digest';

/** Product-safe Artifact list fields; list payloads never carry preview bytes. */
export type ArtifactListItem = Pick<
  Awaited<ReturnType<CoreClient['operations']['artifact.list']>>['items'][number],
  'id' | 'kind' | 'status' | 'summary' | 'title' | 'version' | 'updatedAt'
>;

/** Media types admitted by the exact original streaming import. */
export type ArtifactImportMediaType = Parameters<
  CoreClient['artifactFiles']['import']
>[0]['mediaType'];

export async function prepareArtifactFile(body: Blob) {
  if (body.size > MAX_ARTIFACT_FILE_BYTES)
    throw new ApiCallError(413, 'The file admission byte limit was exceeded.', {
      code: 'file_too_large',
    });
  return { body, byteLength: body.size, contentDigest: await sha256ArtifactFile(body) };
}

/** Frozen introduce command bound to one Workspace, Artifact version, and request identity. */
export interface ArtifactIntroduceInput {
  workspaceId: string;
  threadId: string;
  artifactId: string;
  expectedArtifactVersion: number;
  requestId: string;
}

/** Authoritative introduce settlement: command receipt, Turn read, and frozen request. */
export interface ArtifactIntroduceSettlement {
  result: Awaited<ReturnType<CoreClient['operations']['artifact.introduce']>>;
  turn: Awaited<ReturnType<CoreClient['operations']['turn.read']>>;
  input: ArtifactIntroduceInput;
}

export function artifactVersionCommitErrorMessage(error: ChangeSnapshot): string {
  switch (error.code) {
    case 'workspace_access_denied':
      return 'Access denied. Refresh the current version before trying again.';
    case 'stale':
    case 'conflict':
      return 'The artifact changed. Refresh and select its current version before saving again.';
    case 'thread_busy':
      return 'That conversation is busy. Retry the same version request when it is idle.';
    case 'idempotency_key_conflict':
      return 'Request conflict. Refresh the current version before making a new request.';
    case 'recovery_required':
      return 'Recovery required. Inspect the current version before trying again.';
    case 'file_too_large':
      return 'That file exceeds the upload limit.';
    case 'invalid_request':
    case 'source_digest_mismatch':
      return 'The version was not saved. Check the draft and current version before trying again.';
    default:
      return error.reason ?? "Couldn't save that version.";
  }
}

/** Stable TanStack Query keys for the selected-Workspace Artifact list. */
export const artifactKeys = {
  list: (workspaceId: string) => ['artifacts', workspaceId] as const,
  versions: (workspaceId: string, artifactId: string) =>
    ['artifact-versions', workspaceId, artifactId] as const,
  version: (workspaceId: string, artifactId: string, artifactVersion: number) =>
    ['artifact-version', workspaceId, artifactId, artifactVersion] as const,
};

/** Re-export selected-Workspace discovery, Thread list, and the existing exact Artifact read. */
export { useArtifact, useCurrentWorkspaceId, useThreads, useWorkspaces };

/**
 * Returns the typed API code when the failure is an `ApiCallError`.
 *
 * @param error Unknown query or mutation failure.
 * @returns Machine-readable code, or null.
 */
function apiCode(error: unknown): string | null {
  return error instanceof ApiCallError ? error.code : null;
}

/**
 * Returns whether a form string is one admitted import media type.
 *
 * @param value Raw media-type field.
 * @returns True when the value may be submitted.
 */
export function isArtifactImportMediaType(value: string): value is ArtifactImportMediaType {
  return ArtifactMediaTypeSchema.safeParse(value).success;
}

/**
 * Returns whether a failure is the typed Workspace access-denied contract.
 *
 * @param error Unknown query or mutation failure.
 * @returns True only for `workspace_access_denied`.
 */
export function isWorkspaceAccessDenied(error: unknown): boolean {
  return apiCode(error) === 'workspace_access_denied';
}

/**
 * Maps an Artifact list failure to public copy with no private server text.
 *
 * @param error Unknown list failure.
 * @returns Access-denied or generic load copy.
 */
export function artifactListErrorMessage(error: unknown): string {
  return isWorkspaceAccessDenied(error) ? 'Access denied.' : "Couldn't load artifacts.";
}

/**
 * Maps an import failure to public copy with no private server text.
 *
 * @param error Unknown import failure.
 * @returns Typed public copy for denied, invalid, digest, recovery, and conflict failures.
 */
export function artifactImportErrorMessage(error: ChangeSnapshot): string {
  switch (error.code) {
    case 'workspace_access_denied':
      return 'Access denied.';
    case 'invalid_request':
      return 'That request is invalid.';
    case 'source_digest_mismatch':
      return 'The content digest does not match.';
    case 'recovery_required':
      return 'Recovery required.';
    case 'idempotency_key_conflict':
      return 'Request conflict.';
    default:
      return "Couldn't import that artifact.";
  }
}

/**
 * Maps an introduce failure to public copy with no private server text.
 *
 * @param error Unknown introduce failure.
 * @returns Typed public copy for denied, busy, stale, invalid, recovery, and conflict failures.
 */
export function artifactIntroduceErrorMessage(error: ChangeSnapshot): string {
  switch (error.code) {
    case 'workspace_access_denied':
      return 'Access denied.';
    case 'thread_busy':
      return "Couldn't add the file because that conversation is busy.";
    case 'stale':
      return 'That artifact is no longer current.';
    case 'conflict':
      return 'The artifact changed. Use the expected version.';
    case 'invalid_request':
      return 'That request is invalid.';
    case 'recovery_required':
      return 'Recovery required.';
    case 'idempotency_key_conflict':
      return 'Request conflict.';
    default:
      return "Couldn't add that file to the conversation.";
  }
}

/**
 * Returns whether the completed Turn is the exact introduce receipt tuple.
 *
 * @param settlement Authoritative Turn read after the introduce command.
 * @param requestId Frozen request identity sent with the command.
 * @returns True only for one completed artifact-reference Item matching workspace, thread, artifact, version, request, and receipt.
 */
export function isAuthoritativeIntroduceItem(
  settlement: ArtifactIntroduceSettlement,
  requestId: string
): boolean {
  const { result, turn, input } = settlement;
  if (!turn || !input) return false;
  if (turn.status !== 'completed') return false;
  if (turn.id !== result.turnId) return false;
  if (turn.owner.kind !== 'workspace' || turn.owner.workspaceId !== input.workspaceId) return false;
  if (turn.threadId !== input.threadId) return false;
  if (input.requestId !== requestId) return false;
  if (result.artifactId !== input.artifactId) return false;
  if (result.artifactVersion !== input.expectedArtifactVersion) return false;
  const items = turn.items;
  if (items.length !== 1) return false;
  const item = items[0];
  return (
    item.type === 'artifact-reference' &&
    item.status === 'completed' &&
    item.id === result.itemId &&
    item.turnId === result.turnId &&
    item.owner.kind === 'workspace' &&
    item.owner.workspaceId === input.workspaceId &&
    item.threadId === input.threadId &&
    item.artifactId === result.artifactId &&
    item.artifactVersion === result.artifactVersion &&
    item.lastMutationRequestId === requestId
  );
}

/**
 * Lists selected-Workspace Artifacts through `client.operations['artifact.list']`.
 *
 * @param workspaceId Validated selected Workspace, or null before discovery settles.
 * @returns TanStack query of product-safe list rows.
 */
export function useArtifacts(workspaceId: string | null) {
  const client = useCoreClient();
  return useQuery({
    queryKey: artifactKeys.list(workspaceId ?? ''),
    queryFn: async (): Promise<ArtifactListItem[]> => {
      const { items } = await client.operations['artifact.list']({
        workspaceId: workspaceId as string,
      });
      return items.map((item) => ({
        id: item.id,
        kind: item.kind,
        status: item.status,
        summary: item.summary,
        title: item.title,
        version: item.version,
        updatedAt: item.updatedAt,
      }));
    },
    enabled: Boolean(workspaceId),
    retry: false,
  });
}

/** Reads retained immutable lineage for one selected Artifact without fetching its bytes. */
export function useArtifactVersions(
  workspaceId: string,
  artifactId: string,
  currentVersion: number
) {
  const client = useCoreClient();
  return useQuery({
    queryKey: [...artifactKeys.versions(workspaceId, artifactId), currentVersion],
    queryFn: async () => {
      const result = await client.operations['artifact.version-list']({ workspaceId, artifactId });
      if (
        result.items.some(
          (version) => version.workspaceId !== workspaceId || version.artifactId !== artifactId
        )
      ) {
        throw new ApiCallError(409, 'Artifact version lineage does not match its selected owner.', {
          code: 'recovery_required',
        });
      }
      return result.items;
    },
    retry: false,
  });
}

/** Reads one exact retained version; a current-head or foreign response cannot replace it. */
export function useArtifactVersion(
  workspaceId: string,
  artifactId: string,
  artifactVersion: number,
  enabled: boolean
) {
  const client = useCoreClient();
  return useQuery({
    queryKey: artifactKeys.version(workspaceId, artifactId, artifactVersion),
    queryFn: async () => {
      const result = await client.operations['artifact.version-read']({
        workspaceId,
        artifactId,
        artifactVersion,
      });
      if (
        result.artifact.workspaceId !== workspaceId ||
        result.artifact.id !== artifactId ||
        result.artifact.version !== artifactVersion ||
        result.version.workspaceId !== workspaceId ||
        result.version.artifactId !== artifactId ||
        result.version.artifactVersion !== artifactVersion ||
        result.artifact.contentDigest !== result.version.contentDigest
      ) {
        throw new ApiCallError(409, 'Artifact version content does not match its selected owner.', {
          code: 'recovery_required',
        });
      }
      return result;
    },
    enabled,
    retry: false,
  });
}

/** Exact original selected for explicit ZIP folder processing. */
export interface ArtifactFolderInput {
  readonly workspaceId: string;
  readonly artifactId: string;
  readonly artifactVersion: number;
  readonly originalDigest: string;
}

/** Reads one bounded inventory page; stale or failed reads never supply cached protected names. */
export function useArtifactFolder(input: ArtifactFolderInput, offset: number) {
  const client = useCoreClient();
  return useQuery({
    queryKey: [
      'artifact-folder',
      input.workspaceId,
      input.artifactId,
      input.artifactVersion,
      input.originalDigest,
      offset,
    ],
    queryFn: async () => {
      const result = await client.operations['artifact.folder-read']({
        workspaceId: input.workspaceId,
        artifactId: input.artifactId,
        artifactVersion: input.artifactVersion,
        offset,
      });
      assertFolderSource(input, result);
      return result;
    },
    retry: false,
  });
}

/** Prevents a current or unrelated source response from replacing the selected exact original. */
export function assertFolderSource(
  input: ArtifactFolderInput,
  result: { artifactId: string; artifactVersion: number; originalDigest: string }
): void {
  if (
    result.artifactId !== input.artifactId ||
    result.artifactVersion !== input.artifactVersion ||
    result.originalDigest !== input.originalDigest
  )
    throw new ApiCallError(409, 'The folder snapshot source is inconsistent.', {
      code: 'recovery_required',
    });
}

export const artifactHome = (t: { workspaceId: string }) => changeKey('artifacts', t.workspaceId);
const importPath = (t: { workspaceId: string }) => ['import', t.workspaceId];
export const importArtifact = defineForm<
  { workspaceId: string },
  { title: string; mediaType: string; content: string; file: File | null },
  null
>()({
  result: (t) => artifactKeys.list(t.workspaceId),
  risk: 'duplicate' as const,
  id: 'import',
  home: artifactHome,
  identity: importPath,
  things: (t) => [importPath(t)],
  operation: 'artifact.import',

  words: 'the Artifact was imported',
  labels: { title: 'Title', mediaType: 'Media type', content: 'Content', file: 'File' },
  async input(t, { title, mediaType, content, file }) {
    if (!isArtifactImportMediaType(mediaType)) throw new Error('Choose a media type.');
    return { ...t, title, mediaType, ...(await prepareArtifactFile(file ?? new Blob([content]))) };
  },
});
type Introduction = { workspaceId: string; artifactId: string; version: number };
const introductionPath = (t: Introduction) => ['introduce', t.workspaceId, t.artifactId];
export const introduceArtifact = defineForm<Introduction, { threadId: string }, null>()({
  result: ({ workspaceId, artifactId, version }, { threadId }, result, requestId) => {
    if (!result || !requestId) return 'none';
    const input = {
      workspaceId,
      artifactId,
      expectedArtifactVersion: version,
      threadId,
      requestId,
    };
    return {
      queryKey: ['artifact-introduction', workspaceId, threadId, result.turnId, requestId],
      queryFn: async (signal, client) => {
        const turn = await client.operations['turn.read'](
          { workspaceId, threadId, turnId: result.turnId },
          { signal }
        );
        if (!isAuthoritativeIntroduceItem({ result, turn, input }, requestId))
          throw new Error('Missing introduction receipt');
        return turn;
      },
    };
  },
  id: 'introduce',
  operation: 'artifact.introduce',
  home: artifactHome,
  identity: introductionPath,
  things: (t) => [introductionPath(t)],
  words: 'the Artifact was added to the conversation',
  labels: { threadId: 'Conversation' },
  input: ({ workspaceId, artifactId, version }, { threadId }) => ({
    workspaceId,
    artifactId,
    expectedArtifactVersion: version,
    threadId,
  }),
  reference: (t, v) => changeKey(v.threadId, String(t.version)),
});
const folderPath = (t: ArtifactFolderInput) => [
  'folder',
  t.workspaceId,
  t.artifactId,
  String(t.artifactVersion),
];
export const extractFolder = defineForm<ArtifactFolderInput, {}, null>()({
  result: (t) => [
    'artifact-folder',
    t.workspaceId,
    t.artifactId,
    t.artifactVersion,
    t.originalDigest,
    0,
  ],
  id: 'extract',
  operation: 'artifact.folder-extract',
  home: artifactHome,
  identity: folderPath,
  things: (t) => [folderPath(t)],
  words: 'the ZIP was extracted',
  labels: {},
  input: ({ workspaceId, artifactId, artifactVersion }) => ({
    workspaceId,
    artifactId,
    artifactVersion,
    offset: 0,
  }),
  validate: (result, _id, t) => assertFolderSource(t, result),
});

type VersionTarget = { workspaceId: string; artifactId: string };
type VersionFields = {
  title: string;
  summary: string;
  body: string;
  format: 'markdown' | 'json' | 'text';
  file: File | null;
  threadId: string;
};
const versionPath = (t: VersionTarget) => ['version', t.workspaceId, t.artifactId];
const versionInput = (t: VersionTarget, v: VersionFields, expectedArtifactVersion: number) => ({
  ...t,
  threadId: v.threadId,
  title: v.title,
  summary: v.summary || null,
  expectedArtifactVersion,
});
const versionForm = {
  result: (t: VersionTarget) => artifactKeys.list(t.workspaceId),
  related: (cache: QueryClient, { workspaceId, artifactId }: VersionTarget) =>
    Promise.all([
      cache.invalidateQueries({ queryKey: artifactKeys.versions(workspaceId, artifactId) }),
      cache.invalidateQueries({ queryKey: goalKeys.artifact(workspaceId, artifactId) }),
    ]),
  id: 'version',
  overwrites: true,
  home: artifactHome,
  identity: versionPath,
  things: (t: VersionTarget) => [versionPath(t)],
  words: 'the new version was saved',
  labels: {
    title: 'Version title',
    summary: 'Version summary',
    body: 'Content',
    format: 'Version format',
    file: 'File',
    threadId: 'Conversation',
  },
  validate(
    result: Awaited<ReturnType<CoreClient['operations']['artifact.version-commit']>>,
    requestId: string,
    t: VersionTarget,
    v: VersionFields,
    base: { revision: number }
  ) {
    const input = versionInput(t, v, base.revision);
    if (
      result.artifact.workspaceId !== input.workspaceId ||
      result.artifact.id !== input.artifactId ||
      result.artifact.version !== input.expectedArtifactVersion + 1 ||
      result.version.workspaceId !== input.workspaceId ||
      result.version.artifactId !== input.artifactId ||
      result.version.artifactVersion !== input.expectedArtifactVersion + 1 ||
      result.version.parentVersion !== input.expectedArtifactVersion ||
      result.version.requestId !== requestId ||
      result.version.threadId !== input.threadId ||
      result.version.contentDigest !== result.artifact.contentDigest
    )
      throw new ApiCallError(409, 'Artifact version publication settlement is contradictory.', {
        code: 'recovery_required',
      });
  },
};
const version = defineForm<VersionTarget, VersionFields, number>();
export const publishText = version({
  ...versionForm,
  operation: 'artifact.version-commit',
  input: (t, v, b) => ({
    ...versionInput(t, v, b.revision),
    content: { format: v.format, body: v.body },
  }),
});
export const publishFile = version({
  ...versionForm,
  operation: 'artifact.version-file-commit',
  input: async (t, v, b) => {
    if (!v.file) throw new Error('Select a file.');
    return {
      ...versionInput(t, v, b.revision),
      mediaType: isArtifactImportMediaType(v.file.type) ? v.file.type : 'application/octet-stream',
      ...(await prepareArtifactFile(v.file)),
    };
  },
});
