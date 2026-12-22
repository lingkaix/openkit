// openkit-test-platform: posix
import type { BootReadinessSnapshot } from '@openkit/app-api-schemas';
import { afterAll, describe, expect, it } from 'vitest';
import { OperationError } from '../operation-error.js';
import { disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { observeOperationalReadiness } from './readiness.js';

afterAll(async () => {
  await disposeCores();
});

const READY_BOOT: BootReadinessSnapshot = {
  bootId: 'boot_11111111-1111-4111-8111-111111111111',
  acceptingProductWork: true,
  overall: 'ready',
  subsystems: {
    config: { state: 'ready', reasons: [] },
    storage: { state: 'ready', reasons: [] },
    policy: { state: 'ready', reasons: [] },
    vault: { state: 'ready', reasons: [] },
    scheduler: { state: 'ready', reasons: [] },
    llmGateway: { state: 'ready', reasons: [] },
    knowledgeIndex: { state: 'ready', reasons: [] },
  },
};

describe('Diagnostics public contract (CLEAN-BASE-1222)', () => {
  it('serves diagnostics.app and diagnostics.setup for administrators over HTTP and refuses non-administrators', async () => {
    const team = await seedTeam();
    const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    try {
      const { administrator, member } = team;

      const appDiag = ok(await core.call('diagnostics.app', {}, administrator.session));
      expect(appDiag.service).toBe('nanocore');
      expect(appDiag.boot.acceptingProductWork).toBe(true);
      expect(appDiag.readiness).toMatchObject({
        serviceAvailability: 'available',
        productWork: 'ready',
        update: { state: 'unconfigured', qualification: 'prepare-required' },
        maintenanceSafety: {
          state: 'idle',
          observation: {
            state: 'idle',
            counts: {
              runningTurns: 0,
              pendingTurns: 0,
              queuedAdmissions: 0,
              openAttempts: 0,
              closingAttempts: 0,
              inFlightCommands: 0,
            },
          },
        },
        executionHost: {
          state: 'unconfigured',
          observedAt: null,
          observationAgeMs: null,
          liveProbe: false,
          freshEmpty: null,
        },
      });
      expect(appDiag.gateway.status).toBe('ok');
      expect(appDiag.capabilities).toContain('core.stream.replay');
      expect(appDiag.process.nodeVersion).toBeTruthy();

      const setupDiag = ok(await core.call('diagnostics.setup', {}, administrator.session));
      expect(setupDiag.service).toBe('nanocore');
      expect(setupDiag.server.mode).toBe('server');
      expect(setupDiag.server.dataRoot).toBe('configured');
      expect(Array.isArray(setupDiag.providers)).toBe(true);
      expect(Array.isArray(setupDiag.agents)).toBe(true);

      const memberApp = await core.call('diagnostics.app', {}, member.session);
      expect(memberApp.status, memberApp.raw).toBe(403);
      expect(memberApp.body?.code).toBe('deployment_admin_required');

      const memberSetup = await core.call('diagnostics.setup', {}, member.session);
      expect(memberSetup.status, memberSetup.raw).toBe(403);
      expect(memberSetup.body?.code).toBe('deployment_admin_required');
    } finally {
      await core.stop();
    }
  });

  it('projects unknown maintenanceSafety on unavailable preflight and independent executionHost readiness without live probes', async () => {
    const observedAt = '2026-12-22T12:00:00.000Z';
    const now = () => Date.parse('2026-12-22T12:00:05.000Z');
    const deploymentId = 'dep_019b1111-1111-7111-8111-111111111111';
    const physicalEpoch = 'hepoch_019b1111-1111-7111-8111-111111111111';

    const readyHost = await observeOperationalReadiness(
      {
        mode: 'server',
        nanoHostConfig: { identityId: 'nh_1', deploymentId },
        readNanoHostTargetAsync: async () => ({
          state: 'value',
          value: {
            identityId: 'nh_1',
            deploymentId,
            connectionGeneration: 3,
            physicalEpoch,
            ready: true,
            freshEmpty: false,
            predecessorFenced: true,
            observedAt,
          } as never,
        }),
        appUpdateTransport: {
          configured: true,
          invoke: async () => ({
            ok: false,
            code: 'app_update_unavailable',
            message: 'unused',
          }),
        },
        observeAppUpdatePreflight: async () => {
          throw new OperationError('app_update_unavailable', 'Observation unavailable.', 503);
        },
      },
      READY_BOOT,
      { now }
    );

    expect(readyHost).toEqual({
      serviceAvailability: 'available',
      productWork: 'ready',
      update: { state: 'configured', qualification: 'prepare-required' },
      maintenanceSafety: { state: 'unknown', observation: null },
      executionHost: {
        state: 'ready',
        observedAt,
        observationAgeMs: 5000,
        liveProbe: false,
        freshEmpty: false,
      },
    });
  });
});
