import { selectReviewedWriteReadSet } from '@openkit/app-api-schemas';
import type { CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { expect, it, vi } from 'vitest';
import { deferred } from '../../test/deferred';
import {
  type ConfigApplyResult,
  type ConfigEntityKey,
  type ConfigReadResult,
  type ConfigReadSet,
  configKeyId,
  configSourceFromRead,
  nextCommittedConfigSource,
  serverConfigKey,
  useConfigDraft,
} from './config-draft';

const GEN_1 = `sha256:${'f'.repeat(64)}`;
const REV_1 = `sha256:${'1'.repeat(64)}`;
const REV_2 = `sha256:${'2'.repeat(64)}`;
const REV_3 = `sha256:${'3'.repeat(64)}`;

function makeRead(
  key: ConfigEntityKey,
  revisionId: string | null,
  document: Record<string, unknown> | null,
  options?: {
    removed?: boolean;
    targetGeneration?: string;
    readSet?: ConfigReadSet;
  }
): ConfigReadResult {
  const removed = options?.removed ?? false;
  return {
    key,
    targetGeneration: options?.targetGeneration ?? GEN_1,
    currentRevisionId: revisionId,
    readSet: options?.readSet ?? {
      expectedRevision: revisionId,
      targetGeneration: options?.targetGeneration ?? GEN_1,
      dependencies: [],
    },
    selectedRevision: revisionId
      ? {
          key,
          revisionId,
          predecessorId: null,
          documentDigest: revisionId,
          documentVersion: key.kind === 'provider' ? 2 : 1,
          schemaVersion: key.kind === 'provider' ? 2 : 1,
          origin: 'publication',
          removed,
          publishedAt: '2026-12-28T00:00:00.000Z',
          decisionId: 'dec_1',
          auditEventId: 'aud_1',
          reason: 'seed',
        }
      : null,
    document: removed ? null : document,
  };
}

function makeApply(
  key: ConfigEntityKey,
  revisionId: string,
  options?: {
    replayed?: boolean;
    removed?: boolean;
  }
): ConfigApplyResult {
  return {
    outcome: 'active',
    key,
    revisionId,
    predecessorId: REV_1,
    documentDigest: revisionId,
    removed: options?.removed ?? false,
    decisionId: 'dec_2',
    auditEventId: 'aud_2',
    publishedAt: '2026-12-28T00:01:00.000Z',
    horizons: [{ fieldPath: 'models', horizon: 'immediate' }],
    warnings: [],
    replayed: options?.replayed ?? false,
  };
}

function reviewedDependencies(): ConfigReadSet {
  return {
    expectedRevision: REV_1,
    targetGeneration: GEN_1,
    dependencies: [
      {
        kind: 'provider',
        target: 'p-alpha',
        status: 'resolved',
        revisionId: REV_2,
        digest: REV_2,
      },
    ],
  };
}

it('keeps the reviewed dependencies on drift and admits a new route only against the reviewed base', () => {
  const reviewedReadSet = reviewedDependencies();
  const driftedReadSet: ConfigReadSet = {
    expectedRevision: REV_1,
    targetGeneration: GEN_1,
    dependencies: [
      {
        kind: 'provider',
        target: 'p-alpha',
        status: 'resolved',
        revisionId: REV_3,
        digest: REV_3,
      },
    ],
  };
  const newRouteReadSet: ConfigReadSet = {
    expectedRevision: REV_1,
    targetGeneration: GEN_1,
    dependencies: [
      {
        kind: 'provider',
        target: 'p-alpha',
        status: 'resolved',
        revisionId: REV_2,
        digest: REV_2,
      },
      {
        kind: 'provider',
        target: 'p-beta',
        status: 'resolved',
        revisionId: REV_3,
        digest: REV_3,
      },
    ],
  };

  const reviewed = structuredClone(reviewedReadSet);
  const candidate = structuredClone(newRouteReadSet);
  expect(
    selectReviewedWriteReadSet(reviewedReadSet, {
      currentReadSet: driftedReadSet,
      readSet: driftedReadSet,
    })
  ).toEqual(reviewed);
  expect(
    selectReviewedWriteReadSet(reviewedReadSet, {
      currentReadSet: reviewedReadSet,
      readSet: newRouteReadSet,
    })
  ).toEqual(candidate);
});

it('uses only the dependencies published by this save for the next edit', () => {
  const gatewayKey = serverConfigKey('gateway');
  const reviewedReadSet = reviewedDependencies();
  const gatewaySource = configSourceFromRead(
    makeRead(gatewayKey, REV_1, { schemaVersion: 1 }, { readSet: reviewedReadSet })
  );
  const postSaveReadSet: ConfigReadSet = {
    expectedRevision: REV_2,
    targetGeneration: GEN_1,
    dependencies: [
      {
        kind: 'provider',
        target: 'p-beta',
        status: 'resolved',
        revisionId: REV_3,
        digest: REV_3,
      },
    ],
  };

  const expected = structuredClone(postSaveReadSet);
  const nextWithPostSave = nextCommittedConfigSource(
    gatewaySource,
    { ...makeApply(gatewayKey, REV_2), readSet: postSaveReadSet },
    '{"schemaVersion":1,"models":[{"id":"core"}]}\n',
    'Edit 1'
  );
  expect(nextWithPostSave.readSet).toEqual(expected);
  expect(nextWithPostSave.readSet).not.toEqual(reviewedReadSet);

  // When applied.readSet is absent (or replayed), pre-save base.readSet is stripped rather than reused.
  const nextWithoutReadSet = nextCommittedConfigSource(
    gatewaySource,
    makeApply(gatewayKey, REV_2),
    '{"schemaVersion":1,"models":[{"id":"core"}]}\n',
    'Edit 1 no readSet'
  );
  expect(nextWithoutReadSet.readSet).toBeUndefined();
  const nextReplayed = nextCommittedConfigSource(
    gatewaySource,
    { ...makeApply(gatewayKey, REV_2, { replayed: true }), readSet: postSaveReadSet },
    '{"schemaVersion":1,"models":[{"id":"core"}]}\n',
    'Edit 1 replayed'
  );
  expect(nextReplayed.readSet).toBeUndefined();
});

const useEditor = (client: CoreClient, key: ConfigEntityKey, changeSlot: string) =>
  useConfigDraft(
    client,
    key,
    ['settings', 'configuration', 'entity', configKeyId(key)],
    (text) => text,
    (_source, text) => text,
    { changeSlot }
  );

function mountEditors(secondKey: ConfigEntityKey) {
  const firstKey = serverConfigKey('agent', 'reports');
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const pending = deferred<ConfigApplyResult>();
  const read = vi.fn(async ({ key }: { key: ConfigEntityKey }) =>
    makeRead(key, REV_1, {
      schemaVersion: 2,
      id: key.instanceId,
      displayName: key.instanceId,
    })
  );
  const published = (key: ConfigEntityKey) => ({
    ...makeApply(key, REV_2),
    documentDigest: REV_1,
    readSet: { expectedRevision: REV_2, targetGeneration: GEN_1, dependencies: [] },
  });
  const apply = vi
    .fn()
    .mockReturnValueOnce(pending.promise)
    .mockImplementation(async ({ key }) => published(key));
  const client = {
    operations: {
      'config.read': read,
      'config.validate': vi.fn(async ({ key }: { key: ConfigEntityKey }) => ({
        key,
        valid: true,
        targetGeneration: GEN_1,
        documentDigest: REV_1,
        errors: [],
        warnings: [],
        horizons: [],
        unavailableDependents: [],
        widening: false,
        nonLockoutOk: true,
      })),
      'config.apply': apply,
    },
  } as unknown as CoreClient;
  const { result } = renderHook(
    () => ({
      first: useEditor(client, firstKey, 'first'),
      second: useEditor(client, secondKey, 'second'),
    }),
    { wrapper: ({ children }) => createElement(QueryClientProvider, { client: cache }, children) }
  );
  return { result, firstKey, apply, finish: () => pending.resolve(published(firstKey)) };
}

it.each(['same', 'different'])(
  'holds only the setting being saved when the second editor uses the %s key',
  async (which) => {
    const same = which === 'same';
    const secondKey = serverConfigKey('agent', same ? 'reports' : 'ops');
    const { result, firstKey, apply, finish } = mountEditors(secondKey);
    await waitFor(() => {
      expect(result.current.first.blocked).toBe(false);
      expect(result.current.second.blocked).toBe(false);
    });
    const original = result.current.first.current!.value;
    act(() => result.current.first.submit(vi.fn()));
    await waitFor(() => expect(apply).toHaveBeenCalledOnce());
    expect(apply.mock.calls[0]![0]).toMatchObject({
      text: original,
      expectedReadSet: { expectedRevision: REV_1 },
    });
    expect(result.current.first.locked).toBe(true);
    expect(result.current.second.blocked).toBe(same);
    const saved = vi.fn();
    await act(async () => result.current.second.submit(saved));
    if (!same) await waitFor(() => expect(saved).toHaveBeenCalledOnce());
    expect(apply.mock.calls.map(([command]) => command.key)).toEqual(
      same ? [firstKey] : [firstKey, secondKey]
    );
    await act(async () => finish());
    await waitFor(() => {
      expect(result.current.first.blocked).toBe(false);
      expect(result.current.second.blocked).toBe(false);
    });
    expect(result.current.first.current?.value).toBe(original);
    expect(result.current.first.current?.base.readSet?.expectedRevision).toBe(REV_2);
    if (same) {
      expect(saved).not.toHaveBeenCalled();
      expect(apply).toHaveBeenCalledOnce();
    }
  }
);
