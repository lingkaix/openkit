// openkit-test-platform: posix
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type JsonOperationId, OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { computeBootReadinessSnapshot, createBootId } from '../bootstrap/readiness.js';
import { createRuntimeConfigManager, loadStartupBootAndConfig } from '../config/runtime-config.js';
import {
  readBootReleaseIdentity,
  SOURCE_BUILD_WORKER_IMAGE,
} from '../diagnostics/release-identity.js';
import { FileStorageAdmission } from '../files/file-admission.js';
import {
  INTENTIONALLY_UNWIRED_OPERATIONS,
  isIntentionallyUnwiredOperation,
  unavailableOperations,
  unexpectedUnavailableOperations,
} from '../operation-invocation.js';
import { DEFAULT_FILE_RESERVE_BYTES } from '../storage/file-reserve.js';
import { ensureLayout } from '../storage/fs-layout.js';
import { disposeCores, fixtureRoot, startCore } from '../test-support/core-process.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { composeCore } from './compose.js';

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

afterAll(disposeCores);

describe('Core composition and unwired operation startup check', () => {
  it('pins every unwired JSON operation to a named, reasoned list and flags any unexpected omission', () => {
    const expectedIds = Object.keys(INTENTIONALLY_UNWIRED_OPERATIONS) as JsonOperationId[];
    for (const id of expectedIds) {
      expect(OPERATION_DEFINITIONS[id]?.binding).toBe('json');
      expect(INTENTIONALLY_UNWIRED_OPERATIONS[id]?.trim().length ?? 0).toBeGreaterThan(0);
      expect(isIntentionallyUnwiredOperation(id)).toBe(true);
    }

    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-compose-census-'));
    tempRoots.push(dataRoot);
    ensureLayout(dataRoot);
    const bootId = createBootId();
    const stopping = new AbortController();
    const vault = createVaultUnlockState({ dataRoot });
    const startup = loadStartupBootAndConfig({
      dataRoot,
      env: { OPENKIT_CORE_MODE: 'local' },
    });
    try {
      const composed = composeCore(
        {
          dataRoot,
          deploymentId: 'dep_123e4567-e89b-57d3-a456-426614174000',
          mode: 'local',
          bootId,
          releaseIdentity: readBootReleaseIdentity().build,
          releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
          runtimeConfig: createRuntimeConfigManager({
            dataRoot,
            initialSnapshot: startup.initialSnapshot,
            s2ConfigActive: startup.s2ConfigActive,
          }),
          vault,
          fileAdmission: new FileStorageAdmission(dataRoot, () =>
            BigInt(DEFAULT_FILE_RESERVE_BYTES)
          ),
          readiness: () => computeBootReadinessSnapshot({ bootId }),
          listenerPosture: () => ({
            app: {
              bindHost: '127.0.0.1',
              port: 0,
              loopback: true,
              tlsEnabled: false,
              certificateNotAfter: null,
            },
            nanoHost: null,
          }),
          shutdown: stopping.signal,
        },
        {}
      );

      // Both directions stay pinned: no unexpected unwired op, and no stale allowlist entry.
      expect([...composed.unavailable].sort()).toEqual([...expectedIds].sort());
      expect(unexpectedUnavailableOperations(composed.unavailable)).toEqual([]);
      expect(unexpectedUnavailableOperations([...composed.unavailable, 'caller.read'])).toEqual([
        'caller.read',
      ]);
      expect(unexpectedUnavailableOperations(unavailableOperations({}))).toContain('caller.read');
      expect(unexpectedUnavailableOperations(unavailableOperations({}))).toContain('action.read');
    } finally {
      vault.lock();
    }
  });

  it('prints no unwired-operation warning during a normal local start', async () => {
    const dataRoot = await fixtureRoot();
    const core = await startCore({ dataRoot, mode: 'local' });
    try {
      expect(core.output()).not.toContain('operations have no owner and answer 503');
    } finally {
      await core.stop();
    }
  });
});
