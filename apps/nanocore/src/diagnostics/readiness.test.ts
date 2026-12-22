// openkit-test-platform: posix
// Internal test (V-9): exercises diagnostics/readiness.ts directly without HTTP composition.
import type { BootReadinessSnapshot } from '@openkit/app-api-schemas';
import { describe, expect, it } from 'vitest';
import { OperationError } from '../operation-error.js';
import { observeOperationalReadiness } from './readiness.js';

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

describe('Operational readiness projection (internal)', () => {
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

  it('projects unknown executionHost readiness with null age and null freshEmpty when observation timestamp is in the future', async () => {
    const futureObservedAt = '2026-12-22T12:01:00.000Z';
    const now = () => Date.parse('2026-12-22T12:00:05.000Z');
    const deploymentId = 'dep_019b1111-1111-7111-8111-111111111111';
    const physicalEpoch = 'hepoch_019b1111-1111-7111-8111-111111111111';

    const futureHost = await observeOperationalReadiness(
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
            freshEmpty: true,
            predecessorFenced: true,
            observedAt: futureObservedAt,
          } as never,
        }),
      },
      READY_BOOT,
      { now }
    );

    expect(futureHost.executionHost).toEqual({
      state: 'unknown',
      observedAt: futureObservedAt,
      observationAgeMs: null,
      liveProbe: false,
      freshEmpty: null,
    });
  });
});
