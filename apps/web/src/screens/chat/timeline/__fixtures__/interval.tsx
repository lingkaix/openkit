import {
  OPERATION_REGISTRY,
  ThreadDashboardResponseSchema,
  ThreadTimelineResponseSchema,
} from '@openkit/app-api-schemas';
import type { CoreClient } from '@openkit/core-client';
import { ItemSchema, ProductTurnSchema, ThreadSchema } from '@openkit/protocol';
import type { QueryClient } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach } from 'vitest';
import { ThreadStream } from '../../ThreadStream';
import { Harness, queryOwner } from './tw57fix';

export function id(kind: string, value: number) {
  return `${kind}_00000000-0000-7000-8000-${value.toString(16).padStart(12, '0')}`;
}
export const WS = id('ws', 1);
export const THREAD = id('th', 1);
export const TURN = id('tu', 1);
const VIEWER = id('usr', 1);
const AT = '2026-11-13T03:00:00.000Z';
const END = '2026-11-13T03:01:00.000Z';
const owner = { kind: 'workspace' as const, workspaceId: WS };
const thread = ThreadSchema.parse({
  id: THREAD,
  owner,
  name: 'Interval membership',
  preview: 'Interval membership',
  status: 'active',
  entryPath: 'conversation',
  visibility: 'workspace',
  createdAt: AT,
  updatedAt: END,
});

export function record(number: number, extra: Record<string, unknown>) {
  return ItemSchema.parse({
    id: id('it', number),
    owner,
    threadId: THREAD,
    turnId: TURN,
    status: 'completed',
    createdAt: AT,
    completedAt: END,
    ...extra,
  });
}
const request = record(1, {
  type: 'user-message',
  actor: { kind: 'user', id: VIEWER },
  text: 'Current admitted request',
});

function tool(number: number, name: string) {
  return record(number, {
    type: 'tool-call',
    tool: name,
    server: null,
    arguments: null,
    result: null,
    error: null,
    durationMs: 1,
  });
}

export function step(number: number, name: string, sequence: number | null, preview = false) {
  const value = tool(number, name);
  return {
    id: value.id,
    turnId: value.turnId,
    type: value.type,
    placement: 'step' as const,
    status: value.status,
    createdAt: value.createdAt,
    completedAt: value.completedAt,
    actor: null,
    firstPublicationSequence: sequence,
    detail: preview
      ? {
          kind: 'preview' as const,
          text: name,
          field: 'result' as const,
          sizeBytes: name.length,
          side: 'head' as const,
          truncated: true,
        }
      : { kind: 'complete' as const, value },
    steer: null,
  };
}

export function segment(stepId: string, title: string, start: number, end: number, steps: number) {
  return {
    planItemId: id('it', 90),
    planRevision: 1,
    stepId,
    title,
    startSequence: start,
    endSequence: end,
    steps,
  };
}

type RecordItem = ReturnType<typeof record>;
export function dto(value: RecordItem, digest: string | null = null, sequence?: number | null) {
  return {
    id: value.id,
    turnId: value.turnId,
    type: value.type,
    placement:
      value.type === 'tool-call' || value.type === 'command-execution'
        ? ('step' as const)
        : ('narrative' as const),
    status: value.status,
    createdAt: value.createdAt,
    completedAt: value.completedAt,
    actor: 'actor' in value ? value.actor : null,
    ...(sequence !== undefined ? { firstPublicationSequence: sequence } : {}),
    detail: { kind: 'complete' as const, value },
    steer: null,
    argumentDigest: digest,
  };
}

export function narrativeRun(turnId = TURN, narrative: RecordItem[] = [request]) {
  return {
    id: turnId,
    admissionOrder: turnId === TURN ? 1 : 2,
    status: 'completed' as const,
    triggerActor: { kind: 'user' as const, id: VIEWER },
    agentId: null,
    triggerSource: null,
    startedAt: AT,
    completedAt: END,
    durationMs: 60_000,
    error: null,
    long: false,
    narrative: narrative.map((value) => dto(value)),
    plan: null,
    noteItemIds: [],
    finalItemId: narrative.at(-1)?.type === 'assistant-message' ? narrative.at(-1)!.id : null,
    narrativeCursor: null,
    statistics: {
      steps: 0,
      failedStepCount: 0,
      failedCommandCount: 0,
      filesChanged: 0,
      messages: narrative.length,
      itemCounts: {},
      coverage: 'complete' as const,
    },
    interruptedBy: { visibility: 'available' as const, actor: null },
    restrictedReferences: false,
  };
}

export function run(segments: ReturnType<typeof segment>[], coverage: 'complete' | 'partial') {
  const entry = narrativeRun();
  const steps = segments.reduce((total, row) => total + row.steps, 0);
  return {
    ...entry,
    statistics: {
      ...entry.statistics,
      steps,
      itemCounts: { 'tool-call': steps, 'user-message': 1 },
    },
    planSegments: { segments, coverage },
  };
}

