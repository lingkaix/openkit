import { selectReviewedWriteReadSet } from '@openkit/app-api-schemas';
import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { describe, expect, it, vi } from 'vitest';
import {
  type ConfigApplyResult,
  type ConfigBundleApplyResult,
  type ConfigEntityKey,
  type ConfigProviderKeyBinding,
  type ConfigReadResult,
  type ConfigReadSet,
  configKeyId,
  configSourceFromRead,
  type FrozenSettingsChange,
  INITIAL_SETTINGS_CHANGE_STATE,
  nextCommittedConfigSource,
  type SettingsChangeEvent,
  type SettingsChangeState,
  SettingsChangeStore,
  serverConfigKey,
  transitionSettingsChange,
  UnfinishedSettingsChangeError,
} from './config-draft';

const GEN_1 = `sha256:${'f'.repeat(64)}`;
const REV_1 = `sha256:${'1'.repeat(64)}`;
const REV_2 = `sha256:${'2'.repeat(64)}`;
const REV_3 = `sha256:${'3'.repeat(64)}`;
const REV_REMOVED = `sha256:${'9'.repeat(64)}`;
const SECRET_REF = 'vault://vault_019f0000-0000-7000-8000-000000000001';
const TEST_KEY = ['sk', 'test-owner-secret-value'].join('-');
const OTHER_TEST_KEY = ['sk', 'different-test-key'].join('-');

function makeRead(
  key: ConfigEntityKey,
  revisionId: string | null,
  document: Record<string, unknown> | null,
  options?: {
    removed?: boolean;
    targetGeneration?: string;
    providerKeyBinding?: ConfigProviderKeyBinding;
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
    ...(options?.providerKeyBinding ? { providerKeyBinding: options.providerKeyBinding } : {}),
  };
}

function makeApply(
  key: ConfigEntityKey,
  revisionId: string,
  options?: {
    replayed?: boolean;
    removed?: boolean;
    externalErasure?: ConfigApplyResult['externalErasure'];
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
    ...(options?.externalErasure ? { externalErasure: options.externalErasure } : {}),
  };
}

function bundleOperation(
  providerKey: ConfigEntityKey,
  gatewayKey: ConfigEntityKey,
  live: CoreClient['operations']['config.bundle-apply']
) {
  const preview: ConfigBundleApplyResult = {
    dryRun: true,
    scopeKind: 'server',
    ownerId: 'server',
    missingBindings: [],
    reviewDigest: REV_3,
    results: [
      {
        key: providerKey,
        revisionId: null,
        readSet: { expectedRevision: null, targetGeneration: GEN_1, dependencies: [] },
        documentDigest: REV_2,
        horizons: [],
        warnings: [],
      },
      {
        key: gatewayKey,
        revisionId: REV_1,
        readSet: { expectedRevision: REV_1, targetGeneration: GEN_1, dependencies: [] },
        documentDigest: REV_2,
        horizons: [],
        warnings: [],
      },
    ],
  };
  return vi.fn<CoreClient['operations']['config.bundle-apply']>(async (input) =>
    input.dryRun ? preview : live(input)
  );
}

function makeMockClient(overrides?: {
  'config.read'?: CoreClient['operations']['config.read'];
  'config.apply'?: CoreClient['operations']['config.apply'];
  'config.bundle-apply'?: CoreClient['operations']['config.bundle-apply'];
  'vault.provider-api-key-set'?: CoreClient['operations']['vault.provider-api-key-set'];
}): CoreClient {
  return {
    operations: {
      'config.read': overrides?.['config.read'] ?? vi.fn(),
      'config.validate': vi.fn().mockResolvedValue({ valid: true }),
      'config.apply': overrides?.['config.apply'] ?? vi.fn(),
      'config.bundle-apply': overrides?.['config.bundle-apply'] ?? vi.fn(),
      'vault.provider-api-key-set': overrides?.['vault.provider-api-key-set'] ?? vi.fn(),
    },
  } as unknown as CoreClient;
}

const SAMPLE_KEY = serverConfigKey('server.runtime');
const SAMPLE_SOURCE = configSourceFromRead(makeRead(SAMPLE_KEY, REV_1, { schemaVersion: 1 }));
const SAMPLE_FROZEN: FrozenSettingsChange = {
  kind: 'config-write',
  requestId: 'req-1',
  scopeKind: 'server',
  ownerId: 'server',
  entries: [
    {
      key: SAMPLE_KEY,
      remove: false,
      text: '{"schemaVersion":1,"changed":true}\n',
      source: SAMPLE_SOURCE,
    },
  ],
  reason: 'Edit runtime',
  requiresInitialKey: false,
  label: 'Server runtime',
  noticeScope: 'configuration',
};

const KEY_SET_FROZEN: FrozenSettingsChange = {
  kind: 'provider-key-set',
  requestId: null,
  providerId: 'openai',
  expectedSecretRef: SECRET_REF,
  priorBinding: { secretRef: SECRET_REF, state: 'active', materialVersion: 1 },
  targetGeneration: GEN_1,
  expectedRevisionId: REV_1,
  label: 'API key for openai',
  noticeScope: 'gateway',
};

