import {
  AuthSignOutResponseSchema,
  OPERATION_DEFINITIONS,
  type OperationId,
  operationHttpPath,
  ThreadDashboardResponseSchema,
  ThreadTimelineResponseSchema,
} from '@openkit/app-api-schemas';
import { type CoreClient, createCoreClient } from '@openkit/core-client';
import {
  ApiErrorSchema,
  PROTOCOL_VERSION,
  ProductTurnSchema,
  ThreadSchema,
} from '@openkit/protocol';
import type { QueryClient } from '@tanstack/react-query';
import { cleanup, render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, vi } from 'vitest';
import { ThreadStream } from '../../ThreadStream';
import { clearDashboardClockSamples } from '../clock-offset';
import { Harness, queryOwner } from './tw57fix';

// Conversation Timeline U5 / TWPC1-FIX: one clock domain per subtraction.
// Real SDK, hooks and renderer; only HTTP, browser APIs and the wall clock are doubled.
export const WS = 'ws_00000000-0000-7000-8000-0000000000c1';
export const THREAD = 'th_00000000-0000-7000-8000-0000000000c1';
export const TURN = 'tu_00000000-0000-7000-8000-0000000000c1';
export const ITEM = 'it_00000000-0000-7000-8000-0000000000c1';
const VIEWER = 'usr_00000000-0000-7000-8000-0000000000c1';
export const SERVER = Date.parse('2026-11-13T03:00:00.000Z');
export const MINUTE = 60 * 1000;
const owner = { kind: 'workspace' as const, workspaceId: WS };

const timeline = ThreadTimelineResponseSchema.parse({
  workspaceId: WS,
  threadId: THREAD,
  view: 'runs',
  runs: [],
  items: [],
  beforeCursor: null,
  afterCursor: null,
  itemWindow: null,
  anchor: null,
  catchUpAnchor: null,
  earlierUnread: null,
  digest: { lines: [], coverage: 'complete' },
  restrictedReferences: false,
});