export function page(
  runs: unknown[],
  items: unknown[] = [],
  view: 'runs' | 'items' = 'runs',
  cursors: { before?: string | null; after?: string | null } = {}
) {
  return ThreadTimelineResponseSchema.parse({
    workspaceId: WS,
    threadId: THREAD,
    view,
    runs,
    items,
    beforeCursor: cursors.before ?? null,
    afterCursor: cursors.after ?? null,
    itemWindow: null,
    anchor: null,
    catchUpAnchor: null,
    earlierUnread: null,
    digest: { lines: [], coverage: 'complete' },
    restrictedReferences: false,
  });
}

export function dashboard(turnId = TURN) {
  return ThreadDashboardResponseSchema.parse({
    thread,
    viewerUserId: VIEWER,
    participants: [],
    turns: [
      ProductTurnSchema.parse({
        id: turnId,
        owner,
        threadId: THREAD,
        triggerActor: { kind: 'user', id: VIEWER },
        agentId: null,
        configVersion: null,
        items: [],
        status: 'completed',
        startedAt: AT,
        completedAt: END,
        durationMs: 60_000,
        error: null,
      }),
    ],
    artifacts: [],
    workStatus: {
      selectedAgentId: null,
      activeTurnStatus: 'completed',
      pendingApprovalCount: 0,
      pendingQuestionCount: 0,
      latestArtifact: null,
    },
    composer: { disabled: false, defaultAgentId: null },
    itemLog: { href: '/api/app/operations/thread.timeline' },
    taskInputs: [],
    pendingRequests: [],
  });
}

function checked(
  name:
    | 'thread.dashboard'
    | 'thread.timeline'
    | 'thread.items'
    | 'thread.read'
    | 'thread.read-state'
    | 'thread.mark-read'
    | 'attention.list',
  input: unknown,
  output: unknown
) {
  OPERATION_REGISTRY[name].inputSchema.parse(input);
  return OPERATION_REGISTRY[name].outputSchema.parse(output);
}

type TimelinePage = ReturnType<typeof page>;

export function transport(options: {
  runs: TimelinePage;
  currentItems?: TimelinePage;
  pages?: Record<string, TimelinePage>;
  dashboard?: ReturnType<typeof dashboard>;
}) {
  const reads: Array<Record<string, unknown>> = [];
  const client = {
    core: {
      subscribeTurnEvents: () => ({
        [Symbol.asyncIterator]() {
          return { next: () => new Promise(() => {}) };
        },
      }),
    },
    operations: {
      'thread.read': async (input: unknown) => checked('thread.read', input, thread),
      'thread.read-state': async (input: unknown) =>
        checked('thread.read-state', input, {
          scope: 'window',
          readItemIds: [],
          unreadItemIds: [],
        }),
      'thread.mark-read': async (input: unknown) =>
        checked('thread.mark-read', input, { scope: 'window', acknowledgedItemIds: [] }),
      'attention.list': async (input: unknown) => checked('attention.list', input, { items: [] }),
      'thread.dashboard': async (input: unknown) =>
        checked('thread.dashboard', input, options.dashboard ?? dashboard()),
      'thread.items': async (input: unknown) =>
        checked('thread.items', input, { items: [request], nextCursor: null }),
      'thread.timeline': async (input: unknown) => {
        OPERATION_REGISTRY['thread.timeline'].inputSchema.parse(input);
        const read = input as Record<string, unknown>;
        reads.push(read);
        const result =
          typeof read.cursor === 'string'
            ? options.pages?.[read.cursor]
            : read.view === 'items'
              ? (options.currentItems ?? page([], [], 'items'))
              : options.runs;
        if (!result) throw new Error('Unexpected timeline page request.');
        return checked('thread.timeline', input, result);
      },
    },
  } as unknown as CoreClient;
  return { client, reads };
}

const clients: QueryClient[] = [];
export function renderStream(
  client: CoreClient,
  children: ReactNode = <ThreadStream workspaceId={WS} threadId={THREAD} />
) {
  const cache = queryOwner();
  clients.push(cache);
  return render(
    <Harness api={client} cache={cache} entry="/">
      {children}
    </Harness>
  );
}

const originalObserver = globalThis.IntersectionObserver;
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  globalThis.IntersectionObserver = class {
    readonly root = null;
    readonly rootMargin = '';
    readonly scrollMargin = '';
    readonly thresholds = [];
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  };
});
afterEach(() => {
  for (const client of clients.splice(0)) client.clear();
  if (originalObserver) globalThis.IntersectionObserver = originalObserver;
  else Reflect.deleteProperty(globalThis, 'IntersectionObserver');
});
