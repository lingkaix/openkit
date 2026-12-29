import type { HumanAttentionSource } from '@openkit/app-api-schemas';
import { describe, expect, it } from 'vitest';
import { lintTimelineNotices, timelineNotices } from './notices';
import {
  hrefOf,
  type ObjectRef,
  type ResolveFacts,
  referenceTitle,
  resolve,
  versionFactKey,
} from './resolve';

const WS = 'ws_1';
const THREAD = 'th_1';
const TURN = 'tu_1';

function threads(present: boolean, activity: 'chat' | 'task' | 'goal' = 'task'): ResolveFacts {
  const map = new Map<
    string,
    { activity: 'chat' | 'task' | 'goal' | 'unknown'; name: string | null }
  >();
  if (present) map.set(THREAD, { activity, name: 'Launch notes' });
  return { threads: map };
}

function source(value: Record<string, unknown>): HumanAttentionSource {
  return value as HumanAttentionSource;
}

describe('timeline object resolver', () => {
  it('lints the reference sentences', () => {
    expect(lintTimelineNotices()).toEqual([]);
  });

  it('resolves every kind or returns an unavailable reason', () => {
    const facts: ResolveFacts = {
      threads: new Map([[THREAD, { activity: 'task', name: 'Launch notes' }]]),
      versions: new Map([[versionFactKey('art_1', 3), { available: true }]]),
    };
    const refs: ObjectRef[] = [
      { kind: 'thread', workspaceId: WS, threadId: THREAD, turnId: TURN },
      { kind: 'artifact', workspaceId: WS, artifactId: 'art_1', version: 3 },
      { kind: 'audit', workspaceId: WS, scope: { turnId: TURN } },
      { kind: 'audit', workspaceId: WS, scope: { capabilityCallId: 'call_1' } },
      { kind: 'audit', workspaceId: WS, scope: { itemId: 'it_1' } },
      {
        kind: 'attention',
        workspaceId: WS,
        rowId: 'row_1',
        source: source({
          type: 'approval',
          approvalRequestId: 'ap_1',
          workspaceId: WS,
          threadId: THREAD,
          turnId: TURN,
        }),
      },
      { kind: 'knowledge', workspaceId: WS, pageId: 'page_1', revision: 'rev_1' },
      { kind: 'material', workspaceId: WS, threadId: THREAD, materialId: 'mat_1' },
      { kind: 'connection', workspaceId: WS, connectionRef: 'github' },
      { kind: 'gateway', logicalModelId: 'model_1' },
      { kind: 'environment', workspaceId: WS, threadId: THREAD, turnId: TURN },
      { kind: 'decision', workspaceId: WS, decisionId: 'pd_1' },
      { kind: 'goal-card', workspaceId: WS, threadId: THREAD, cardId: 'card_1' },
    ];
    for (const ref of refs) {
      const result = resolve(ref, facts);
      if ('unavailable' in result) expect(result.unavailable.length).toBeGreaterThan(0);
      else expect(result.path.startsWith('/')).toBe(true);
    }
  });

  it('opens a message on its item and a request through its timeline anchor', () => {
    const message = resolve(
      {
        kind: 'thread',
        workspaceId: WS,
        threadId: THREAD,
        turnId: TURN,
        itemId: 'it_1',
      },
      threads(true)
    );
    expect(hrefOf(message)).toContain('item=it_1');
    expect(hrefOf(message)).toContain('turn=tu_1');

    const approval = resolve(
      {
        kind: 'thread',
        workspaceId: WS,
        threadId: THREAD,
        turnId: TURN,
        itemId: 'it_1',
        request: { kind: 'approval-request', approvalRequestId: 'apr_1' },
      },
      threads(true)
    );
    expect(approval).toMatchObject({
      path: `/w/${WS}/t/${THREAD}`,
      focus: null,
      notice: null,
    });
    expect(hrefOf(approval)).toContain('approvalRequest=apr_1');
    expect(hrefOf(approval)).not.toContain('item=');
    expect(hrefOf(approval)).not.toContain('turn=');

    const request = resolve(
      {
        kind: 'thread',
        workspaceId: WS,
        threadId: THREAD,
        turnId: TURN,
        request: { kind: 'user-input-request', userInputRequestId: 'uir_1' },
      },
      threads(true)
    );
    expect(request).toMatchObject({
      focus: null,
      notice: null,
    });
    expect(hrefOf(request)).toContain('userInputRequest=uir_1');
    expect(hrefOf(request)).not.toContain('item=');
  });

  it('shows no title when the viewer cannot open the source', () => {
    const result = resolve(
      { kind: 'thread', workspaceId: WS, threadId: THREAD, turnId: TURN },
      threads(false)
    );
    expect(result).toEqual({ unavailable: timelineNotices.sourceNotAvailable });
    expect(referenceTitle(result, 'Launch notes')).toBeNull();
    expect(hrefOf(result)).toBeNull();
    expect(JSON.stringify(result)).not.toContain('Launch notes');
  });

  it('does not deny a thread when the audience read was not supplied', () => {
    const result = resolve({ kind: 'thread', workspaceId: WS, threadId: THREAD, turnId: TURN });
    expect(hrefOf(result)).toBe(`/w/${WS}/t/${THREAD}?turn=${TURN}&turnId=${TURN}`);
  });

  it('pins an exact artifact version and never substitutes another', () => {
    const pinned = resolve(
      { kind: 'artifact', workspaceId: WS, artifactId: 'art_1', version: 3 },
      { versions: new Map([[versionFactKey('art_1', 3), { available: true }]]) }
    );
    expect(hrefOf(pinned)).toBe(`/artifacts?workspaceId=${WS}&artifact=art_1&version=3`);
    expect(pinned).toMatchObject({ focus: 'version-3' });
    const missing = resolve(
      { kind: 'artifact', workspaceId: WS, artifactId: 'art_1', version: 3 },
      {
        versions: new Map([
          [versionFactKey('art_1', 3), { available: false }],
          [versionFactKey('art_1', 4), { available: true }],
        ]),
      }
    );
    expect(missing).toMatchObject({
      unavailable: 'Version 3 unavailable',
      fallback: { label: timelineNotices.openVersionList },
    });
    expect(hrefOf(missing)).toBe(`/artifacts?workspaceId=${WS}&artifact=art_1`);
    expect(hrefOf(missing)).not.toContain('version=');
  });

  it('opens usage and audit filtered by the run, call, or item', () => {
    expect(hrefOf(resolve({ kind: 'audit', workspaceId: WS, scope: { turnId: TURN } }))).toBe(
      `/workspace/usage?turnId=${TURN}`
    );
    expect(
      hrefOf(resolve({ kind: 'audit', workspaceId: WS, scope: { capabilityCallId: 'call_1' } }))
    ).toBe('/workspace/usage?capabilityCallId=call_1');
    expect(hrefOf(resolve({ kind: 'audit', workspaceId: WS, scope: { itemId: 'it_1' } }))).toBe(
      '/workspace/usage?itemId=it_1'
    );
    const opened = resolve({ kind: 'audit', workspaceId: WS, scope: { turnId: TURN } });
    expect('notice' in opened && opened.notice).toBeNull();
  });

  it('resolves an attention row from its own source', () => {
    const review = resolve(
      {
        kind: 'attention',
        workspaceId: WS,
        rowId: 'artifact-review:rev',
        source: source({
          type: 'artifact_review',
          reviewId: 'rev',
          artifactId: 'art_1',
          artifactVersion: 3,
          workspaceId: WS,
          threadId: THREAD,
          turnId: TURN,
        }),
      },
      threads(true)
    );
    expect(hrefOf(review)).toBe(`/w/${WS}/t/${THREAD}/artifacts/art_1?review=rev&version=3`);
    expect(review).toMatchObject({ focus: 'review-rev' });
    const recovery = resolve({
      kind: 'attention',
      workspaceId: WS,
      rowId: 'workspace_recovery:1',
      source: source({
        type: 'workspace_recovery',
        workspaceId: WS,
        reconciliationRecordId: 'wrr_1',
        triggerReason: 'restart',
        stateAfter: 'requires-human',
        affectedRecordIds: ['rec_1'],
        evidenceBundleIds: ['ev_1'],
        requiredHumanDecision: null,
      }),
    });
    expect(hrefOf(recovery)).toBe('/workspace-changes?workspace=ws_1&recovery=wrr_1');
    expect(recovery).toMatchObject({ focus: 'recovery-wrr_1', notice: null });
    const knowledge = resolve({
      kind: 'attention',
      workspaceId: WS,
      rowId: 'knowledge:1',
      source: source({
        type: 'knowledge',
        ownerScope: { kind: 'workspace', workspaceId: WS },
        workspaceId: WS,
      }),
    });
    expect(knowledge).toMatchObject({
      path: '/knowledge',
      notice: timelineNotices.opensKnowledge,
    });
    const denied = resolve(
      {
        kind: 'attention',
        workspaceId: WS,
        rowId: 'approval:1',
        threadId: THREAD,
        turnId: TURN,
        source: source({
          type: 'approval',
          approvalRequestId: 'ap_1',
          workspaceId: WS,
          threadId: THREAD,
          turnId: TURN,
        }),
      },
      threads(false)
    );
    expect(denied).toEqual({ unavailable: timelineNotices.sourceNotAvailable });
    expect(hrefOf(denied)).toBeNull();
    expect(referenceTitle(denied, 'Secret thread')).toBeNull();
  });

  it('opens the environment of a run beside its Thread, and only for a Thread that can be read', () => {
    const ref: ObjectRef = {
      kind: 'environment',
      workspaceId: WS,
      threadId: THREAD,
      turnId: TURN,
    };
    expect(hrefOf(resolve(ref))).toBe('/w/ws_1/t/th_1/runs/tu_1/environment');
    expect(resolve(ref, threads(false))).toEqual({
      unavailable: timelineNotices.sourceNotAvailable,
    });
  });

  it('opens the page of one permission decision', () => {
    expect(hrefOf(resolve({ kind: 'decision', workspaceId: WS, decisionId: 'pd_1' }))).toBe(
      '/w/ws_1/decisions/pd_1'
    );
  });

  it('degrades extended surfaces without a dead link', () => {
    expect(resolve({ kind: 'connection', workspaceId: WS, connectionRef: 'github' })).toEqual({
      unavailable: timelineNotices.connectionUnavailable,
    });
    expect(
      hrefOf(resolve({ kind: 'connection', workspaceId: WS, connectionRef: 'github' }))
    ).toBeNull();
    expect(resolve({ kind: 'gateway', logicalModelId: 'model_1' })).toMatchObject({
      path: '/settings/gateway',
      search: 'model=model_1',
      focus: 'gateway-model-model_1',
      notice: null,
    });
    expect(hrefOf(resolve({ kind: 'gateway', logicalModelId: 'model_1' }))).toBe(
      '/settings/gateway?model=model_1'
    );
    expect(resolve({ kind: 'gateway' })).toMatchObject({
      path: '/settings/gateway',
      search: '',
      notice: null,
    });
    expect(
      resolve({ kind: 'knowledge', workspaceId: WS, pageId: 'page_1', revision: '9' })
    ).toMatchObject({
      path: '/knowledge',
      search: `workspace=${WS}&revision=9`,
      focus: null,
      notice: null,
    });
    expect(
      hrefOf(resolve({ kind: 'knowledge', workspaceId: WS, pageId: 'page_1', revision: '9' }))
    ).toBe(`/knowledge?workspace=${WS}&revision=9`);
  });

  it('opens a material and a goal card on the minimal anchors', () => {
    expect(
      hrefOf(
        resolve(
          { kind: 'material', workspaceId: WS, threadId: THREAD, materialId: 'mat_1' },
          threads(true)
        )
      )
    ).toBe(`/materials/${WS}/${THREAD}/mat_1`);
    const card = resolve(
      { kind: 'goal-card', workspaceId: WS, threadId: THREAD, cardId: 'card_1' },
      threads(true, 'goal')
    );
    expect(card).toMatchObject({
      path: `/w/${WS}/t/${THREAD}`,
      search: 'card=card_1',
      focus: 'goal-card-card_1',
    });
  });

  it('routes Knowledge attention sources by ownerScope without sending non-Workspace scopes to /knowledge', () => {
    const base = {
      type: 'knowledge',
      workspaceId: WS,
      knowledgeProposalId: 'kp_1',
      status: 'pending',
    };
    expect(
      resolve({
        kind: 'attention',
        workspaceId: WS,
        rowId: 'knowledge-proposal:kp_1',
        source: source({ ...base, ownerScope: { kind: 'workspace', workspaceId: WS } }),
      })
    ).toMatchObject({ path: '/knowledge', notice: timelineNotices.opensKnowledge });
    expect(
      resolve({
        kind: 'attention',
        workspaceId: WS,
        rowId: 'memory-proposal:kp_2',
        source: source({ ...base, ownerScope: { kind: 'user', userId: 'usr_1' } }),
      })
    ).toMatchObject({ path: '/', notice: null });
    expect(
      resolve({
        kind: 'attention',
        workspaceId: WS,
        rowId: 'server-knowledge-proposal:kp_3',
        source: source({ ...base, ownerScope: { kind: 'server' } }),
      })
    ).toMatchObject({ path: '/', notice: null });
    expect(
      resolve({
        kind: 'attention',
        workspaceId: WS,
        rowId: 'future-proposal:kp_4',
        source: source({ ...base, ownerScope: { kind: 'future' } }),
      })
    ).toEqual({ unavailable: timelineNotices.noDestination });
  });
});
