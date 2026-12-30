import type { GetGenerativePresentationResponse } from '@openkit/app-api-schemas';
import type { WorkOwner } from '@openkit/protocol';
import { useQueries } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useCoreClient } from '../app/core-client';
import type { ThreadItem } from '../screens/chat/data';

/** Exact completed text source grouped under its currently authorized presentation. */
export type GenerativeTextSource = Extract<ThreadItem, { type: 'assistant-message' | 'tool-call' }>;

const EMPTY_ITEMS: ThreadItem[] = [];

/** Returns null for Server work so Workspace queries and source matching stay closed. */
function workspaceIdFromOwner(owner: WorkOwner): string | null {
  return owner.kind === 'workspace' ? owner.workspaceId : null;
}

/**
 * Groups only same-Turn text with an exact digest and a currently admitted presentation.
 *
 * Failed presentation reads immediately release their source back to ordinary history. Hashing is browser-local and never authorizes a read or changes a durable Item.
 *
 * @param items Current authorized Thread history.
 * @returns Presentation Item IDs mapped to their exact source Items.
 */
export function useGenerativeSourceGroups(
  items: ThreadItem[] = EMPTY_ITEMS
): ReadonlyMap<string, GenerativeTextSource> {
  const client = useCoreClient();
  const references = items.filter((item) => item.type === 'generative-ui-reference');
  const admitted = useQueries({
    queries: references.map((item) => {
      const workspaceId = workspaceIdFromOwner(item.owner);
      return {
        queryKey: ['generative-presentation', workspaceId, item.presentationId],
        enabled: workspaceId !== null,
        queryFn: () =>
          client.operations['generative-ui.get']({
            workspaceId: workspaceId as string,
            presentationId: item.presentationId,
          }),
      };
    }),
    combine: (results) =>
      references.flatMap((item, index) => {
        const result = results[index];
        return result?.isSuccess && result.data.publication === 'published'
          ? [{ item, presentation: result.data }]
          : [];
      }),
  });
  const sourceItems = useQueries({
    queries: admitted.flatMap(({ item, presentation }) => {
      const source = presentation.source;
      if (source.kind !== 'item' || items.some((candidate) => candidate.id === source.itemId))
        return [];
      // A bounded timeline can omit a collapsed Tool step. Read only the exact source
      // through its ordinary current-audience check, not the rest of the run history.
      const selectors = {
        workspaceId: presentation.workspaceId,
        threadId: item.threadId,
        turnId: item.turnId,
        itemId: source.itemId,
      };
      return [
        {
          queryKey: ['generative-source-item', selectors],
          queryFn: () => client.operations['thread.item-body'](selectors),
        },
      ];
    }),
    combine: (results) => results.flatMap((result) => (result.isSuccess ? [result.data.item] : [])),
  });
  const [verified, setVerified] = useState<ReadonlyMap<string, GenerativeTextSource>>(new Map());
  useEffect(() => {
    // Ordinary history needs no asynchronous grouping commit; active IDs already exclude old matches.
    if (admitted.length === 0) return;
    let current = true;
    void Promise.all(
      admitted.map(async ({ item, presentation }) => {
        const source = await exactGenerativeSource([...items, ...sourceItems], item, presentation);
        return source ? ([item.id, source] as const) : null;
      })
    ).then(
      (matches) => {
        if (!current) return;
        const next = new Map(matches.filter((match) => match !== null));
        // Timeline windows rebuild the history array on render. An unchanged result must
        // not schedule another render and restart this asynchronous grouping effect.
        setVerified((previous) =>
          previous.size === next.size &&
          [...next].every(([itemId, source]) => previous.get(itemId) === source)
            ? previous
            : next
        );
      },
      () => {
        if (current) setVerified((previous) => (previous.size === 0 ? previous : new Map()));
      }
    );
    return () => {
      current = false;
    };
  }, [items, admitted, sourceItems]);
  const active = new Set(admitted.map(({ item }) => item.id));
  return new Map(
    [...verified].filter(
      ([itemId, source]) =>
        active.has(itemId) && (items.includes(source) || sourceItems.includes(source))
    )
  );
}

/** Verifies exact source identity and bytes without treating text equality as provenance. */
export async function exactGenerativeSource(
  items: readonly ThreadItem[],
  reference: Extract<ThreadItem, { type: 'generative-ui-reference' }>,
  presentation: GetGenerativePresentationResponse
): Promise<GenerativeTextSource | null> {
  const referenceWorkspaceId = workspaceIdFromOwner(reference.owner);
  if (
    presentation.publication !== 'published' ||
    presentation.itemId !== reference.id ||
    presentation.threadId !== reference.threadId ||
    presentation.turnId !== reference.turnId ||
    referenceWorkspaceId === null ||
    presentation.workspaceId !== referenceWorkspaceId ||
    presentation.source.kind !== 'item'
  )
    return null;
  const sourceId = presentation.source.itemId;
  const source = items.find((item) => item.id === sourceId);
  const sourceWorkspaceId = source ? workspaceIdFromOwner(source.owner) : null;
  if (
    !source ||
    source.status !== 'completed' ||
    sourceWorkspaceId === null ||
    sourceWorkspaceId !== referenceWorkspaceId ||
    source.threadId !== reference.threadId ||
    source.turnId !== reference.turnId ||
    (source.type !== 'assistant-message' && source.type !== 'tool-call')
  )
    return null;
  const text = source.type === 'assistant-message' ? source.text : source.result;
  if (text === null) return null;
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  const digest = `sha256:${[...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
  return digest === presentation.source.contentDigest ? source : null;
}