function dashboard(serverTime: string | null) {
  const started = new Date(SERVER - 40 * MINUTE).toISOString();
  return ThreadDashboardResponseSchema.parse({
    ...(serverTime ? { serverTime } : {}),
    viewerUserId: VIEWER,
    participants: [],
    thread: ThreadSchema.parse({
      id: THREAD,
      owner,
      name: 'Clock',
      preview: 'Clock',
      status: 'active',
      entryPath: 'conversation',
      visibility: 'workspace',
      createdAt: started,
      updatedAt: started,
    }),
    turns: [
      ProductTurnSchema.parse({
        id: TURN,
        owner,
        threadId: THREAD,
        triggerActor: { kind: 'user', id: VIEWER },
        items: [],
        error: null,
        configVersion: null,
        startedAt: started,
        completedAt: null,
        durationMs: null,
        status: 'running',
      }),
    ],
    now: {
      turnId: TURN,
      status: 'running',
      step: {
        itemId: ITEM,
        kind: 'command-execution',
        title: null,
        startedAt: started,
      },
      lastEventAt: started,
      stepsReportedLive: true,
    },
    artifacts: [],
    workStatus: {
      selectedAgentId: null,
      activeTurnStatus: 'running',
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

export const transportErrors: string[] = [];
const caches: QueryClient[] = [];
export const io = { failTimeline: false, run: false, dashboardReads: 0 };
function runPage() {
  return ThreadTimelineResponseSchema.parse({
    ...timeline,
    runs: [
      {
        id: TURN,
        admissionOrder: 1,
        status: 'running',
        triggerActor: { kind: 'user', id: VIEWER },
        agentId: null,
        triggerSource: null,
        startedAt: new Date(SERVER - 40 * MINUTE).toISOString(),
        completedAt: null,
        durationMs: null,
        error: null,
        long: true,
        narrative: [],
        plan: null,
        noteItemIds: [],
        finalItemId: null,
        narrativeCursor: null,
        statistics: {
          steps: 1,
          failedStepCount: 0,
          failedCommandCount: 0,
          filesChanged: 0,
          messages: 0,
          itemCounts: { 'command-execution': 1 },
          coverage: 'complete',
        },
        interruptedBy: { visibility: 'available', actor: null },
        restrictedReferences: false,
      },
    ],
  });
}
function client(samples: readonly (string | null)[], attention: () => unknown): CoreClient {
  let call = 0;
  const fetch: typeof globalThis.fetch = async (resource, init) => {
    const url = new URL(
      typeof resource === 'string' || resource instanceof URL ? String(resource) : resource.url
    );
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    try {
      if (url.pathname === '/api/meta')
        return json({ protocolVersion: PROTOCOL_VERSION, capabilities: [], eventFamilies: [] });
      if (url.pathname === '/api/auth/sign-out')
        return json(AuthSignOutResponseSchema.parse({ success: true }));
      if (url.pathname === `/api/workspaces/${WS}/threads/${THREAD}/events`) {
        let closed = false;
        return new Response(
          new ReadableStream({
            start(controller) {
              const close = () => {
                if (!closed) {
                  closed = true;
                  controller.close();
                }
              };
              if (init?.signal?.aborted) close();
              else init?.signal?.addEventListener('abort', close, { once: true });
            },
            cancel() {
              closed = true;
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } }
        );
      }
      const name = (Object.keys(OPERATION_DEFINITIONS) as OperationId[]).find(
        (op) => operationHttpPath(op) === url.pathname
      )!;
      const def = OPERATION_DEFINITIONS[name];
      if (!def) throw new Error('Unexpected HTTP path: ' + url.pathname);
      def.inputSchema.parse(JSON.parse(String(init?.body)));
      if (name === 'thread.timeline' && io.failTimeline)
        return json(
          ApiErrorSchema.parse({
            protocolVersion: PROTOCOL_VERSION,
            code: 'recovery_required',
            message: 'The timeline source is unavailable.',
          }),
          503
        );
      let body: unknown;
      if (name === 'thread.dashboard') {
        io.dashboardReads += 1;
        body = dashboard(samples[Math.min(call++, samples.length - 1)] ?? null);
      } else if (name === 'thread.timeline') body = io.run ? runPage() : timeline;
      else if (name === 'thread.items') body = { items: [], nextCursor: null };
      else if (name === 'thread.read-state')
        body = { scope: 'window', readItemIds: [], unreadItemIds: [] };
      else if (name === 'conversation.navigation') body = { items: [], nextCursor: null };
      else if (name === 'attention.list') body = attention();
      else if (name === 'conversation.targets')
        body = { workspaceId: WS, threadId: THREAD, targets: [], defaultTargetRef: null };
      else throw new Error('Unexpected operation: ' + name);
      return json(def.outputSchema.parse(body));
    } catch (error) {
      transportErrors.push(String(error));
      throw error;
    }
  };
  return createCoreClient({ baseUrl: 'http://openkit.invalid', fetch });
}

export function renderStream(
  samples: readonly (string | null)[],
  children?: ReactNode,
  attention: () => unknown = () => ({ items: [] })
) {
  const queryClient = queryOwner();
  caches.push(queryClient);
  const view = render(
    <Harness api={client(samples, attention)} cache={queryClient} entry="/">
      {children ?? <ThreadStream workspaceId={WS} threadId={THREAD} />}
    </Harness>
  );
  return { queryClient, ...view };
}

beforeEach(() => {
  io.failTimeline = false;
  io.run = false;
  io.dashboardReads = 0;
  clearDashboardClockSamples();
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    }
  );
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('min-width: 800'),
    media: query,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => true,
  }));
});

afterEach(() => {
  cleanup();
  for (const cache of caches.splice(0)) cache.clear();
  clearDashboardClockSamples();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
