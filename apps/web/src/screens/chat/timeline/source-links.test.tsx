import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { ProductTurnSchema } from '@openkit/protocol';
import type { QueryClient } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { Link, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAccountMutation } from '../../account/session';
import { ArtifactReference } from '../../artifacts/ArtifactReference';
import { ArtifactsScreen } from '../../artifacts/ArtifactsScreen';
import { ArtifactReviewScreen } from '../../goal/ArtifactReviewScreen';
import { AuditEventRow } from '../../settings/AuditRows';
import { useWorkspaceStore } from '../../workspace-store';
import { chatKeys } from '../data';
import { client, Harness, queryOwner, THREAD, TURN, USER, WS } from './__fixtures__/tw57fix';
import { useThreadAudience } from './audience';
import { BackLink } from './BackLink';
import { hrefOf, resolve } from './resolve';
import { tw8Client, tw8Fixture } from './tw8-verify-fixture';

/*
 * A link to the source of something opens exactly what it names, and shows only what the person may
 * see now. No hook and no renderer is replaced, only the answers of Core.
 */

const RUN_START = '2026-11-08T10:02:00.000Z';
const OTHER_TIME = '2026-11-08T11:11:00.000Z';
const caches: QueryClient[] = [];

beforeEach(() => {
  localStorage.clear();
  useWorkspaceStore.setState({ currentWorkspaceId: null, selectionUserKey: null });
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
  useWorkspaceStore.setState({ currentWorkspaceId: null, selectionUserKey: null });
  vi.unstubAllGlobals();
});

/** A real query owner shared across account and read hooks, not a cached-result double. */
function cacheOwner() {
  const cache = queryOwner();
  caches.push(cache);
  return cache;
}

function mount(api: CoreClient, ui: ReactNode) {
  const cache = cacheOwner();
  render(
    <Harness api={api} cache={cache} entry="/source">
      {ui}
    </Harness>
  );
  return cache;
}

/** Complete outward Turn metadata at the external read boundary. */
function recordedTurn() {
  return ProductTurnSchema.parse({
    id: TURN,
    owner: { kind: 'workspace', workspaceId: WS },
    threadId: THREAD,
    triggerActor: { kind: 'user', id: USER },
    status: 'completed',
    items: [],
    error: null,
    configVersion: null,
    startedAt: RUN_START,
    completedAt: OTHER_TIME,
    durationMs: null,
  });
}

function Clock() {
  return (
    <BackLink
      workspaceId={WS}
      threadId={THREAD}
      turnId={TURN}
      recordedAt={OTHER_TIME}
      audience={{ status: 'open', name: 'Launch notes', activity: 'chat' }}
    />
  );
}

/** The real account mutation owns cancellation and account-generation changes. */
function ChangeAccount() {
  const mutation = useAccountMutation();
  return (
    <>
      <button
        type="button"
        onClick={() => mutation.mutate({ operation: 'signIn', email: '', password: '', name: '' })}
      >
        Change account
      </button>
      {mutation.isSuccess ? <p>Account changed</p> : null}
    </>
  );
}

function Source({ f }: { f: ReturnType<typeof tw8Fixture> }) {
  const audience = useThreadAudience([f.workspaceId]).sourceFor(f.threadId);
  return (
    <>
      <output aria-label="Source admission">{audience.status}</output>
      <BackLink workspaceId={f.workspaceId} threadId={f.threadId} audience={audience} />
    </>
  );
}
describe('a link to a source', () => {
  it('timeline View content opens the exact retained output, not its newer head', async () => {
    const f = tw8Fixture();
    mount(
      tw8Client(f),
      <Routes>
        <Route path="/source" element={<ArtifactReference item={f.reference()} />} />
        <Route path="/artifacts" element={<ArtifactsScreen />} />
      </Routes>
    );
    await userEvent.setup().click(screen.getByText('View content'));
    expect(await screen.findByText('Exact retained output version one')).toBeVisible();
    expect(screen.queryByText('Current head output version three')).not.toBeInTheDocument();
  });

  it('an unretained output offers the separately labeled version list, never the head as evidence', async () => {
    const f = tw8Fixture();
    mount(
      tw8Client(f, {
        'artifact.version-read': async () => {
          throw new ApiCallError(404, 'Exact version unavailable.', { code: 'not_found' });
        },
      }),
      <Routes>
        <Route path="/source" element={<ArtifactReference item={f.reference()} />} />
        <Route path="/artifacts" element={<ArtifactsScreen />} />
      </Routes>
    );
    await userEvent.setup().click(screen.getByText('View content'));
    expect(await screen.findByText('Version 1 unavailable')).toBeVisible();
    const fallback = screen.getByRole('link', { name: "Open the output's version list" });
    expect(fallback).toBeVisible();
    expect(fallback.getAttribute('href')).not.toMatch(/(?:\?|&)version=1(?:&|$)/);
    expect(screen.queryByText('Current head output version three')).not.toBeInTheDocument();
  });

  it('the resolver-to-review journey opens the addressed review and exact version, not pending/latest', async () => {
    const f = tw8Fixture();
    const destination = resolve(
      {
        kind: 'attention',
        workspaceId: f.workspaceId,
        rowId: `artifact-review:${f.oldReview.reviewId}`,
        source: {
          type: 'artifact_review',
          workspaceId: f.workspaceId,
          threadId: f.threadId,
          turnId: f.turnId,
          artifactId: f.artifactId,
          artifactVersion: 1,
          reviewId: f.oldReview.reviewId,
        },
      },
      {
        threads: new Map([[f.threadId, { activity: 'goal', name: f.thread.name }]]),
        versions: new Map([[`${f.artifactId}:1`, { available: true }]]),
      }
    );
    const href = hrefOf(destination);
    if (!href) throw new Error('Readable review has no destination.');
    mount(
      tw8Client(f),
      <Routes>
        <Route path="/source" element={<Link to={href}>Open addressed review</Link>} />
        <Route
          path="/w/:workspaceId/t/:threadId/artifacts/:artifactId"
          element={<ArtifactReviewScreen />}
        />
      </Routes>
    );
    await userEvent.setup().click(screen.getByRole('link', { name: 'Open addressed review' }));
    expect(await screen.findByText('Review version 1')).toBeVisible();
    expect(screen.getByText('Exact earlier review evidence')).toBeVisible();
    expect(await screen.findByText('Exact retained output version one')).toBeVisible();
    expect(screen.queryByText('Review version 3')).not.toBeInTheDocument();
  });
});

