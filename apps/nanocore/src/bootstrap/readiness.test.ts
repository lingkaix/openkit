import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { BootConfigError } from '../config/mode.js';
import { OperationError } from '../operation-error-core.js';
import {
  ControlStoreBusyError,
  ControlStoreNoSpaceError,
} from '../storage/control-store-errors.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import {
  assertScopeAdmitted,
  classifyUnrecordedScopeFailure,
  computeBootReadinessSnapshot,
  computeCurrentReadiness,
  createBootId,
  createShutdownReadinessSnapshot,
  createStartingReadinessSnapshot,
  deriveScopeFailureCategory,
  isScopeAdmitted,
  isStartupInProgress,
  refuseScope,
  type ScopeFailureCategory,
  scopeAdmissionFailures,
  scopeAuthorityFailure,
  scopeQuarantineCheck,
  settleWorkspaceRecoveryScope,
  withScopeAdmissionReadiness,
} from './readiness.js';

describe('boot readiness computation', () => {
  it('creates a ready snapshot by default', () => {
    expect(computeBootReadinessSnapshot({ bootId: createBootId() })).toMatchObject({
      acceptingProductWork: true,
      overall: 'ready',
      subsystems: {
        config: { state: 'ready', reasons: [] },
        storage: { state: 'ready', reasons: [] },
        policy: { state: 'ready', reasons: [] },
      },
    });
  });

  it('keeps product admission open for non-critical degradation', () => {
    expect(
      computeBootReadinessSnapshot({
        bootId: 'boot_test',
        subsystems: {
          vault: {
            state: 'degraded',
            reasons: [
              {
                code: 'vault.locked',
                message: 'Vault is locked.',
                blocks: ['vault.read'],
              },
            ],
          },
        },
      })
    ).toMatchObject({
      acceptingProductWork: true,
      overall: 'degraded',
      subsystems: {
        vault: { state: 'degraded' },
      },
    });
  });

  it('stops product admission when a critical subsystem fails', () => {
    expect(
      computeBootReadinessSnapshot({
        bootId: 'boot_test',
        subsystems: {
          storage: {
            state: 'failed',
            reasons: [
              {
                code: 'storage.migration_failed',
                message: 'Storage migration failed.',
                blocks: ['product_work'],
              },
            ],
          },
        },
      })
    ).toMatchObject({
      acceptingProductWork: false,
      overall: 'failed',
      subsystems: {
        storage: { state: 'failed' },
      },
    });
  });

  it('closes product admission while composed modules start and preserves that state across live reads and early shutdown', () => {
    const boot = computeBootReadinessSnapshot({ bootId: 'boot_starting' });
    expect(isStartupInProgress(boot)).toBe(false);

    const starting = createStartingReadinessSnapshot(boot);
    expect(starting).toMatchObject({
      acceptingProductWork: false,
      overall: 'degraded',
      subsystems: {
        scheduler: {
          state: 'degraded',
          reasons: [
            {
              code: 'startup.in_progress',
              message: 'NanoCore is starting. Try again in a moment.',
              blocks: ['product_work'],
            },
          ],
        },
      },
    });
    expect(isStartupInProgress(starting)).toBe(true);

    const live = computeCurrentReadiness({
      snapshot: starting,
      dataRoot: `/tmp/openkit-readiness-${randomUUID()}`,
      vaultHealth: 'available',
      llmGatewayAvailable: true,
    });
    expect(live.acceptingProductWork).toBe(false);
    expect(isStartupInProgress(live)).toBe(true);

    const stoppedDuringStart = createShutdownReadinessSnapshot(starting);
    expect(stoppedDuringStart.acceptingProductWork).toBe(false);
    expect(isStartupInProgress(stoppedDuringStart)).toBe(true);

    const stoppedAfterStart = createShutdownReadinessSnapshot(boot);
    expect(stoppedAfterStart.acceptingProductWork).toBe(false);
    expect(isStartupInProgress(stoppedAfterStart)).toBe(false);
  });

  it('closes product admission for orderly shutdown without marking liveness failed', () => {
    expect(
      createShutdownReadinessSnapshot(
        computeBootReadinessSnapshot({
          bootId: 'boot_test',
        })
      )
    ).toMatchObject({
      acceptingProductWork: false,
      overall: 'degraded',
      subsystems: {
        scheduler: {
          state: 'degraded',
          reasons: [
            {
              code: 'shutdown.in_progress',
              blocks: ['product_work'],
            },
          ],
        },
      },
    });
  });
});

