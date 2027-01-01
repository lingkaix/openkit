import type { CoreClient, GetArtifactResponse } from '@openkit/core-client';
import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type Baseline, defineForm, type ReadSource } from '../../app/change-form';
import { createContentDigest, sha256DigestOfUtf8 } from '../../app/content-digest';
import { useCoreClient } from '../../app/core-client';
import { useSentChanges } from '../../app/sent-change';
import { workspaceReadSignal } from '../account/leave-scope';
import { useCurrentWorkspaceId } from '../chat/data';

/** The server-owned Workspace Material projection used by the screen. */
export type WorkspaceMaterial = Awaited<
  ReturnType<CoreClient['operations']['material.list']>
>['materials'][number];

/** The immutable server-owned summary used by revision history. */
export type WorkspaceMaterialRevision = Awaited<
  ReturnType<CoreClient['operations']['material.revision-list']>
>['revisions'][number];

/** The two material formats admitted by the current App API. */
export type MaterialKind = WorkspaceMaterial['kind'];

/** The sensitivity choices admitted by the current App API. */
export type MaterialSensitivity = WorkspaceMaterial['sensitivity'];

/** Stable TanStack Query keys for the Workspace Material read models. */
export const materialKeys = {
  list: (workspaceId: string) => ['materials', workspaceId] as const,
  material: (workspaceId: string, materialId: string) =>
    ['material', workspaceId, materialId] as const,
  revisions: (workspaceId: string, materialId: string) =>
    ['material-revisions', workspaceId, materialId] as const,
  revision: (workspaceId: string, materialId: string, revisionId: string) =>
    ['material-revision', workspaceId, materialId, revisionId] as const,
  thread: (workspaceId: string, threadId: string) =>
    ['thread-material', workspaceId, threadId] as const,
};

/** Lists the current Workspace Materials through the public Core Client. */
export function useWorkspaceMaterials(workspaceId: string | null) {
  const client = useCoreClient();
  return useQuery({
    queryKey: materialKeys.list(workspaceId ?? ''),
    queryFn: async () =>
      (await client.operations['material.list']({ workspaceId: workspaceId as string })).materials,
    enabled: Boolean(workspaceId),
  });
}

/** Reads one server-owned Workspace Material identity. */
export function useWorkspaceMaterial(workspaceId: string | null, materialId: string | null) {
  const client = useCoreClient();
  return useQuery({
    queryKey: materialKeys.material(workspaceId ?? '', materialId ?? ''),
    queryFn: () =>
      client.operations['material.read']({
        workspaceId: workspaceId as string,
        materialId: materialId as string,
      }),
    enabled: Boolean(workspaceId && materialId),
  });
}

/** Lists immutable revision summaries without treating summaries as content. */
export function useWorkspaceMaterialRevisions(
  workspaceId: string | null,
  materialId: string | null
) {
  const client = useCoreClient();
  return useQuery({
    queryKey: materialKeys.revisions(workspaceId ?? '', materialId ?? ''),
    queryFn: () =>
      client.operations['material.revision-list']({
        workspaceId: workspaceId as string,
        materialId: materialId as string,
      }),
    enabled: Boolean(workspaceId && materialId),
  });
}

/** Loads exact revision content only for the requested immutable revision id. */
export function useWorkspaceMaterialRevision(
  workspaceId: string | null,
  materialId: string | null,
  revisionId: string | null
) {
  const client = useCoreClient();
  return useQuery({
    queryKey: materialKeys.revision(workspaceId ?? '', materialId ?? '', revisionId ?? ''),
    queryFn: () =>
      client.operations['material.revision-read']({
        workspaceId: workspaceId as string,
        materialId: materialId as string,
        revisionId: revisionId as string,
      }),
    enabled: Boolean(workspaceId && materialId && revisionId),
  });
}