describe('SettingsChangeOwner state transition table (cleanroom-web-settings-write-1228-consensus)', () => {
  const cases: readonly {
    readonly name: string;
    readonly from: SettingsChangeState;
    readonly event: SettingsChangeEvent;
    readonly expectedPhase: SettingsChangeState['phase'];
  }[] = [
    {
      name: 'editing + REVIEW -> reviewed',
      from: INITIAL_SETTINGS_CHANGE_STATE,
      event: { type: 'REVIEW', change: SAMPLE_FROZEN, draftFingerprint: 'v1' },
      expectedPhase: 'reviewed',
    },
    {
      name: 'reviewed + DRAFT_EDITED (changed) -> editing',
      from: { phase: 'reviewed', change: SAMPLE_FROZEN, draftFingerprint: 'v1' },
      event: { type: 'DRAFT_EDITED', draftFingerprint: 'v2' },
      expectedPhase: 'editing',
    },
    {
      name: 'reviewed + DRAFT_EDITED (same) -> reviewed',
      from: { phase: 'reviewed', change: SAMPLE_FROZEN, draftFingerprint: 'v1' },
      event: { type: 'DRAFT_EDITED', draftFingerprint: 'v1' },
      expectedPhase: 'reviewed',
    },
    {
      name: 'reviewed + HEAD_MOVED -> editing',
      from: { phase: 'reviewed', change: SAMPLE_FROZEN, draftFingerprint: 'v1' },
      event: { type: 'HEAD_MOVED' },
      expectedPhase: 'editing',
    },
    {
      name: 'reviewed + SEND_START -> sending',
      from: { phase: 'reviewed', change: SAMPLE_FROZEN, draftFingerprint: 'v1' },
      event: { type: 'SEND_START' },
      expectedPhase: 'sending',
    },
    {
      name: 'sending + DRAFT_EDITED -> stays sending (non-mover)',
      from: { phase: 'sending', change: SAMPLE_FROZEN, attemptCount: 1 },
      event: { type: 'DRAFT_EDITED', draftFingerprint: 'v2' },
      expectedPhase: 'sending',
    },
    {
      name: 'sending + LIST_REFRESH -> stays sending (non-mover)',
      from: { phase: 'sending', change: SAMPLE_FROZEN, attemptCount: 1 },
      event: { type: 'LIST_REFRESH' },
      expectedPhase: 'sending',
    },
    {
      name: 'sending + LATE_READ -> stays sending (non-mover)',
      from: { phase: 'sending', change: SAMPLE_FROZEN, attemptCount: 1 },
      event: { type: 'LATE_READ' },
      expectedPhase: 'sending',
    },
    {
      name: 'sending + UNMOUNT -> stays sending (non-mover)',
      from: { phase: 'sending', change: SAMPLE_FROZEN, attemptCount: 1 },
      event: { type: 'UNMOUNT' },
      expectedPhase: 'sending',
    },
    {
      name: 'sending + SEND_START -> stays sending (double-send guard)',
      from: { phase: 'sending', change: SAMPLE_FROZEN, attemptCount: 1 },
      event: { type: 'SEND_START' },
      expectedPhase: 'sending',
    },
    {
      name: 'sending + REPLY_LOST -> unknown',
      from: { phase: 'sending', change: SAMPLE_FROZEN, attemptCount: 1 },
      event: { type: 'REPLY_LOST' },
      expectedPhase: 'unknown',
    },
    {
      name: 'unknown + DRAFT_EDITED -> stays unknown (non-mover)',
      from: { phase: 'unknown', change: SAMPLE_FROZEN, attemptCount: 1 },
      event: { type: 'DRAFT_EDITED', draftFingerprint: 'v2' },
      expectedPhase: 'unknown',
    },
    {
      name: 'unknown + READ_OBSERVED_WHILE_UNKNOWN -> stays unknown (read never settles)',
      from: { phase: 'unknown', change: SAMPLE_FROZEN, attemptCount: 1 },
      event: { type: 'READ_OBSERVED_WHILE_UNKNOWN', observedSources: [SAMPLE_SOURCE] },
      expectedPhase: 'unknown',
    },
    {
      name: 'unknown + LIST_REFRESH/LATE_READ/UNMOUNT -> stays unknown',
      from: { phase: 'unknown', change: SAMPLE_FROZEN, attemptCount: 1 },
      event: { type: 'UNMOUNT' },
      expectedPhase: 'unknown',
    },
    {
      name: 'unknown + REVIEW -> stays unknown (cannot skip settlement)',
      from: { phase: 'unknown', change: SAMPLE_FROZEN, attemptCount: 1 },
      event: { type: 'REVIEW', change: SAMPLE_FROZEN, draftFingerprint: 'v2' },
      expectedPhase: 'unknown',
    },
    {
      name: 'unknown (config-write) + REPEAT_SEND_START -> sending (same request)',
      from: { phase: 'unknown', change: SAMPLE_FROZEN, attemptCount: 1 },
      event: { type: 'REPEAT_SEND_START' },
      expectedPhase: 'sending',
    },
    {
      name: 'unknown (provider-key-set, no requestId) + REPEAT_SEND_START -> stays unknown',
      from: { phase: 'unknown', change: KEY_SET_FROZEN, attemptCount: 1 },
      event: { type: 'REPEAT_SEND_START' },
      expectedPhase: 'unknown',
    },
    {
      name: 'unknown + LEAVE_UNKNOWN -> editing',
      from: { phase: 'unknown', change: SAMPLE_FROZEN, attemptCount: 1 },
      event: { type: 'LEAVE_UNKNOWN' },
      expectedPhase: 'editing',
    },
    {
      name: 'refused (conflict) + DRAFT_EDITED -> stays refused (text edit cannot clear conflict)',
      from: {
        phase: 'refused',
        change: SAMPLE_FROZEN,
        refusalKind: 'conflict',
        fromRepeat: false,
        error: new ApiCallError(409, 'conflict'),
        message: 'conflict',
      },
      event: { type: 'DRAFT_EDITED', draftFingerprint: 'v2' },
      expectedPhase: 'refused',
    },
    {
      name: 'refused (conflict) + REVIEW before reading current state -> stays refused',
      from: {
        phase: 'refused',
        change: SAMPLE_FROZEN,
        refusalKind: 'conflict',
        fromRepeat: false,
        error: new ApiCallError(409, 'conflict'),
        message: 'conflict',
      },
      event: { type: 'REVIEW', change: SAMPLE_FROZEN, draftFingerprint: 'v2' },
      expectedPhase: 'refused',
    },
    {
      name: 'refused (conflict) + ACCEPT_REVIEWED_STATE before reading current state -> stays refused',
      from: {
        phase: 'refused',
        change: SAMPLE_FROZEN,
        refusalKind: 'conflict',
        fromRepeat: false,
        error: new ApiCallError(409, 'conflict'),
        message: 'conflict',
      },
      event: { type: 'ACCEPT_REVIEWED_STATE' },
      expectedPhase: 'refused',
    },
    {
      name: 'refused (conflict) + CURRENT_STATE_REVIEWED -> stays refused with sources visible',
      from: {
        phase: 'refused',
        change: SAMPLE_FROZEN,
        refusalKind: 'conflict',
        fromRepeat: false,
        error: new ApiCallError(409, 'conflict'),
        message: 'conflict',
      },
      event: { type: 'CURRENT_STATE_REVIEWED', sources: [SAMPLE_SOURCE] },
      expectedPhase: 'refused',
    },
    {
      name: 'refused (denied) + REVIEW before reading current state -> stays refused',
      from: {
        phase: 'refused',
        change: SAMPLE_FROZEN,
        refusalKind: 'denied',
        fromRepeat: false,
        error: new ApiCallError(403, 'denied'),
        message: 'denied',
      },
      event: { type: 'REVIEW', change: SAMPLE_FROZEN, draftFingerprint: 'v2' },
      expectedPhase: 'refused',
    },
    {
      name: 'refused (denied) + ACCEPT_REVIEWED_STATE before reading current state -> stays refused',
      from: {
        phase: 'refused',
        change: SAMPLE_FROZEN,
        refusalKind: 'denied',
        fromRepeat: true,
        error: new ApiCallError(403, 'denied'),
        message: 'denied',
      },
      event: { type: 'ACCEPT_REVIEWED_STATE' },
      expectedPhase: 'refused',
    },
    {
      name: 'refused (conflict, reviewed) + ACCEPT_REVIEWED_STATE -> editing',
      from: {
        phase: 'refused',
        change: SAMPLE_FROZEN,
        refusalKind: 'conflict',
        fromRepeat: false,
        error: new ApiCallError(409, 'conflict'),
        message: 'conflict',
        reviewedCurrentSources: [SAMPLE_SOURCE],
      },
      event: { type: 'ACCEPT_REVIEWED_STATE' },
      expectedPhase: 'editing',
    },
  ];

  it.each(cases)('$name', ({ from, event, expectedPhase }) => {
    const next = transitionSettingsChange(from, event);
    expect(next.phase).toBe(expectedPhase);
  });

  // Web AGENTS.md: repeated input cannot duplicate a pending action.
  it.each(['send', 'repeatUnknown'] as const)(
    'submits the reviewed revision only once while %s is pending',
    async (method) => {
      const store = new SettingsChangeStore();
      const apply = vi.fn().mockResolvedValue(makeApply(SAMPLE_KEY, REV_2));
      const client = makeMockClient({
        'config.apply': apply,
        'config.read': vi
          .fn()
          .mockResolvedValue(makeRead(SAMPLE_KEY, REV_2, { schemaVersion: 1, changed: true })),
      });
      const id = 'edit:runtime';
      store.review(id, SAMPLE_FROZEN, 'v1');
      if (method === 'repeatUnknown') {
        apply.mockRejectedValueOnce(new TypeError('Failed to fetch'));
        expect((await store.send(id, client)).phase).toBe('unknown');
      }
      const first = store[method](id, client);
      const second = store[method](id, client);
      await Promise.allSettled([first, second]);
      expect((await first).phase).toBe('committed');
      expect(apply).toHaveBeenCalledTimes(method === 'send' ? 1 : 2);
      expect(apply.mock.calls[0]![0]).toMatchObject({
        key: SAMPLE_KEY,
        expectedReadSet: { expectedRevision: REV_1, targetGeneration: GEN_1, dependencies: [] },
        text: SAMPLE_FROZEN.entries[0]!.text,
        requestId: expect.any(String),
      });
      if (method === 'repeatUnknown') {
        expect(apply.mock.calls[1]).toEqual(apply.mock.calls[0]);
      }
    }
  );
});