// The new existing-owner seam takes observations from their current owners; it
// does not own a health probe or replace independent boot/shutdown diagnoses.
describe('current subsystem readiness', () => {
  it('replaces the boot Vault diagnosis as its current health changes', () => {
    const snapshot = computeBootReadinessSnapshot({
      bootId: 'boot_live_vault',
      subsystems: {
        vault: {
          state: 'degraded',
          reasons: [{ code: 'vault.locked', message: 'Vault is locked.', blocks: ['vault.use'] }],
        },
      },
    });
    const input = {
      snapshot,
      dataRoot: `/tmp/openkit-readiness-${randomUUID()}`,
      llmGatewayAvailable: true,
    };

    const locked = computeCurrentReadiness({ ...input, vaultHealth: 'locked' });
    expect(locked.subsystems.vault.state).toBe('degraded');
    expect(locked.subsystems.vault.reasons).toContainEqual(
      expect.objectContaining({ code: 'vault.locked' })
    );
    const unlocked = computeCurrentReadiness({ ...input, vaultHealth: 'available' });
    expect(unlocked.subsystems.vault).toEqual({ state: 'ready', reasons: [] });
    expect(unlocked.overall).toBe('ready');
    const relocked = computeCurrentReadiness({ ...input, vaultHealth: 'locked' });
    expect(relocked.subsystems.vault.state).toBe('degraded');
    expect(relocked.acceptingProductWork).toBe(true);
    expect(relocked.subsystems.vault.reasons).toContainEqual(
      expect.objectContaining({ code: 'vault.locked' })
    );
    // Computing a view must not rewrite the original boot observations.
    expect(snapshot.subsystems.vault.state).toBe('degraded');
  });

  it('reports current unavailable Gateway supply and clears it when a route returns', () => {
    const snapshot = computeBootReadinessSnapshot({ bootId: 'boot_live_gateway' });
    const input = {
      snapshot,
      dataRoot: `/tmp/openkit-readiness-${randomUUID()}`,
      vaultHealth: 'available' as const,
    };

    const unavailable = computeCurrentReadiness({ ...input, llmGatewayAvailable: false });
    expect(unavailable.overall).toBe('degraded');
    expect(unavailable.acceptingProductWork).toBe(true);
    expect(unavailable.subsystems.llmGateway.state).toBe('degraded');
    expect(unavailable.subsystems.llmGateway.reasons.length).toBeGreaterThan(0);
    for (const reason of unavailable.subsystems.llmGateway.reasons) {
      expect(reason.code.length).toBeGreaterThan(0);
      expect(reason.blocks.length).toBeGreaterThan(0);
    }
    const restored = computeCurrentReadiness({
      ...input,
      snapshot: unavailable,
      llmGatewayAvailable: true,
    });
    expect(restored.subsystems.llmGateway).toEqual({ state: 'ready', reasons: [] });
    expect(restored.overall).toBe('ready');
  });

  it.each([
    {
      condition: 'valid',
      notAfter: '2026-12-16T00:00:01.000Z',
      state: 'ready',
      blocks: [],
    },
    {
      condition: 'warning',
      notAfter: '2026-12-15T00:00:00.000Z',
      state: 'ready',
      blocks: [],
    },
    {
      condition: 'expired',
      notAfter: '2026-12-01T00:00:00.000Z',
      state: 'degraded',
      blocks: ['nanohost.transport.admission'],
    },
  ])(
    'reports the active NanoHost listener leaf certificate as $condition through the existing readiness shape',
    ({ blocks, condition, notAfter, state }) => {
      const current = computeCurrentReadiness({
        snapshot: computeBootReadinessSnapshot({ bootId: 'boot_certificate' }),
        dataRoot: `/tmp/openkit-readiness-${randomUUID()}`,
        vaultHealth: 'available',
        llmGatewayAvailable: true,
        nanoHostListenerCertificateNotAfter: notAfter,
        now: () => Date.parse('2026-12-01T00:00:00.000Z'),
      });

      const code = `config.nanohost_listener_certificate_${condition}`;
      expect(current.subsystems.config.state).toBe(state);
      expect(current.subsystems.config.reasons).toContainEqual(
        expect.objectContaining({ code, blocks })
      );
      expect(
        current.subsystems.config.reasons.find((reason) => reason.code === code)?.message
      ).toContain(notAfter);
      expect(current.overall).toBe(state === 'ready' ? 'ready' : 'degraded');
      expect(current.acceptingProductWork).toBe(true);
    }
  );

  it('omits the certificate reason for a plaintext or absent NanoHost listener', () => {
    const current = computeCurrentReadiness({
      snapshot: computeBootReadinessSnapshot({ bootId: 'boot_certificate_plaintext' }),
      dataRoot: `/tmp/openkit-readiness-${randomUUID()}`,
      vaultHealth: 'available',
      llmGatewayAvailable: true,
      nanoHostListenerCertificateNotAfter: null,
      now: () => Date.parse('2026-12-01T00:00:00.000Z'),
    });

    expect(current.subsystems.config).toEqual({ state: 'ready', reasons: [] });
  });

  it('projects current scoped index facts without closing healthy sibling admission', () => {
    const dataRoot = `/tmp/openkit-readiness-${randomUUID()}`;
    const input = {
      snapshot: computeBootReadinessSnapshot({ bootId: 'boot_live_index' }),
      dataRoot,
      vaultHealth: 'available' as const,
      llmGatewayAvailable: true,
    };
    expect(computeCurrentReadiness(input).subsystems.knowledgeIndex.state).toBe('ready');
    refuseScope(dataRoot, { scope: 'workspace', id: 'affected-workspace', check: 'index' });
    const unavailable = computeCurrentReadiness(input);
    expect(unavailable.overall).toBe('degraded');
    expect(unavailable.acceptingProductWork).toBe(true);
    expect(unavailable.subsystems.storage.state).toBe('ready');
    expect(unavailable.subsystems.knowledgeIndex).toMatchObject({
      state: 'degraded',
      reasons: [
        {
          code: 'storage.index-unavailable',
          blocks: ['workspace:affected-workspace:index'],
        },
      ],
    });
  });

  it('preserves critical failure, scheduler diagnosis and shutdown admission closure', () => {
    const snapshot = computeBootReadinessSnapshot({
      bootId: 'boot_live_preservation',
      subsystems: {
        policy: {
          state: 'failed',
          reasons: [{ code: 'policy.failed', message: 'Policy failed.', blocks: ['product_work'] }],
        },
        scheduler: {
          state: 'degraded',
          reasons: [{ code: 'scheduler.pending', message: 'An attempt is pending.', blocks: [] }],
        },
      },
    });
    const expectedPolicy = structuredClone(snapshot.subsystems.policy);
    const expectedScheduler = structuredClone(snapshot.subsystems.scheduler);
    const dataRoot = `/tmp/openkit-readiness-${randomUUID()}`;
    const current = computeCurrentReadiness({
      snapshot,
      dataRoot,
      vaultHealth: 'available',
      llmGatewayAvailable: true,
    });
    expect(current.acceptingProductWork).toBe(false);
    expect(current.overall).toBe('failed');
    expect(current.subsystems.policy).toEqual(expectedPolicy);
    expect(current.subsystems.scheduler).toEqual(expectedScheduler);

    const shutdown = createShutdownReadinessSnapshot(
      computeBootReadinessSnapshot({ bootId: 'boot_live_shutdown' })
    );
    const expectedShutdownReasons = structuredClone(shutdown.subsystems.scheduler.reasons);
    const duringShutdown = computeCurrentReadiness({
      snapshot: shutdown,
      dataRoot,
      vaultHealth: 'available',
      llmGatewayAvailable: true,
    });
    expect(duringShutdown.acceptingProductWork).toBe(false);
    expect(duringShutdown.subsystems.scheduler.reasons).toEqual(expectedShutdownReasons);
  });
});