describe('a link back to a Thread', () => {
  it('a 403 audience refetch cannot reuse a cached open audience or title', async () => {
    const f = tw8Fixture();
    let denied = false;
    const query = mount(
      tw8Client(f, {
        'conversation.navigation': async () => {
          if (denied)
            throw new ApiCallError(403, 'Source admission denied.', {
              code: 'workspace_access_denied',
            });
          return f.navigation();
        },
      }),
      <Source f={f} />
    );
    await screen.findByRole('link', { name: 'From: Launch notes' });
    denied = true;
    await act(async () => {
      await query.refetchQueries({ queryKey: chatKeys.navigation(f.workspaceId) });
    });
    await waitFor(() => {
      expect(screen.getByLabelText('Source admission')).not.toHaveTextContent('open');
      expect(screen.queryByRole('link', { name: /Launch notes/ })).not.toBeInTheDocument();
      expect(screen.queryByText(/Launch notes/)).not.toBeInTheDocument();
    });
  });

  it('hides a previously read run clock when its exact turn.read becomes denied', async () => {
    const cache = cacheOwner();
    let denied = false;
    const read = vi.fn(async () => {
      if (denied)
        throw new ApiCallError(403, 'Source is no longer admitted.', {
          code: 'workspace_access_denied',
        });
      return recordedTurn();
    });
    render(
      <Harness api={client({ 'turn.read': read })} cache={cache}>
        <Clock />
      </Harness>
    );
    expect(await screen.findByRole('link', { name: /run at/ })).toBeVisible();
    expect(read).toHaveBeenCalledWith({ workspaceId: WS, threadId: THREAD, turnId: TURN });
    denied = true;
    await act(async () => {
      await cache.refetchQueries({ type: 'active' });
    });
    expect(read).toHaveBeenCalledTimes(2);
    // Conversation Timeline: a failed current source admission cannot retain its old disclosure.
    expect(
      screen.queryAllByText(/run at/),
      'Denied turn.read must remove its previously admitted clock'
    ).toHaveLength(0);
  });

  it('an account transition cannot disclose a previous viewer cached run clock', async () => {
    const cache = cacheOwner();
    // The same retained-cache control as the frozen account-isolation oracle: expiry is not admission.
    cache.setDefaultOptions({ queries: { retry: false, staleTime: Infinity } });
    let changed = false;
    const read = vi.fn(async () => {
      if (changed)
        throw new ApiCallError(403, 'The new viewer cannot read this source.', {
          code: 'workspace_access_denied',
        });
      return recordedTurn();
    });
    const api = client({ 'turn.read': read });
    const tree = (show: boolean) => (
      <Harness api={api} cache={cache}>
        <ChangeAccount />
        {show ? <Clock /> : null}
      </Harness>
    );
    const view = render(tree(true));
    expect(await screen.findByRole('link', { name: /run at/ })).toBeVisible();
    view.rerender(tree(false));
    changed = true;
    await userEvent.click(screen.getByRole('button', { name: 'Change account' }));
    await screen.findByText('Account changed');
    view.rerender(tree(true));
    // The real mutation must invalidate every account-owned read, including this new namespace.
    expect(
      screen.queryAllByText(/run at/),
      'A new account must not inherit the previous viewer run-start cache'
    ).toHaveLength(0);
  });

  it('an audit record time is not presented as the run start on its back-link', () => {
    const f = tw8Fixture();
    mount(
      tw8Client(f),
      <AuditEventRow
        event={{
          id: 'audit-record',
          category: 'artifact',
          action: 'artifact.version-commit',
          outcome: 'succeeded',
          summary: 'Saved an output during a long run',
          actor: null,
          workspaceId: f.workspaceId,
          threadId: f.threadId,
          turnId: f.turnId,
          requestId: null,
          recordedAt: f.at,
        }}
        audience={{ status: 'open', name: f.thread.name, activity: 'chat' }}
      />
    );
    const source = screen.getByRole('link', { name: /^From:/ });
    expect(source).toHaveTextContent('From: Launch notes');
    expect(source).not.toHaveTextContent('run at');
  });
});
