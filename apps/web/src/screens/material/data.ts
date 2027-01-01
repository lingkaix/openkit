import type { CoreClient, GetArtifactResponse } from '@openkit/core-client';
import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query';
import { type Baseline, defineForm, type ReadSource, readProjection } from '../../app/change-form';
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

type NewMaterial = { title: string; kind: MaterialKind; sensitivity: MaterialSensitivity };
const createMaterial = defineForm<{ workspaceId: string }, NewMaterial, null>()({
  id: 'new-material',
  operation: 'material.create',
  creates: true,
  words: 'the Material was created',
  refusal: "Couldn't create this Material.",
  identity: (t) => ['new-material', t.workspaceId],
  things: (t) => [['new-material', t.workspaceId]],
  labels: { title: 'Title', kind: 'Kind', sensitivity: 'Sensitivity' },
  input: (t, v) => ({ ...t, ...v, title: v.title.trim() }),
  refresh: (cache, t) =>
    cache.invalidateQueries(
      { queryKey: materialKeys.list(t.workspaceId), exact: true },
      { throwOnError: true }
    ),
});
export function useCreateWorkspaceMaterial(workspaceId: string | null) {
  const changes = useSentChanges(useCoreClient());
  const form = changes.forms.bind(
    createMaterial,
    { workspaceId: workspaceId ?? '' },
    workspaceId
      ? { revision: null, values: { title: '', kind: 'markdown', sensitivity: 'internal' } }
      : undefined,
    useQueryClient()
  );
  return { changes, form };
}

type BindingTarget = { workspaceId: string; threadId: string; materialId: string };
const bindingPath = (t: BindingTarget) => ['thread-material', t.workspaceId, t.threadId];
const binding = {
  identity: bindingPath,
  refresh: (cache: QueryClient, t: BindingTarget) =>
    readProjection(cache, materialKeys.thread(t.workspaceId, t.threadId)),
  things: (t: BindingTarget) => [bindingPath(t)],
  labels: {},
  refusal: "Couldn't update Thread Material.",
};
const bindMaterial = defineForm<BindingTarget, object, null>()({
  ...binding,
  id: 'bind-material',
  operation: 'material.bind',
  words: 'the Material was bound to the Thread',
  input: (t) => ({ ...t, expectedBindingState: 'not_bound' }),
});
const unbindMaterial = defineForm<BindingTarget, object, null>()({
  ...binding,
  id: 'unbind-material',
  operation: 'material.unbind',
  words: 'the Material was unbound from the Thread',
  input: (t) => ({ ...t, expectedBindingState: 'bound' }),
});
const excludeMaterial = defineForm<
  BindingTarget & { expectedQueuedRevisionId: string },
  object,
  null
>()({
  ...binding,
  id: 'exclude-material',
  operation: 'material.exclude',
  words: 'the Material was excluded',
  input: (t) => ({ ...t, expectedBindingState: 'bound', expectedInclusionState: 'included' }),
});
const restoreMaterial = defineForm<BindingTarget, object, null>()({
  ...binding,
  id: 'restore-material',
  operation: 'material.restore',
  words: 'the Material was restored',
  input: (t) => ({ ...t, expectedBindingState: 'bound', expectedInclusionState: 'excluded' }),
});
export function useMaterialBinding(
  workspaceId: string | null,
  threadId: string,
  materialId: string | null,
  queuedRevisionId?: string | null
) {
  const cache = useQueryClient();
  const changes = useSentChanges(useCoreClient());
  const target = { workspaceId: workspaceId ?? '', threadId, materialId: materialId ?? '' };
  const current = workspaceId && materialId ? { revision: null, values: {} } : undefined;
  const bind = changes.forms.bind(bindMaterial, target, current, cache);
  const unbind = changes.forms.bind(unbindMaterial, target, current, cache);
  const exclude = changes.forms.bind(
    excludeMaterial,
    { ...target, expectedQueuedRevisionId: queuedRevisionId ?? '' },
    queuedRevisionId ? current : undefined,
    cache
  );
  const restore = changes.forms.bind(restoreMaterial, target, current, cache);
  const keys = new Set([bind.key, unbind.key, exclude.key, restore.key]);
  const state =
    [bind, unbind, exclude, restore].find((form) => form.behind)?.state ??
    changes
      .read()
      .filter((s) => keys.has(s.key))
      .at(-1);
  return { changes, bind, unbind, exclude, restore, state };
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