describe('Workspace recovery readiness', () => {
  it('requires the current recovery diagnosis and preserves independent failures', () => {
    const dataRoot = `recovery-readiness-${randomUUID()}`;
    const original = { scope: 'workspace', id: 'recovering', check: 'recovery' } as const;
    const current = { ...original };
    refuseScope(dataRoot, original);
    settleWorkspaceRecoveryScope({ dataRoot, failure: original });
    refuseScope(dataRoot, current);
    refuseScope(dataRoot, { scope: 'workspace', id: 'sibling', check: 'database' });
    refuseScope(dataRoot, { scope: 'workspace', id: current.id, check: 'index' });

    for (const failure of [original, { ...current }]) {
      expect(() => settleWorkspaceRecoveryScope({ dataRoot, failure })).toThrow(
        expect.objectContaining({ code: 'recovery_required', status: 409 })
      );
      expect(isScopeAdmitted(dataRoot, 'workspace', current.id)).toBe(false);
    }
    settleWorkspaceRecoveryScope({ dataRoot, failure: current });

    const readiness = computeCurrentReadiness({
      snapshot: computeBootReadinessSnapshot({ bootId: 'boot_recovery' }),
      dataRoot,
      vaultHealth: 'available',
      llmGatewayAvailable: true,
    });
    expect(isScopeAdmitted(dataRoot, 'workspace', current.id)).toBe(true);
    expect(isScopeAdmitted(dataRoot, 'workspace', 'sibling')).toBe(false);
    expect(readiness.acceptingProductWork).toBe(true);
    expect(readiness.subsystems.storage).toMatchObject({
      state: 'degraded',
      reasons: [{ code: 'storage.scope-quarantined', blocks: ['workspace:sibling'] }],
    });
    expect(readiness.subsystems.knowledgeIndex).toMatchObject({
      state: 'degraded',
      reasons: [{ code: 'storage.index-unavailable', blocks: ['workspace:recovering:index'] }],
    });
  });

  it('rejects recovery evidence superseded by durable Workspace retirement', () => {
    const dataRoot = `retirement-readiness-${randomUUID()}`;
    const failure = { scope: 'workspace', id: 'retiring', check: 'recovery' } as const;
    const retired = { ...failure, check: 'retired' } as const;
    refuseScope(dataRoot, failure);
    refuseScope(dataRoot, retired);

    expect(() => settleWorkspaceRecoveryScope({ dataRoot, failure })).toThrow(
      expect.objectContaining({ code: 'recovery_required', status: 409 })
    );
    expect(scopeAdmissionFailures(dataRoot)).toEqual([retired]);
    expect(isScopeAdmitted(dataRoot, 'workspace', failure.id)).toBe(false);
    const snapshot = computeBootReadinessSnapshot({ bootId: 'boot_retirement' });
    expect(withScopeAdmissionReadiness(snapshot, dataRoot)).toBe(snapshot);
  });

  it('maps every ScopeFailureCategory to its refusal answer, readiness code, and real quarantine check', () => {
    const categories: readonly (ScopeFailureCategory | undefined)[] = [
      'missing',
      'corrupt',
      'unsupported',
      'unreadable',
      'full',
      'migration-failed',
      'unavailable',
      undefined,
    ];

    for (const category of categories) {
      const dataRoot = `category-map-${String(category)}-${randomUUID()}`;
      refuseScope(dataRoot, {
        scope: 'workspace',
        id: 'target',
        check: 'database',
        ...(category !== undefined ? { reasonCategory: category } : {}),
      });
      const recorded = scopeAuthorityFailure(dataRoot, 'workspace', 'target');
      const expectedUnavailable = category === 'unavailable';
      expect(() => assertScopeAdmitted(dataRoot, 'workspace', 'target')).toThrow(
        expect.objectContaining(
          expectedUnavailable
            ? { code: 'operation_storage_unavailable', status: 503 }
            : { code: 'recovery_required', status: 409 }
        )
      );
      expect(scopeQuarantineCheck(recorded)).toBe(expectedUnavailable ? null : 'database');
      const readiness = withScopeAdmissionReadiness(
        computeBootReadinessSnapshot({ bootId: 'boot_cat' }),
        dataRoot
      );
      expect(readiness.subsystems.storage.reasons).toEqual([
        expect.objectContaining({
          code: expectedUnavailable ? 'storage.scope-unavailable' : 'storage.scope-quarantined',
          blocks: ['workspace:target'],
          ...(category !== undefined
            ? { message: expect.stringContaining(`reason=${category}.`) }
            : {}),
        }),
      ]);
    }

    const keptRoot = `kept-detail-${randomUUID()}`;
    refuseScope(keptRoot, {
      scope: 'workspace',
      id: 'kept_unsupported',
      check: 'recovery',
      reasonCategory: 'unsupported',
      detail: 'unpublished-candidate-kept',
    });
    refuseScope(keptRoot, {
      scope: 'workspace',
      id: 'kept_unreadable',
      check: 'recovery',
      reasonCategory: 'unreadable',
      detail: 'unpublished-candidate-kept',
    });
    expect(() => assertScopeAdmitted(keptRoot, 'workspace', 'kept_unsupported')).toThrow(
      expect.objectContaining({
        code: 'recovery_required',
        status: 409,
        message: expect.stringContaining('newer storage format, and its files are kept'),
      })
    );
    expect(() => assertScopeAdmitted(keptRoot, 'workspace', 'kept_unreadable')).toThrow(
      expect.objectContaining({
        code: 'recovery_required',
        status: 409,
        message: expect.stringContaining('could not be checked and its files are kept'),
      })
    );

    expect(deriveScopeFailureCategory(new ControlStoreBusyError())).toBe('unavailable');
    expect(deriveScopeFailureCategory(new ControlStoreWorkerError('busy', 'not-committed'))).toBe(
      'unavailable'
    );
    expect(
      deriveScopeFailureCategory(new ControlStoreWorkerError('unavailable', 'not-committed'))
    ).toBe('unavailable');
    expect(deriveScopeFailureCategory(new ControlStoreNoSpaceError(new Error('disk full')))).toBe(
      'full'
    );
    expect(
      deriveScopeFailureCategory(
        new ControlStoreWorkerError('integrity', 'not-committed', undefined, undefined, null, {
          diagnostic: { stage: 'execute' },
        })
      )
    ).toBe('corrupt');
    expect(
      deriveScopeFailureCategory(
        new ControlStoreWorkerError('not-open', 'not-committed', undefined, undefined, null, {
          diagnostic: { stage: 'open' },
        })
      )
    ).toBe('corrupt');
    expect(
      deriveScopeFailureCategory(
        new BootConfigError('migration_unsupported_workspace', 'newer schema')
      )
    ).toBe('unsupported');
    expect(deriveScopeFailureCategory(new Error('membership mismatch'))).toBeUndefined();

    expect(classifyUnrecordedScopeFailure(new ControlStoreBusyError())).toBe('unavailable');
    expect(
      classifyUnrecordedScopeFailure(
        new ControlStoreWorkerError('integrity', 'not-committed', undefined, undefined, null, {
          diagnostic: { stage: 'open' },
        })
      )
    ).toBe('damage');
    expect(classifyUnrecordedScopeFailure(new Error('membership mismatch'))).toBe('unknown');
    expect(
      deriveScopeFailureCategory(
        new OperationError(
          'recovery_required',
          'Workspace configuration changed repeatedly before activation settled.',
          409
        )
      )
    ).toBeUndefined();
    expect(
      classifyUnrecordedScopeFailure(
        new OperationError(
          'recovery_required',
          'Workspace configuration changed repeatedly before activation settled.',
          409
        )
      )
    ).toBe('unknown');
    expect(
      classifyUnrecordedScopeFailure(
        new OperationError('recovery_required', 'Unattributed refusal.', 409, {
          cause: new Error('unknown-cause'),
        })
      )
    ).toBe('unknown');
    expect(
      classifyUnrecordedScopeFailure(
        new OperationError('recovery_required', 'Missing Workspace database.', 409, {
          cause: new ControlStoreWorkerError(
            'owner-missing',
            'not-committed',
            undefined,
            undefined,
            null,
            {
              diagnostic: { stage: 'open' },
            }
          ),
        })
      )
    ).toBe('damage');
  });
});
