import type { ReactComponentImplementation } from '@a2ui/react/v0_9';
import { A2uiSurface } from '@a2ui/react/v0_9';
import { MessageProcessor } from '@a2ui/web_core/v0_9';
import { ApiCallError, createRequestId } from '@openkit/core-client';
import { workspaceIdForOwner } from '@openkit/protocol';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useCoreClient } from '../../app/core-client';
import { nativeGenerativeCatalog } from '../../generative/native-catalog';
import type { GenerativeTextSource } from '../../generative/source-groups';
import { Card, InlineAlert, ItemCard, ObservedState, useObservedQuery } from '../../primitives';
import { capInlineOutput, utf8ByteLength } from '../../primitives/inline-output';
import type { ThreadItem } from './data';

/** Thread Item that references one retained native presentation. */
type GenerativeUiReferenceItem = Extract<ThreadItem, { type: 'generative-ui-reference' }>;

/** Mutable renderer surface with a separate browser data model. */
type NativeSurface = NonNullable<
  ReturnType<MessageProcessor<ReactComponentImplementation>['model']['getSurface']>
>;

/**
 * Renders one published native A2UI presentation inside a Thread.
 *
 * @param props.item Generative UI reference Item.
 * @param props.source Exact authorized same-Turn text grouped under this presentation.
 */
export function GenerativePresentationView({
  item,
  source,
}: {
  item: GenerativeUiReferenceItem;
  source?: GenerativeTextSource;
}) {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const itemWorkspaceId = item.owner.kind === 'workspace' ? item.owner.workspaceId : null;
  const presentationKey = ['generative-presentation', itemWorkspaceId, item.presentationId];
  const [refreshed, setRefreshed] = useState(false);
  const [refreshError, setRefreshError] = useState<Error | null>(null);
  const query = useObservedQuery(
    {
      queryKey: presentationKey,
      enabled: itemWorkspaceId !== null,
      queryFn: () =>
        client.operations['generative-ui.get']({
          workspaceId: itemWorkspaceId as string,
          presentationId: item.presentationId,
        }),
      retry: false,
    },
    {
      scope: { kind: 'workspace', workspaceId: itemWorkspaceId ?? undefined },
      staleAfterMs: 60_000,
      observedAt: (presentation) => presentation.observedAt,
      externalError: refreshError,
    }
  );
  const [conflict, setConflict] = useState<string | null>(null);
  const submitRequestId = useRef<string | null>(null);
  const draft = useRef<Record<string, string | boolean>>({});
  const [hasDraft, setHasDraft] = useState(false);
  const presentation = query.kind === 'observed' ? query.data : undefined;
  const messages = presentation?.messages ?? [];
  const historical = !refreshed;

  const refresh = useMutation({
    mutationFn: async ({
      event,
    }: {
      event: { name: string; surfaceId: string; sourceComponentId: string };
      presentationSnapshot: NonNullable<typeof presentation>;
    }) =>
      client.operations['generative-ui.refresh']({
        workspaceId: workspaceIdForOwner(item.owner),
        presentationId: item.presentationId,
        version: 'v0.9',
        action: { ...event, timestamp: new Date().toISOString() },
      }),
    onSuccess: (result, submitted) => {
      const snapshot = submitted.presentationSnapshot;
      draft.current = readDraft(surface, snapshot.messages);
      setRefreshError(null);
      setRefreshed(true);
      // A pending Save owns the next committed revision; a clear or replacement ends this writer.
      if (!submit.isPending && queryClient.getQueryData(presentationKey) === snapshot) {
        queryClient.setQueryData(presentationKey, {
          ...snapshot,
          messages: [...snapshot.messages.slice(0, 2), ...result.messages],
          observedAt: result.observedAt,
        });
      }
    },
    onError: (error) => {
      setRefreshError(
        error instanceof Error ? error : new Error('The view could not be refreshed.')
      );
    },
  });
  const submit = useMutation({
    mutationFn: async ({
      event,
    }: {
      event: {
        name: string;
        surfaceId: string;
        sourceComponentId: string;
        context: Record<string, unknown>;
      };
      presentationSnapshot: NonNullable<typeof presentation>;
    }) => {
      submitRequestId.current ??= createRequestId();
      return client.operations['generative-ui.action']({
        workspaceId: workspaceIdForOwner(item.owner),
        presentationId: item.presentationId,
        version: 'v0.9',
        action: {
          name: event.name,
          surfaceId: event.surfaceId,
          sourceComponentId: event.sourceComponentId,
          timestamp: new Date().toISOString(),
          context: event.context,
        },
        requestId: submitRequestId.current,
      });
    },
    onSuccess: (result, submitted) => {
      const snapshot = submitted.presentationSnapshot;
      draft.current = readDraft(surface, snapshot.messages, submitted.event.context.values);
      setConflict(null);
      submitRequestId.current = null;
      setRefreshed(true);
      // A command-denial clear or a newer verification ends this older writer's authority.
      if (queryClient.getQueryData(presentationKey) === snapshot) {
        queryClient.setQueryData(presentationKey, {
          ...snapshot,
          messages: [...snapshot.messages.slice(0, 2), ...result.messages],
          observedAt: result.observedAt,
        });
      }
    },
    onError: (error) => {
      if (error instanceof ApiCallError && error.code !== null) {
        submitRequestId.current = null;
      }
      setConflict(error instanceof Error ? error.message : 'The record could not be updated.');
    },
  });

  const actionHandler = useRef<
    (action: {
      name: string;
      surfaceId?: string;
      sourceComponentId?: string;
      context?: Record<string, unknown>;
    }) => void
  >(() => undefined);
  actionHandler.current = (action) => {
    const surfaceId = action.surfaceId ?? readSurfaceId(messages);
    const sourceComponentId = action.sourceComponentId ?? '';
    if (!surfaceId) {
      return;
    }
    if (!presentation) return;
    const admitted = presentation.actions.find((candidate) => candidate.name === action.name);
    if (!admitted) {
      return;
    }
    if (admitted.kind === 'refresh') {
      refresh.mutate({
        event: { name: action.name, surfaceId, sourceComponentId },
        presentationSnapshot: presentation,
      });
      return;
    }
    if (submit.isPending) {
      return;
    }
    submit.mutate({
      event: {
        name: action.name,
        surfaceId,
        sourceComponentId,
        context: structuredClone(action.context ?? {}),
      },
      presentationSnapshot: presentation,
    });
  };

  const surface = useMemo(() => {
    if (messages.length < 2) {
      return null;
    }
    try {
      const processor = new MessageProcessor<ReactComponentImplementation>(
        [nativeGenerativeCatalog],
        (action) => actionHandler.current(action),
        { version: 'v0.9' }
      );
      // The renderer mutates its data model; retained server observations stay immutable.
      processor.processMessages(structuredClone(messages) as never);
      const surfaceId = readSurfaceId(messages);
      const next = surfaceId ? (processor.model.getSurface(surfaceId) ?? null) : null;
      for (const [field, value] of Object.entries(draft.current)) {
        next?.dataModel.set(`/records/0/data/${field}`, value);
      }
      return next;
    } catch {
      return null;
    }
  }, [messages]);

  useEffect(() => {
    if (!surface) return;
    const subscription = surface.dataModel.subscribe('/records/0/data', () => {
      setHasDraft(Object.keys(readDraft(surface, messages)).length > 0);
    });
    setHasDraft(Object.keys(readDraft(surface, messages)).length > 0);
    return () => subscription.unsubscribe();
  }, [surface, messages]);

  if (query.kind === 'loading') {
    return <ItemCard kind="neutral" title={item.title} meta="Loading generated view" />;
  }
  if (query.kind !== 'observed' || !presentation || !surface) {
    const plain = source
      ? source.type === 'assistant-message'
        ? source.text
        : (source.result ?? '')
      : item.fallbackText;
    return (
      <ItemCard kind="notice" title={item.title} meta="Plain-content fallback">
        <p className="whitespace-pre-wrap text-sm text-fg">
          {capInlineOutput(utf8ByteLength(plain), plain)}
        </p>
      </ItemCard>
    );
  }

  return (
    <Card className="max-w-[480px] overflow-hidden p-0">
      <div className="border-b border-separator bg-sunken px-3 py-1.5 text-eyebrow font-bold tracking-eyebrow text-fg-muted">
        Generated view
      </div>
      <div className="flex flex-col gap-3 p-4">
        <div className="flex flex-wrap items-center gap-2 text-xs text-fg-muted">
          <span>{historical ? 'Historical' : 'Refreshed'}</span>
          <ObservedState
            observedAt={query.observedAt}
            retained={query.retained}
            staleAfterMs={60_000}
          />
        </div>
        {hasDraft ? <p className="text-xs text-fg-muted">Unsaved changes</p> : null}
        {refreshError ? <InlineAlert message="The view could not be refreshed." /> : null}
        {conflict ? <InlineAlert message={conflict} /> : null}
        <A2uiSurface surface={surface} />
        {source ? (
          <details className="text-sm text-fg-muted">
            <summary>
              Source history
              {source.type === 'tool-call' ? ` · ${source.tool}` : ' · Generated answer'}
            </summary>
            <p className="whitespace-pre-wrap">
              {capInlineOutput(
                utf8ByteLength(
                  source.type === 'assistant-message' ? source.text : (source.result ?? '')
                ),
                source.type === 'assistant-message' ? source.text : (source.result ?? '')
              )}
            </p>
          </details>
        ) : null}
      </div>
    </Card>
  );
}