/** Loads one exact file-backed Material proposal within S16's complete UTF-8 text bound. */
export function useMaterialProposalText(workspaceId: string, artifact: GetArtifactResponse | null) {
  const client = useCoreClient();
  return useQuery({
    queryKey: [
      'material-proposal-text',
      workspaceId,
      artifact?.id ?? '',
      artifact?.version ?? 0,
      artifact?.contentDigest ?? '',
    ],
    enabled: artifact?.content.format === 'file',
    staleTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      const content = artifact?.content;
      // This is the existing Material text-processing ceiling, not the arbitrary-file limit.
      const maximumBytes = 16_777_216;
      if (
        !artifact ||
        artifact.workspaceId !== workspaceId ||
        content?.format !== 'file' ||
        content.byteLength > maximumBytes ||
        (content.mediaType !== 'text/markdown' && content.mediaType !== 'text/plain')
      )
        throw new Error('The reviewed proposal text is unavailable.');
      const readSignal = workspaceReadSignal(workspaceId, signal);
      const download = await client.artifactFiles.download(
        {
          workspaceId,
          artifactId: artifact.id,
          artifactVersion: artifact.version,
        },
        { signal: readSignal }
      );
      const reader = download.body.getReader();
      const hash = createContentDigest();
      const cancel = () => {
        void reader.cancel().catch(() => undefined);
      };
      readSignal.addEventListener('abort', cancel, { once: true });
      try {
        readSignal.throwIfAborted();
        if (
          download.byteLength !== content.byteLength ||
          download.contentDigest !== artifact.contentDigest
        )
          throw new Error('The reviewed proposal text is unavailable.');
        // Preserve BOM and exact Unicode/newline bytes; replacement decoding cannot prove the original.
        const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
        const parts: string[] = [];
        let byteLength = 0;
        while (true) {
          const { done, value } = await reader.read();
          readSignal.throwIfAborted();
          if (done) break;
          if (value.byteLength === 0) continue;
          if (value.byteLength > content.byteLength - byteLength)
            throw new Error('The reviewed proposal text is unavailable.');
          byteLength += value.byteLength;
          hash.update(value);
          parts.push(decoder.decode(value, { stream: true }));
        }
        parts.push(decoder.decode());
        if (byteLength !== content.byteLength || hash.digest() !== artifact.contentDigest)
          throw new Error('The reviewed proposal text is unavailable.');
        return parts.join('');
      } finally {
        readSignal.removeEventListener('abort', cancel);
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
        hash.destroy();
      }
    },
  });
}

/** Reads the authoritative Thread Material projection without local state advancement. */
export function useThreadMaterial(workspaceId: string | null, threadId: string | null) {
  const client = useCoreClient();
  return useQuery({
    queryKey: materialKeys.thread(workspaceId ?? '', threadId ?? ''),
    queryFn: () =>
      client.operations['material.thread-read']({
        workspaceId: workspaceId as string,
        threadId: threadId as string,
      }),
    enabled: Boolean(workspaceId && threadId),
  });
}

/** Binds the currently open Material and re-reads the authoritative Thread projection. */
export function useBindThreadMaterial(
  workspaceId: string | null,
  threadId: string | null,
  materialId: string | null
) {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { expectedBindingState: 'not_bound' }) =>
      client.operations['material.bind']({
        workspaceId: workspaceId as string,
        threadId: threadId as string,
        materialId: materialId as string,
        ...input,
      }),
    onSuccess: () =>
      queryClient.refetchQueries({
        queryKey: materialKeys.thread(workspaceId ?? '', threadId ?? ''),
        exact: true,
      }),
  });
}

/** Unbinds the current Thread Material and re-reads the authoritative projection. */
export function useUnbindThreadMaterial(
  workspaceId: string | null,
  threadId: string | null,
  materialId: string | null
) {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { expectedBindingState: 'bound' }) =>
      client.operations['material.unbind']({
        workspaceId: workspaceId as string,
        threadId: threadId as string,
        materialId: materialId as string,
        ...input,
      }),
    onSuccess: () =>
      queryClient.refetchQueries({
        queryKey: materialKeys.thread(workspaceId ?? '', threadId ?? ''),
        exact: true,
      }),
  });
}

/** Excludes the observed queued revision and re-reads the authoritative projection. */
export function useExcludeThreadMaterial(
  workspaceId: string | null,
  threadId: string | null,
  materialId: string | null
) {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      expectedBindingState: 'bound';
      expectedInclusionState: 'included';
      expectedQueuedRevisionId: string;
    }) =>
      client.operations['material.exclude']({
        workspaceId: workspaceId as string,
        threadId: threadId as string,
        materialId: materialId as string,
        ...input,
      }),
    onSuccess: () =>
      queryClient.refetchQueries({
        queryKey: materialKeys.thread(workspaceId ?? '', threadId ?? ''),
        exact: true,
      }),
  });
}

/** Restores the excluded Thread Material and re-reads the authoritative projection. */
export function useRestoreThreadMaterial(
  workspaceId: string | null,
  threadId: string | null,
  materialId: string | null
) {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { expectedBindingState: 'bound'; expectedInclusionState: 'excluded' }) =>
      client.operations['material.restore']({
        workspaceId: workspaceId as string,
        threadId: threadId as string,
        materialId: materialId as string,
        ...input,
      }),
    onSuccess: () =>
      queryClient.refetchQueries({
        queryKey: materialKeys.thread(workspaceId ?? '', threadId ?? ''),
        exact: true,
      }),
  });
}