describe('SettingsChangeStore consultant sequences 1–12', () => {
  it('Sequence 1: review A, another admin writes B, send A -> refused without overwrite; text edits do not clear conflict until current state is reviewed', async () => {
    const store = new SettingsChangeStore();
    const apply = vi
      .fn()
      .mockRejectedValueOnce(new ApiCallError(409, 'Expected revision mismatch'));
    const read = vi
      .fn()
      .mockResolvedValue(makeRead(SAMPLE_KEY, REV_2, { schemaVersion: 1, by: 'other-admin' }));
    const client = makeMockClient({ 'config.apply': apply, 'config.read': read });

    store.review(
      'edit:runtime',
      {
        kind: 'config-write',
        scopeKind: 'server',
        ownerId: 'server',
        entries: SAMPLE_FROZEN.entries,
        reason: 'Write A',
        requiresInitialKey: false,
        label: 'Server runtime',
        noticeScope: 'configuration',
      },
      'draft-A'
    );
    const refused = await store.send('edit:runtime', client);
    expect(refused.phase).toBe('refused');
    if (refused.phase === 'refused') expect(refused.refusalKind).toBe('conflict');

    // Editing a label/field does NOT clear the conflict or permit a new review.
    expect(store.notifyDraftEdited('edit:runtime', 'draft-A-space').phase).toBe('refused');
    expect(
      store.review(
        'edit:runtime',
        {
          kind: 'config-write',
          scopeKind: 'server',
          ownerId: 'server',
          entries: SAMPLE_FROZEN.entries,
          reason: 'Bypass attempt',
          requiresInitialKey: false,
          label: 'Server runtime',
          noticeScope: 'configuration',
        },
        'draft-A-space'
      ).phase
    ).toBe('refused');

    const reviewed = await store.reviewCurrentStateForRefusal('edit:runtime', client);
    expect(reviewed.phase).toBe('refused');
    if (reviewed.phase === 'refused') {
      expect(reviewed.reviewedCurrentSources?.[0]?.currentRevisionId).toBe(REV_2);
    }
    expect(store.acceptReviewedState('edit:runtime').phase).toBe('editing');

    // Every server refusal (including 403 denied on a bundle) requires current-state review
    // before a new change can start, so a head change during denial is never bypassed.
    const providerKey = serverConfigKey('provider', 'denied-p');
    const gatewayKey = serverConfigKey('gateway');
    const bundleApply = vi
      .fn()
      .mockRejectedValueOnce(new ApiCallError(403, 'Forbidden'))
      .mockResolvedValueOnce({
        dryRun: false,
        scopeKind: 'server',
        ownerId: 'server',
        missingBindings: [],
        results: [
          {
            key: providerKey,
            revisionId: REV_3,
            documentDigest: REV_3,
            horizons: [],
            warnings: [],
          },
          {
            key: gatewayKey,
            revisionId: REV_3,
            documentDigest: REV_3,
            horizons: [],
            warnings: [],
          },
        ],
      });
    const bundleRead = vi
      .fn()
      .mockImplementation(async ({ key }: { key: ConfigEntityKey }) =>
        key.kind === 'gateway'
          ? makeRead(gatewayKey, REV_3, { schemaVersion: 1, logicalModels: [] })
          : makeRead(providerKey, null, null)
      );
    const bundleClient = makeMockClient({
      'config.bundle-apply': bundleOperation(providerKey, gatewayKey, bundleApply),
      'config.read': bundleRead,
    });
    const bundleInput = {
      kind: 'config-write' as const,
      scopeKind: 'server' as const,
      ownerId: 'server',
      entries: [
        {
          key: providerKey,
          remove: false,
          text: '{"schemaVersion":2,"id":"denied-p"}\n',
          source: configSourceFromRead(makeRead(providerKey, null, null)),
        },
        {
          key: gatewayKey,
          remove: false,
          text: '{"schemaVersion":1,"logicalModels":[]}\n',
          source: configSourceFromRead(makeRead(gatewayKey, REV_1, { schemaVersion: 1 })),
        },
      ],
      reason: 'Create denied bundle',
      requiresInitialKey: false,
      label: 'Create provider denied-p',
      noticeScope: 'gateway' as const,
    };
    const denied = await store.reviewAndSend(
      'provider:create',
      bundleClient,
      bundleInput,
      'denied-v1'
    );
    expect(denied.phase).toBe('refused');
    if (denied.phase === 'refused') expect(denied.refusalKind).toBe('denied');
    // Immediate resubmission after 403 is blocked until current state is reviewed.
    expect(store.review('provider:create', bundleInput, 'denied-v2').phase).toBe('refused');
    expect(store.acceptReviewedState('provider:create').phase).toBe('refused');
    const reviewedAfterDeny = await store.reviewCurrentStateForRefusal(
      'provider:create',
      bundleClient
    );
    expect(reviewedAfterDeny.phase).toBe('refused');
    if (reviewedAfterDeny.phase === 'refused') {
      expect(reviewedAfterDeny.reviewedCurrentSources?.[1]?.currentRevisionId).toBe(REV_3);
    }
    expect(store.review('provider:create', bundleInput, 'denied-v2').phase).toBe('reviewed');

    // A 403 denied repeat after a lost reply cannot prove the original write did not commit
    // (Core checks authority before idempotency lookup); keep the refusal review gate and say
    // the original outcome cannot be confirmed.
    const deniedRepeatStore = new SettingsChangeStore();
    const deniedRepeatApply = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new ApiCallError(403, 'Forbidden'));
    const deniedRepeatRead = vi
      .fn()
      .mockResolvedValueOnce(makeRead(SAMPLE_KEY, REV_2, { schemaVersion: 1 }));
    const deniedRepeatClient = makeMockClient({
      'config.apply': deniedRepeatApply,
      'config.read': deniedRepeatRead,
    });
    const unknownBeforeDeny = await deniedRepeatStore.reviewAndSend(
      'edit:runtime',
      deniedRepeatClient,
      {
        kind: 'config-write',
        scopeKind: 'server',
        ownerId: 'server',
        entries: SAMPLE_FROZEN.entries,
        reason: 'Write A',
        requiresInitialKey: false,
        label: 'Server runtime',
        noticeScope: 'configuration',
      },
      'deny-repeat-v1'
    );
    expect(unknownBeforeDeny.phase).toBe('unknown');
    const refusedRepeat = await deniedRepeatStore.repeatUnknown('edit:runtime', deniedRepeatClient);
    expect(refusedRepeat.phase).toBe('refused');
    if (refusedRepeat.phase === 'refused') {
      expect(refusedRepeat.refusalKind).toBe('denied');
      expect(refusedRepeat.fromRepeat).toBe(true);
    }
    // Refusal review gate stays enforced until current state is reviewed.
    expect(
      deniedRepeatStore.review(
        'edit:runtime',
        {
          kind: 'config-write',
          scopeKind: 'server',
          ownerId: 'server',
          entries: SAMPLE_FROZEN.entries,
          reason: 'Bypass attempt',
          requiresInitialKey: false,
          label: 'Server runtime',
          noticeScope: 'configuration',
        },
        'deny-repeat-v2'
      ).phase
    ).toBe('refused');
    const repeatRefusedNotices = deniedRepeatStore.getNotices('configuration');
    expect(repeatRefusedNotices).toHaveLength(1);
    expect(repeatRefusedNotices[0]?.kind).toBe('repeat-refused');
    if (repeatRefusedNotices[0]?.kind === 'repeat-refused') {
      expect(repeatRefusedNotices[0].message).toMatch(/original outcome cannot be confirmed/i);
      expect(repeatRefusedNotices[0].message).not.toMatch(/was not saved|was not created/i);
    }
  });

  it('Sequence 2 & 3: send, reply lost, read still shows old revision -> still unknown; repeat sends exact same requestId and replays original commit', async () => {
    const store = new SettingsChangeStore();
    const apply = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(makeApply(SAMPLE_KEY, REV_2, { replayed: true }));
    const read = vi
      .fn()
      .mockResolvedValueOnce(makeRead(SAMPLE_KEY, REV_1, { schemaVersion: 1 }))
      .mockResolvedValueOnce(makeRead(SAMPLE_KEY, REV_2, { schemaVersion: 1, changed: true }));
    const client = makeMockClient({ 'config.apply': apply, 'config.read': read });

    const unknown = await store.reviewAndSend(
      'edit:runtime',
      client,
      {
        kind: 'config-write',
        scopeKind: 'server',
        ownerId: 'server',
        entries: SAMPLE_FROZEN.entries,
        reason: 'Edit runtime',
        requiresInitialKey: false,
        label: 'Server runtime',
        noticeScope: 'configuration',
      },
      'v1'
    );
    expect(unknown.phase).toBe('unknown');
    const firstRequestId = apply.mock.calls[0]?.[0]?.requestId;
    expect(firstRequestId).toBeTruthy();

    // Sequence 2: read still showing old head REV_1 NEVER settles unknown or declares failure.
    const observed = await store.observeUnknownRead('edit:runtime', client);
    expect(observed.phase).toBe('unknown');
    if (observed.phase === 'unknown') {
      expect(observed.observedSources?.[0]?.currentRevisionId).toBe(REV_1);
    }

    // Starting a new change for the same changeId or any overlapping target key while unknown is
    // refused with UnfinishedSettingsChangeError rather than returning the other change's state.
    expect(() =>
      store.review(
        'edit:runtime',
        {
          kind: 'config-write',
          scopeKind: 'server',
          ownerId: 'server',
          entries: SAMPLE_FROZEN.entries,
          reason: 'Second attempt on same id',
          requiresInitialKey: false,
          label: 'Server runtime',
          noticeScope: 'configuration',
        },
        'v2'
      )
    ).toThrow(UnfinishedSettingsChangeError);
    expect(() =>
      store.review(
        'other:runtime',
        {
          kind: 'config-write',
          scopeKind: 'server',
          ownerId: 'server',
          entries: SAMPLE_FROZEN.entries,
          reason: 'Competing screen on same target',
          requiresInitialKey: false,
          label: 'Other screen runtime',
          noticeScope: 'configuration',
        },
        'v3'
      )
    ).toThrow(UnfinishedSettingsChangeError);
    expect(store.getState('other:runtime').phase).toBe('editing');

    // Reverse ordering: a bundle reviewed BEFORE an overlapping target enters unknown MUST still
    // be refused immediately before SEND_START, preserving its reviewed state with zero competing
    // bundle writes.
    const providerKey = serverConfigKey('provider', 'p-local');
    const gatewayKey = serverConfigKey('gateway');
    const providerSource = configSourceFromRead(makeRead(providerKey, null, null));
    const gatewaySource = configSourceFromRead(
      makeRead(gatewayKey, REV_1, { schemaVersion: 1, enabled: true, logicalModels: [] })
    );
    const bundleApply = vi.fn();
    const overlappingApply = vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const overlapClient = makeMockClient({
      'config.apply': overlappingApply,
      'config.bundle-apply': bundleApply,
    });
    const reviewedBundle = store.review(
      'provider:create',
      {
        kind: 'config-write',
        scopeKind: 'server',
        ownerId: 'server',
        entries: [
          {
            key: providerKey,
            remove: false,
            text: '{"id":"p-local"}\n',
            source: providerSource,
          },
          {
            key: gatewayKey,
            remove: false,
            text: '{"schemaVersion":1,"enabled":true,"logicalModels":[]}\n',
            source: gatewaySource,
          },
        ],
        reason: 'Create provider p-local with preset replacement',
        requiresInitialKey: false,
        label: 'Create provider p-local',
        noticeScope: 'gateway',
      },
      'bundle-v1'
    );
    expect(reviewedBundle.phase).toBe('reviewed');
    const overlapUnknown = await store.reviewAndSend(
      'guided-setup:profile:p-local',
      overlapClient,
      {
        kind: 'config-write',
        scopeKind: 'server',
        ownerId: 'server',
        entries: [
          {
            key: providerKey,
            remove: false,
            text: '{"id":"p-local","kind":"oauth"}\n',
            source: providerSource,
          },
        ],
        reason: 'Create subscription provider p-local',
        requiresInitialKey: false,
        label: 'Create subscription provider p-local',
        noticeScope: 'gateway',
      },
      'guided-v1'
    );
    expect(overlapUnknown.phase).toBe('unknown');
    await expect(store.send('provider:create', overlapClient)).rejects.toThrow(
      UnfinishedSettingsChangeError
    );
    expect(store.getState('provider:create').phase).toBe('reviewed');
    expect(bundleApply).not.toHaveBeenCalled();

    // Sequence 3: repeating sends the exact same requestId and content and returns replayed commit.
    const committed = await store.repeatUnknown('edit:runtime', client);
    expect(committed.phase).toBe('committed');
    expect(apply).toHaveBeenCalledTimes(2);
    expect(apply.mock.calls[1]?.[0]?.requestId).toBe(firstRequestId);
    expect(apply.mock.calls[1]?.[0]?.text).toBe(apply.mock.calls[0]?.[0]?.text);
    if (committed.phase === 'committed') {
      expect(committed.replayed).toBe(true);
      expect(committed.revisionIds[configKeyId(SAMPLE_KEY)]).toBe(REV_2);
      expect(committed.movedOnSinceCommit).toBe(false);
    }
  });

  it('Sequence 4: save succeeds, then older list/read arrives -> committed state stays intact', async () => {
    const store = new SettingsChangeStore();
    const apply = vi.fn().mockResolvedValueOnce(makeApply(SAMPLE_KEY, REV_2));
    const client = makeMockClient({ 'config.apply': apply });

    const committed = await store.reviewAndSend(
      'edit:runtime',
      client,
      {
        kind: 'config-write',
        scopeKind: 'server',
        ownerId: 'server',
        entries: SAMPLE_FROZEN.entries,
        reason: 'Edit runtime',
        requiresInitialKey: false,
        label: 'Server runtime',
        noticeScope: 'configuration',
      },
      'v1'
    );
    expect(committed.phase).toBe('committed');
    expect(store.dispatch('edit:runtime', { type: 'LIST_REFRESH' }).phase).toBe('committed');
    expect(store.dispatch('edit:runtime', { type: 'LATE_READ' }).phase).toBe('committed');
    const after = store.getState('edit:runtime');
    expect(after.phase).toBe('committed');
    if (after.phase === 'committed') {
      expect(after.revisionIds[configKeyId(SAMPLE_KEY)]).toBe(REV_2);
    }
  });

  it('Sequence 5: review, keep typing -> review drops to editing so stale reviewed bytes cannot send', async () => {
    const store = new SettingsChangeStore();
    const apply = vi.fn();
    const client = makeMockClient({ 'config.apply': apply });

    store.review(
      'edit:runtime',
      {
        kind: 'config-write',
        scopeKind: 'server',
        ownerId: 'server',
        entries: SAMPLE_FROZEN.entries,
        reason: 'Edit runtime',
        requiresInitialKey: false,
        label: 'Server runtime',
        noticeScope: 'configuration',
      },
      'draft-v1'
    );
    expect(store.notifyDraftEdited('edit:runtime', 'draft-v2').phase).toBe('editing');
    const attemptedSend = await store.send('edit:runtime', client);
    expect(attemptedSend.phase).toBe('editing');
    expect(apply).not.toHaveBeenCalled();
  });

  it('Sequence 6: bundled two-key write with one stale key -> atomic config.bundle-apply refused, neither key changes', async () => {
    const store = new SettingsChangeStore();
    const providerKey = serverConfigKey('provider', 'local-1');
    const gatewayKey = serverConfigKey('gateway');
    const bundleApply = vi
      .fn()
      .mockRejectedValueOnce(new ApiCallError(409, 'gateway/default revision mismatch'));
    const operation = bundleOperation(providerKey, gatewayKey, bundleApply);
    const client = makeMockClient({ 'config.bundle-apply': operation });

    const refused = await store.reviewAndSend(
      'provider:create',
      client,
      {
        kind: 'config-write',
        scopeKind: 'server',
        ownerId: 'server',
        entries: [
          {
            key: providerKey,
            remove: false,
            text: '{"schemaVersion":2,"id":"local-1"}\n',
            source: configSourceFromRead(makeRead(providerKey, null, null)),
          },
          {
            key: gatewayKey,
            remove: false,
            text: '{"schemaVersion":1,"requiredFeatures":["gateway.routing.v1"],"logicalModels":[]}\n',
            source: configSourceFromRead(makeRead(gatewayKey, REV_1, { schemaVersion: 1 })),
          },
        ],
        reason: 'Create bundled local provider',
        requiresInitialKey: false,
        label: 'Create provider local-1',
        noticeScope: 'gateway',
      },
      'bundle-v1'
    );
    expect(refused.phase).toBe('refused');
    if (refused.phase === 'refused') expect(refused.refusalKind).toBe('conflict');
    expect(bundleApply).toHaveBeenCalledTimes(1);
    const expectedReadSets = {
      'provider/local-1': { expectedRevision: null, targetGeneration: GEN_1, dependencies: [] },
      'gateway/default': { expectedRevision: REV_1, targetGeneration: GEN_1, dependencies: [] },
    };
    expect(operation.mock.calls[0]?.[0]).toMatchObject({ dryRun: true, expectedReadSets });
    expect(bundleApply.mock.calls[0]?.[0]).toMatchObject({
      dryRun: false,
      expectedReadSets,
      reviewDigest: REV_3,
    });
  });

  it('Sequence 7 & Consensus #8: vault-key create drops key from store; repeat asks for key again; different key refuses with current state', async () => {
    const store = new SettingsChangeStore();
    const providerKey = serverConfigKey('provider', 'openrouter');
    const apply = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(
        new ApiCallError(409, 'Different API key.', { code: 'idempotency_key_conflict' })
      );
    const read = vi
      .fn()
      .mockResolvedValueOnce(makeRead(providerKey, REV_2, { schemaVersion: 2, id: 'openrouter' }));
    const client = makeMockClient({ 'config.apply': apply, 'config.read': read });

    const unknown = await store.reviewAndSend(
      'provider:create',
      client,
      {
        kind: 'config-write',
        scopeKind: 'server',
        ownerId: 'server',
        entries: [
          {
            key: providerKey,
            remove: false,
            text: `{"schemaVersion":2,"id":"openrouter","credentialSource":{"kind":"vault-key","secretRef":"${SECRET_REF}"}}\n`,
            source: configSourceFromRead(makeRead(providerKey, null, null)),
          },
        ],
        reason: 'Create openrouter',
        requiresInitialKey: true,
        label: 'Create provider openrouter',
        noticeScope: 'gateway',
      },
      'openrouter-v1',
      { initialProviderApiKey: TEST_KEY }
    );
    expect(unknown.phase).toBe('unknown');
    // Key is never stored anywhere in the owner's state or notices.
    expect(JSON.stringify(store.getState('provider:create'))).not.toContain(TEST_KEY);
    expect(JSON.stringify(store.getNotices())).not.toContain(TEST_KEY);

    // Repeating with a different key is refused with initial-key-mismatch and shows current state.
    const refused = await store.repeatUnknown('provider:create', client, {
      initialProviderApiKey: OTHER_TEST_KEY,
    });
    expect(refused.phase).toBe('refused');
    if (refused.phase === 'refused') {
      expect(refused.refusalKind).toBe('initial-key-mismatch');
      expect(refused.message).toMatch(/different API key/i);
      expect(refused.message).toMatch(/may already exist with the first key/i);
      expect(refused.reviewedCurrentSources?.[0]?.currentRevisionId).toBe(REV_2);
    }
    expect(apply.mock.calls[1]?.[0]?.requestId).toBe(apply.mock.calls[0]?.[0]?.requestId);

    // Repeating when Vault cannot verify the key (409 recovery_required) distinguishes unavailable
    // verification from a proven key mismatch and still shows current state.
    const unverifiableStore = new SettingsChangeStore();
    const unverifiableApply = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(
        new ApiCallError(409, 'Original key creation cannot be verified.', {
          code: 'recovery_required',
        })
      );
    const unverifiableRead = vi
      .fn()
      .mockResolvedValueOnce(makeRead(providerKey, REV_2, { schemaVersion: 2, id: 'openrouter' }));
    const unverifiableClient = makeMockClient({
      'config.apply': unverifiableApply,
      'config.read': unverifiableRead,
    });
    await unverifiableStore.reviewAndSend(
      'provider:create',
      unverifiableClient,
      {
        kind: 'config-write',
        scopeKind: 'server',
        ownerId: 'server',
        entries: [
          {
            key: providerKey,
            remove: false,
            text: `{"schemaVersion":2,"id":"openrouter","credentialSource":{"kind":"vault-key","secretRef":"${SECRET_REF}"}}\n`,
            source: configSourceFromRead(makeRead(providerKey, null, null)),
          },
        ],
        reason: 'Create openrouter',
        requiresInitialKey: true,
        label: 'Create provider openrouter',
        noticeScope: 'gateway',
      },
      'openrouter-v2',
      { initialProviderApiKey: TEST_KEY }
    );
    const unverifiable = await unverifiableStore.repeatUnknown(
      'provider:create',
      unverifiableClient,
      { initialProviderApiKey: TEST_KEY }
    );
    expect(unverifiable.phase).toBe('refused');
    if (unverifiable.phase === 'refused') {
      expect(unverifiable.refusalKind).toBe('initial-key-unverifiable');
      expect(unverifiable.message).toMatch(/could not verify/i);
      expect(unverifiable.message).not.toMatch(/different API key/i);
      expect(unverifiable.reviewedCurrentSources?.[0]?.currentRevisionId).toBe(REV_2);
    }
  });

  it('Sequence 8 & Consensus #7: removal records failed/unknown erasure above list; repeated removal after lost reply records unconfirmed key deletion even if card unmounted', async () => {
    const store = new SettingsChangeStore();
    const providerKey = serverConfigKey('provider', 'demo');
    const binding: ConfigProviderKeyBinding = {
      secretRef: SECRET_REF,
      state: 'active',
      materialVersion: 1,
    };
    const source = configSourceFromRead(
      makeRead(
        providerKey,
        REV_1,
        { schemaVersion: 2, id: 'demo' },
        { providerKeyBinding: binding }
      )
    );
    const apply = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(
        // Replay omits externalErasure per server contract.
        makeApply(providerKey, REV_2, { replayed: true, removed: true })
      );
    const read = vi
      .fn()
      .mockResolvedValueOnce(makeRead(providerKey, REV_2, null, { removed: true }));
    const client = makeMockClient({ 'config.apply': apply, 'config.read': read });

    const unknown = await store.reviewAndSend(
      'provider:remove:demo',
      client,
      {
        kind: 'config-write',
        scopeKind: 'server',
        ownerId: 'server',
        entries: [
          {
            key: providerKey,
            remove: true,
            text: null,
            expectedProviderKey: binding,
            source,
          },
        ],
        reason: 'Remove demo',
        requiresInitialKey: false,
        label: 'Remove Demo provider',
        noticeScope: 'gateway',
        displayName: 'Demo provider',
      },
      'remove-demo'
    );
    expect(unknown.phase).toBe('unknown');

    // Unknown removal is always exposed above the list regardless of whether any card is mounted.
    expect(store.getUnknownChanges('gateway')).toHaveLength(1);
    store.dispatch('provider:remove:demo', { type: 'UNMOUNT' });
    expect(store.getUnknownChanges('gateway')).toHaveLength(1);

    const committed = await store.repeatUnknown('provider:remove:demo', client);
    expect(committed.phase).toBe('committed');
    const notices = store.getNotices('gateway');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      kind: 'removal-committed',
      displayName: 'Demo provider',
      revisionId: REV_2,
      removalReplayUnconfirmedKey: true,
    });
    store.dismissNotice(notices[0]!.id);
    expect(store.getNotices('gateway')).toHaveLength(0);
  });

  it('Sequence 9 & 10: absent create passes expectedRevisionId null; removed head recreate passes removal revision R', async () => {
    const store = new SettingsChangeStore();
    const providerKey = serverConfigKey('provider', 'reborn');
    const apply = vi
      .fn()
      .mockRejectedValueOnce(new ApiCallError(409, 'Already exists'))
      .mockResolvedValueOnce(makeApply(providerKey, REV_2));
    const read = vi
      .fn()
      .mockResolvedValueOnce(makeRead(providerKey, REV_REMOVED, null, { removed: true }));
    const client = makeMockClient({ 'config.apply': apply, 'config.read': read });

    // Sequence 9: create with expectedRevisionId: null -> conflict when someone created first.
    const refused = await store.reviewAndSend(
      'provider:create',
      client,
      {
        kind: 'config-write',
        scopeKind: 'server',
        ownerId: 'server',
        entries: [
          {
            key: providerKey,
            remove: false,
            text: '{"schemaVersion":2,"id":"reborn"}\n',
            source: configSourceFromRead(makeRead(providerKey, null, null)),
          },
        ],
        reason: 'Create reborn',
        requiresInitialKey: false,
        label: 'Create provider reborn',
        noticeScope: 'gateway',
      },
      'absent-create'
    );
    expect(refused.phase).toBe('refused');
    expect(apply.mock.calls[0]?.[0]?.expectedReadSet).toEqual({
      expectedRevision: null,
      targetGeneration: GEN_1,
      dependencies: [],
    });

    // Review sees removed head REV_REMOVED; Sequence 10 recreate names REV_REMOVED (not null).
    const reviewed = await store.reviewCurrentStateForRefusal('provider:create', client);
    expect(reviewed.phase).toBe('refused');
    const removedSource =
      reviewed.phase === 'refused' ? reviewed.reviewedCurrentSources?.[0] : undefined;
    expect(removedSource?.currentRevisionId).toBe(REV_REMOVED);
    expect(removedSource?.exists).toBe(false);

    const committed = await store.reviewAndSend(
      'provider:create',
      client,
      {
        kind: 'config-write',
        scopeKind: 'server',
        ownerId: 'server',
        entries: [
          {
            key: providerKey,
            remove: false,
            text: '{"schemaVersion":2,"id":"reborn"}\n',
            source: removedSource!,
          },
        ],
        reason: 'Recreate reborn',
        requiresInitialKey: false,
        label: 'Create provider reborn',
        noticeScope: 'gateway',
      },
      'recreate'
    );
    expect(committed.phase).toBe('committed');
    expect(apply.mock.calls[1]?.[0]?.expectedReadSet).toEqual({
      expectedRevision: REV_REMOVED,
      targetGeneration: GEN_1,
      dependencies: [],
    });
  });

  it('Sequence 11: while unknown, editing draft text does not alter frozen repeat payload or requestId', async () => {
    const store = new SettingsChangeStore();
    const apply = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(makeApply(SAMPLE_KEY, REV_2, { replayed: true }));
    const read = vi
      .fn()
      .mockResolvedValueOnce(makeRead(SAMPLE_KEY, REV_2, { schemaVersion: 1, changed: true }));
    const client = makeMockClient({ 'config.apply': apply, 'config.read': read });

    await store.reviewAndSend(
      'edit:runtime',
      client,
      {
        kind: 'config-write',
        scopeKind: 'server',
        ownerId: 'server',
        entries: SAMPLE_FROZEN.entries,
        reason: 'Original text',
        requiresInitialKey: false,
        label: 'Server runtime',
        noticeScope: 'configuration',
      },
      'original-text'
    );
    // Person edits text while unknown: state stays unknown and frozen payload is untouched.
    expect(store.notifyDraftEdited('edit:runtime', 'edited-while-unknown').phase).toBe('unknown');
    await store.repeatUnknown('edit:runtime', client);
    expect(apply).toHaveBeenCalledTimes(2);
    expect(apply.mock.calls[1]?.[0]?.requestId).toBe(apply.mock.calls[0]?.[0]?.requestId);
    expect(apply.mock.calls[1]?.[0]?.text).toBe(SAMPLE_FROZEN.entries[0]!.text);
  });

  it('Sequence 12: request committed at REV_2, another admin writes REV_3, replay returns REV_2 -> flags movedOnSinceCommit with current REV_3', async () => {
    const store = new SettingsChangeStore();
    const apply = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(makeApply(SAMPLE_KEY, REV_2, { replayed: true }));
    const read = vi
      .fn()
      .mockResolvedValueOnce(makeRead(SAMPLE_KEY, REV_3, { schemaVersion: 1, newer: true }));
    const client = makeMockClient({ 'config.apply': apply, 'config.read': read });

    await store.reviewAndSend(
      'edit:runtime',
      client,
      {
        kind: 'config-write',
        scopeKind: 'server',
        ownerId: 'server',
        entries: SAMPLE_FROZEN.entries,
        reason: 'Edit runtime',
        requiresInitialKey: false,
        label: 'Server runtime',
        noticeScope: 'configuration',
      },
      'v1'
    );
    const committed = await store.repeatUnknown('edit:runtime', client);
    expect(committed.phase).toBe('committed');
    if (committed.phase === 'committed') {
      expect(committed.replayed).toBe(true);
      expect(committed.revisionIds[configKeyId(SAMPLE_KEY)]).toBe(REV_2);
      expect(committed.movedOnSinceCommit).toBe(true);
      expect(committed.currentSources?.[0]?.currentRevisionId).toBe(REV_3);
    }
  });

  it('Consensus #5 & #9: leaving an unknown config-write records a persistent notice; key replacement has no requestId and reports before/now binding versions on reload', async () => {
    const store = new SettingsChangeStore();
    const providerKey = serverConfigKey('provider', 'openai');
    const apply = vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const setKey = vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const read = vi
      .fn()
      .mockResolvedValueOnce(
        makeRead(
          providerKey,
          REV_1,
          { schemaVersion: 2, id: 'openai' },
          { providerKeyBinding: { secretRef: SECRET_REF, state: 'active', materialVersion: 2 } }
        )
      );
    const client = makeMockClient({
      'config.apply': apply,
      'vault.provider-api-key-set': setKey,
      'config.read': read,
    });

    await store.reviewAndSend(
      'edit:runtime',
      client,
      {
        kind: 'config-write',
        scopeKind: 'server',
        ownerId: 'server',
        entries: SAMPLE_FROZEN.entries,
        reason: 'Edit runtime',
        requiresInitialKey: false,
        label: 'Server runtime',
        noticeScope: 'configuration',
      },
      'v1'
    );
    expect(store.leaveUnknown('edit:runtime').phase).toBe('editing');
    expect(store.getNotices('configuration')).toMatchObject([
      { kind: 'left-unknown', label: 'Server runtime' },
    ]);

    const keyUnknown = await store.reviewAndSend(
      'provider:key-set:openai',
      client,
      KEY_SET_FROZEN,
      'key-rot',
      { apiKey: TEST_KEY }
    );
    expect(keyUnknown.phase).toBe('unknown');
    expect(store.getUnknownChanges('gateway')).toHaveLength(1);
    expect(JSON.stringify(store.getState('provider:key-set:openai'))).not.toContain(TEST_KEY);
    // Cannot repeat because vault.provider-api-key-set has no requestId.
    expect((await store.repeatUnknown('provider:key-set:openai', client)).phase).toBe('unknown');
    expect(setKey).toHaveBeenCalledTimes(1);

    const reloaded = await store.observeUnknownRead('provider:key-set:openai', client);
    expect(reloaded.phase).toBe('unknown');
    if (reloaded.phase === 'unknown' && reloaded.change.kind === 'provider-key-set') {
      expect(reloaded.change.priorBinding).toEqual({
        secretRef: SECRET_REF,
        state: 'active',
        materialVersion: 1,
      });
      expect(reloaded.reloadedBinding).toEqual({
        secretRef: SECRET_REF,
        state: 'active',
        materialVersion: 2,
      });
    }
    expect(store.leaveUnknown('provider:key-set:openai', { recordNotice: false }).phase).toBe(
      'editing'
    );
  });

  it('Bundle replay checks post-commit heads when a repeat bundle commits after a later write', async () => {
    const store = new SettingsChangeStore();
    const providerKey = serverConfigKey('provider', 'local-2');
    const gatewayKey = serverConfigKey('gateway');
    const bundleResult: ConfigBundleApplyResult = {
      dryRun: false,
      scopeKind: 'server',
      ownerId: 'server',
      missingBindings: [],
      results: [
        {
          key: providerKey,
          readSet: { expectedRevision: null, targetGeneration: GEN_1, dependencies: [] },
          revisionId: REV_2,
          documentDigest: REV_2,
          horizons: [],
          warnings: [],
        },
        {
          key: gatewayKey,
          readSet: { expectedRevision: REV_1, targetGeneration: GEN_1, dependencies: [] },
          revisionId: REV_2,
          documentDigest: REV_2,
          horizons: [],
          warnings: [],
        },
      ],
    };
    const bundleApply = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(bundleResult);
    const read = vi
      .fn()
      .mockImplementation(async ({ key }: { key: ConfigEntityKey }) =>
        key.kind === 'gateway'
          ? makeRead(gatewayKey, REV_3, { schemaVersion: 1 })
          : makeRead(providerKey, REV_2, { schemaVersion: 2, id: 'local-2' })
      );
    const operation = bundleOperation(providerKey, gatewayKey, bundleApply);
    const client = makeMockClient({ 'config.bundle-apply': operation, 'config.read': read });

    await store.reviewAndSend(
      'provider:create',
      client,
      {
        kind: 'config-write',
        scopeKind: 'server',
        ownerId: 'server',
        entries: [
          {
            key: providerKey,
            remove: false,
            text: '{"schemaVersion":2,"id":"local-2"}\n',
            source: configSourceFromRead(makeRead(providerKey, null, null)),
          },
          {
            key: gatewayKey,
            remove: false,
            text: '{"schemaVersion":1,"requiredFeatures":["gateway.routing.v1"],"logicalModels":[]}\n',
            source: configSourceFromRead(makeRead(gatewayKey, REV_1, { schemaVersion: 1 })),
          },
        ],
        reason: 'Create local-2',
        requiresInitialKey: false,
        label: 'Create local-2',
        noticeScope: 'gateway',
      },
      'bundle-v2'
    );
    const lost = structuredClone(bundleApply.mock.calls[0]?.[0]);
    const committed = await store.repeatUnknown('provider:create', client);
    expect(committed.phase).toBe('committed');
    expect(bundleApply.mock.calls[1]?.[0]).toEqual(lost);
    expect(operation.mock.calls.filter(([input]) => input.dryRun)).toHaveLength(1);
    expect(bundleApply.mock.calls[1]?.[0]?.requestId).toBe(
      bundleApply.mock.calls[0]?.[0]?.requestId
    );
    if (committed.phase === 'committed') {
      expect(committed.movedOnSinceCommit).toBe(true);
    }
    // The repeat-committed notice names ONLY the changed member (Gateway, REV_2 -> REV_3),
    // never attributing the change to the unchanged first member (provider/local-2).
    const notices = store.getNotices('gateway');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      kind: 'repeat-committed',
      movedOnSinceCommit: true,
      postCommitHeadVerified: true,
      movedOnMembers: [
        {
          key: gatewayKey,
          label: 'Gateway',
          committedRevisionId: REV_2,
          currentRevisionId: REV_3,
          currentRemoved: false,
        },
      ],
    });

    // If Gateway was removed after commit (while provider stays at REV_2), removal is recorded
    // on Gateway specifically; and if the post-commit read fails, postCommitHeadVerified is false.
    const removedStore = new SettingsChangeStore();
    const removedBundleApply = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(bundleResult);
    const removedRead = vi
      .fn()
      .mockImplementation(async ({ key }: { key: ConfigEntityKey }) =>
        key.kind === 'gateway'
          ? makeRead(gatewayKey, REV_3, null, { removed: true })
          : makeRead(providerKey, REV_2, { schemaVersion: 2, id: 'local-2' })
      );
    const removedClient = makeMockClient({
      'config.bundle-apply': bundleOperation(providerKey, gatewayKey, removedBundleApply),
      'config.read': removedRead,
    });
    await removedStore.reviewAndSend(
      'provider:create',
      removedClient,
      {
        kind: 'config-write',
        scopeKind: 'server',
        ownerId: 'server',
        entries: [
          {
            key: providerKey,
            remove: false,
            text: '{"schemaVersion":2,"id":"local-2"}\n',
            source: configSourceFromRead(makeRead(providerKey, null, null)),
          },
          {
            key: gatewayKey,
            remove: false,
            text: '{"schemaVersion":1,"requiredFeatures":["gateway.routing.v1"],"logicalModels":[]}\n',
            source: configSourceFromRead(makeRead(gatewayKey, REV_1, { schemaVersion: 1 })),
          },
        ],
        reason: 'Create local-2',
        requiresInitialKey: false,
        label: 'Create local-2',
        noticeScope: 'gateway',
      },
      'bundle-v3'
    );
    await removedStore.repeatUnknown('provider:create', removedClient);
    expect(removedStore.getNotices('gateway')[0]).toMatchObject({
      kind: 'repeat-committed',
      movedOnSinceCommit: true,
      postCommitHeadVerified: true,
      movedOnMembers: [
        {
          key: gatewayKey,
          label: 'Gateway',
          committedRevisionId: REV_2,
          currentRevisionId: REV_3,
          currentRemoved: true,
        },
      ],
    });

    const unverifiedStore = new SettingsChangeStore();
    const unverifiedApply = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(makeApply(SAMPLE_KEY, REV_2, { replayed: true }));
    const failedPostRead = vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const unverifiedClient = makeMockClient({
      'config.apply': unverifiedApply,
      'config.read': failedPostRead,
    });
    await unverifiedStore.reviewAndSend(
      'edit:runtime',
      unverifiedClient,
      {
        kind: 'config-write',
        scopeKind: 'server',
        ownerId: 'server',
        entries: SAMPLE_FROZEN.entries,
        reason: 'Edit runtime',
        requiresInitialKey: false,
        label: 'Server runtime',
        noticeScope: 'configuration',
      },
      'unverified-v1'
    );
    const unverifiedCommitted = await unverifiedStore.repeatUnknown(
      'edit:runtime',
      unverifiedClient
    );
    expect(unverifiedCommitted.phase).toBe('committed');
    if (unverifiedCommitted.phase === 'committed') {
      expect(unverifiedCommitted.currentSources).toBeUndefined();
    }
    expect(unverifiedStore.getNotices('configuration')[0]).toMatchObject({
      kind: 'repeat-committed',
      postCommitHeadVerified: false,
      movedOnMembers: [],
    });
  });

  it('freezes expectedReadSet on single writes, repeats it identically on unknown, and handles dependency refusals without losing the draft', async () => {
    const gatewayKey = serverConfigKey('gateway');
    const reviewedReadSet: ConfigReadSet = {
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

    // 1. Validate returning a drifted currentReadSet must NEVER silently replace the reviewed base readSet.
    expect(
      selectReviewedWriteReadSet(reviewedReadSet, {
        currentReadSet: driftedReadSet,
        readSet: driftedReadSet,
      })
    ).toEqual(reviewedReadSet);

    // 2. When currentReadSet still matches the reviewed base readSet, an intentional route addition
    // binds the candidate's full dependency readSet (preserving base proof + newly selected provider).
    expect(
      selectReviewedWriteReadSet(reviewedReadSet, {
        currentReadSet: reviewedReadSet,
        readSet: newRouteReadSet,
      })
    ).toEqual(newRouteReadSet);

    // 3. Unknown single write repeats the exact same requestId, text, and expectedReadSet; a read never settles Unknown.
    const gatewaySource = configSourceFromRead(
      makeRead(gatewayKey, REV_1, { schemaVersion: 1 }, { readSet: reviewedReadSet })
    );
    const apply = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(makeApply(gatewayKey, REV_2, { replayed: true }));
    const read = vi
      .fn()
      .mockResolvedValue(
        makeRead(gatewayKey, REV_2, { schemaVersion: 1 }, { readSet: driftedReadSet })
      );
    const store = new SettingsChangeStore();
    const client = makeMockClient({ 'config.apply': apply, 'config.read': read });

    const unknown = await store.reviewAndSend(
      'edit:gateway',
      client,
      {
        kind: 'config-write',
        scopeKind: 'server',
        ownerId: 'server',
        entries: [
          {
            key: gatewayKey,
            expectedReadSet: reviewedReadSet,
            remove: false,
            text: '{"schemaVersion":1,"models":[]}\n',
            source: gatewaySource,
          },
        ],
        reason: 'Update gateway routes',
        requiresInitialKey: false,
        label: 'Gateway',
        noticeScope: 'gateway',
      },
      'gateway-v1'
    );
    expect(unknown.phase).toBe('unknown');
    expect(apply).toHaveBeenCalledTimes(1);
    const firstPayload = apply.mock.calls[0]?.[0];
    expect(firstPayload?.expectedReadSet).toEqual(reviewedReadSet);

    // A refresh/read event never settles an unknown write.
    expect(store.dispatch('edit:gateway', { type: 'LIST_REFRESH' }).phase).toBe('unknown');
    expect(store.dispatch('edit:gateway', { type: 'LATE_READ' }).phase).toBe('unknown');

    // Repeating sends the exact same requestId, text, and expectedReadSet.
    const committed = await store.repeatUnknown('edit:gateway', client);
    expect(committed.phase).toBe('committed');
    expect(apply).toHaveBeenCalledTimes(2);
    expect(apply.mock.calls[1]?.[0]).toEqual(firstPayload);
    expect(JSON.stringify(store.getState('edit:gateway'))).not.toContain(TEST_KEY);

    // 4. Read-set drift refusal produces an ordinary conflict refusal in plain words and requires reviewing current state.
    const driftStore = new SettingsChangeStore();
    const driftApply = vi.fn().mockRejectedValueOnce(
      new ApiCallError(
        409,
        'Read set is stale; read the current configuration and approve again.',
        {
          code: 'config_read_set_conflict',
        }
      )
    );
    const driftClient = makeMockClient({ 'config.apply': driftApply, 'config.read': read });
    const refused = await driftStore.reviewAndSend(
      'edit:gateway-drift',
      driftClient,
      {
        kind: 'config-write',
        scopeKind: 'server',
        ownerId: 'server',
        entries: [
          {
            key: gatewayKey,
            expectedReadSet: reviewedReadSet,
            remove: false,
            text: '{"schemaVersion":1,"models":[]}\n',
            source: gatewaySource,
          },
        ],
        reason: 'Update gateway routes',
        requiresInitialKey: false,
        label: 'Gateway',
        noticeScope: 'gateway',
      },
      'gateway-draft-v2'
    );
    expect(refused.phase).toBe('refused');
    if (refused.phase === 'refused') {
      expect(refused.refusalKind).toBe('conflict');
      expect(refused.message).toContain('A setting this change depends on was changed meanwhile.');
      expect(refused.message).toContain('Your edits are still here.');
      expect(refused.reviewedCurrentSources).toBeUndefined();
    }
    const reviewedAfterRefusal = await driftStore.reviewCurrentStateForRefusal(
      'edit:gateway-drift',
      driftClient
    );
    expect(reviewedAfterRefusal.phase).toBe('refused');
    if (reviewedAfterRefusal.phase === 'refused') {
      expect(reviewedAfterRefusal.reviewedCurrentSources?.[0]?.readSet).toEqual(driftedReadSet);
    }

    // 5. Newly added route losing its Provider maps config_dependency_unavailable as a conflict refusal too.
    const missingStore = new SettingsChangeStore();
    const missingApply = vi.fn().mockRejectedValueOnce(
      new ApiCallError(409, 'A referenced configuration dependency is no longer available.', {
        code: 'config_dependency_unavailable',
      })
    );
    const missingClient = makeMockClient({ 'config.apply': missingApply, 'config.read': read });
    const missingRefused = await missingStore.reviewAndSend(
      'edit:gateway-missing',
      missingClient,
      {
        kind: 'config-write',
        scopeKind: 'server',
        ownerId: 'server',
        entries: [
          {
            key: gatewayKey,
            expectedReadSet: newRouteReadSet,
            remove: false,
            text: '{"schemaVersion":1,"models":[]}\n',
            source: gatewaySource,
          },
        ],
        reason: 'Add new route',
        requiresInitialKey: false,
        label: 'Gateway',
        noticeScope: 'gateway',
      },
      'gateway-new-route'
    );
    expect(missingRefused.phase).toBe('refused');
    if (missingRefused.phase === 'refused') {
      expect(missingRefused.refusalKind).toBe('conflict');
      expect(missingRefused.message).toContain(
        'A setting this change depends on is no longer available.'
      );
    }

    // 6. Missing read-set refusal (config_read_set_required) and moved target revision (config_revision_conflict)
    // both map to ordinary conflict refusals requiring fresh review.
    const requiredStore = new SettingsChangeStore();
    const requiredApply = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiCallError(
          409,
          'Editing an existing Gateway configuration requires the reviewed readSet from config.read.',
          { code: 'config_read_set_required' }
        )
      );
    const requiredRefused = await requiredStore.reviewAndSend(
      'edit:gateway-required',
      makeMockClient({ 'config.apply': requiredApply, 'config.read': read }),
      {
        kind: 'config-write',
        scopeKind: 'server',
        ownerId: 'server',
        entries: [
          {
            key: gatewayKey,
            remove: false,
            text: '{"schemaVersion":1,"models":[]}\n',
            source: gatewaySource,
          },
        ],
        reason: 'Edit gateway without readSet',
        requiresInitialKey: false,
        label: 'Gateway',
        noticeScope: 'gateway',
      },
      'gateway-required-v1'
    );
    expect(requiredRefused.phase).toBe('refused');
    if (requiredRefused.phase === 'refused') {
      expect(requiredRefused.refusalKind).toBe('conflict');
      expect(requiredRefused.message).toContain('Your edits are still here.');
    }

    // 7. Second edit after commit uses the exact post-save applied.readSet and NEVER reuses pre-save dependencies.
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
    const nextWithPostSave = nextCommittedConfigSource(
      gatewaySource,
      { ...makeApply(gatewayKey, REV_2), readSet: postSaveReadSet },
      '{"schemaVersion":1,"models":[{"id":"core"}]}\n',
      'Edit 1'
    );
    expect(nextWithPostSave.readSet).toEqual(postSaveReadSet);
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
});