function readSurfaceId(messages: unknown[]): string | null {
  const create = messages[0] as { createSurface?: { surfaceId?: unknown } } | undefined;
  return typeof create?.createSurface?.surfaceId === 'string'
    ? create.createSurface.surfaceId
    : null;
}

/** Keeps changed required scalar fields separate from newly observed server values. */
function readDraft(
  surface: NativeSurface | null,
  messages: readonly unknown[],
  submittedValues?: unknown
): Record<string, string | boolean> {
  const baseline = messages
    .map(
      (message) =>
        message as {
          updateDataModel?: {
            path?: string;
            value?: { records?: Array<{ data?: Record<string, unknown> }> };
          };
        }
    )
    .findLast((message) => message.updateDataModel?.path === '/')?.updateDataModel?.value
    ?.records?.[0]?.data;
  const current = surface?.dataModel.get('/records/0/data') as Record<string, unknown> | undefined;
  if (!baseline || !current) return {};
  const submitted =
    submittedValues && typeof submittedValues === 'object' && !Array.isArray(submittedValues)
      ? (submittedValues as Record<string, unknown>)
      : {};
  return Object.fromEntries(
    Object.entries(current).filter(
      ([field, value]) =>
        (typeof value === 'string' || typeof value === 'boolean') &&
        !Object.is(value, Object.hasOwn(submitted, field) ? submitted[field] : baseline[field])
    )
  ) as Record<string, string | boolean>;
}