/** Creates one Material and invalidates the server-owned Workspace list. */
export function useCreateWorkspaceMaterial(workspaceId: string | null) {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { title: string; kind: MaterialKind; sensitivity: MaterialSensitivity }) =>
      client.operations['material.create']({ workspaceId: workspaceId as string, ...input }),
    onSuccess: () => {
      if (workspaceId)
        void queryClient.invalidateQueries({ queryKey: materialKeys.list(workspaceId) });
    },
  });
}

type MaterialTarget = { workspaceId: string; materialId: string };
type EditorTarget = MaterialTarget & { threadId: string };
type Content = { content: string };
type Head = string | null;
export const materialContent = (t: MaterialTarget) => [
  'material',
  t.workspaceId,
  t.materialId,
  'content',
];
function heads(cache: QueryClient, key: readonly unknown[]): readonly WorkspaceMaterial[] {
  const [kind, workspaceId, id] = key;
  if (typeof workspaceId !== 'string') return [];
  if (kind === 'materials') return cache.getQueryData<WorkspaceMaterial[]>(key) ?? [];
  if (kind === 'thread-material') {
    const view =
      cache.getQueryData<Awaited<ReturnType<CoreClient['operations']['material.thread-read']>>>(
        key
      )?.material;
    return view && view.threadId === id && view.workspaceId === workspaceId ? [view.resource] : [];
  }
  if (kind !== 'material') return [];
  const head =
    cache.getQueryData<Awaited<ReturnType<CoreClient['operations']['material.read']>>>(
      key
    )?.material;
  return head && head.materialId === id ? [head] : [];
}
export const materialRead: ReadSource = (cache, key) => {
  const [kind, workspaceId, id, selected] = key;
  if (typeof workspaceId !== 'string') return [];
  // Reading immutable history can complete an observed head, never establish it.
  const textOnly = kind === 'material-revision';
  const projections =
    textOnly && typeof id === 'string' && typeof selected === 'string'
      ? [{ workspaceId, materialId: id, currentRevisionId: selected }]
      : heads(cache, key);
  return projections.flatMap((head) => {
    const { materialId, currentRevisionId: revision } = head;
    if (head.workspaceId !== workspaceId || !revision) return [];
    const detail = cache.getQueryData<
      Awaited<ReturnType<CoreClient['operations']['material.revision-read']>>
    >(materialKeys.revision(workspaceId, materialId, revision))?.revision;
    const values =
      detail?.workspaceId === workspaceId &&
      detail.materialId === materialId &&
      detail.revisionId === revision
        ? { content: detail.content }
        : undefined;
    return textOnly && !values
      ? []
      : [{ thing: materialContent(head), revision, values, textOnly }];
  });
};
export const materialSave = defineForm<EditorTarget, Content, Head>()({
  id: 'material-save',
  overwrites: true,
  operation: 'material.revision-save',
  words: 'the revision was saved',
  duringSave: 'editable',
  resultRevision: (result) => result.revisionId,
  labels: { content: 'Text' },
  identity: materialContent,
  observes: materialContent,
  reads: materialRead,
  things: (t) => [materialContent(t)],
  input: async ({ workspaceId, materialId }, { content }, base) => ({
    workspaceId,
    materialId,
    content,
    expectedRevisionId: base.revision,
    contentDigest: (await sha256DigestOfUtf8(content)).digest,
  }),
  validate(result, _id, t) {
    if (!result.revisionId || result.materialId !== t.materialId)
      throw new Error('The saved revision could not be identified.');
  },
  async refresh(cache, { workspaceId, materialId, threadId }) {
    await Promise.all([
      cache.invalidateQueries({ queryKey: materialKeys.list(workspaceId) }),
      cache.invalidateQueries(
        { queryKey: materialKeys.material(workspaceId, materialId) },
        { throwOnError: true }
      ),
      cache.invalidateQueries({ queryKey: materialKeys.revisions(workspaceId, materialId) }),
      cache.refetchQueries({ queryKey: materialKeys.thread(workspaceId, threadId), exact: true }),
    ]);
  },
});

export function useSaveWorkspaceMaterialRevision(
  workspaceId: string,
  materialId: string,
  threadId: string,
  current: Baseline<Content, Head> | undefined
) {
  const changes = useSentChanges(useCoreClient());
  const cache = useQueryClient();
  const form = changes.forms.bind(
    materialSave,
    { workspaceId, materialId, threadId },
    current,
    cache
  );
  return { changes, form };
}

/** Re-exports the shared Workspace selection owner for the Material screen. */
export { useCurrentWorkspaceId };
