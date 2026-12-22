import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allocateEntityId, PROTOCOL_VERSION } from '@openkit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import {
  seedDemoWorkspaceAuthority,
  seedDemoWorkspaceDataRoot,
} from '../../../tests/support/demo-data.mjs';
import { type NanoCoreHarness, removeDataRoot, startNanoCoreHarness } from './_lib/harness.js';

const cliPath = fileURLToPath(
  new URL('../../../skills/openkit-ops/scripts/openkit', import.meta.url)
);
let harness: NanoCoreHarness | null = null;
let administratorToken = '';

/** Minimal successful CLI envelope used by this acceptance story. */
type CliEnvelope = {
  ok: true;
  command: string;
  operation?: string;
  requestId?: string;
  data: Record<string, unknown>;
};

afterEach(async () => {
  const current = harness;
  harness = null;
  if (current) {
    await current.stop();
    await removeDataRoot(current.dataRoot);
  }
});

describe('OpenKit administrator CLI e2e', () => {
  it('diagnoses NanoCore and persists one public mutation', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'openkit-cli-admin-'));
    await seedDemoWorkspaceDataRoot(dataRoot);
    await seedDemoWorkspaceAuthority(dataRoot);
    const { createOpenKitAccessTokenSecret, hashOpenKitAccessTokenSecret } = await import(
      '../dist/auth/access-token.js'
    );
    const { applyAdminRecoveryOffMain } = await import('../dist/auth/identity-storage.js');
    const { shutdownAllCoreStorageClients } = await import('../dist/storage/core-write-entry.js');
    try {
      const secret = createOpenKitAccessTokenSecret();
      await applyAdminRecoveryOffMain(dataRoot, {
        requestId: randomUUID(),
        tokenId: allocateEntityId('tok'),
        ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
        tokenHash: hashOpenKitAccessTokenSecret(secret),
        issuedAt: new Date().toISOString(),
        expiresAt: '2099-01-01T00:00:00.000Z',
      });
      administratorToken = secret;
    } finally {
      await shutdownAllCoreStorageClients();
    }
    harness = await startNanoCoreHarness({
      coreMode: 'server',
      dataRoot,
      seedDemoWorkspace: false,
    });

    const doctor = await runCli(harness.baseUrl, ['doctor']);
    expect(doctor).toMatchObject({
      ok: true,
      command: 'doctor',
      data: {
        endpoint: harness.baseUrl,
        authentication: 'environment',
        nanocore: {
          serviceAvailability: 'available',
          productWorkReadiness: 'ready',
          updateReadiness: { state: 'unconfigured', qualification: 'prepare-required' },
          maintenanceSafety: {
            state: 'idle',
            observation: {
              state: 'idle',
              observedAt: expect.any(String),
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
          protocolVersion: PROTOCOL_VERSION,
        },
      },
    });
    expect(doctor.data.nanocore).not.toHaveProperty('ready');
    expect(doctor.requestId).toMatch(/^[0-9a-f-]{36}$/);

    const created = await runCliThroughCaptureFence(
      harness.baseUrl,
      ['ops', 'call', 'workspace.create', '--input', '-'],
      JSON.stringify({ name: 'CLI E2E Workspace' })
    );
    expect(created).toMatchObject({
      ok: true,
      command: 'ops.call',
      operation: 'workspace.create',
      data: { name: 'CLI E2E Workspace', kind: 'general', status: 'active' },
    });
    expect(created.requestId).toMatch(/^[0-9a-f-]{36}$/);

    const listed = await runCli(harness.baseUrl, ['ops', 'call', 'workspace.list', '--input', '-']);
    expect(listed).toMatchObject({
      ok: true,
      command: 'ops.call',
      operation: 'workspace.list',
    });
    expect(listed.data.items).toContainEqual(expect.objectContaining({ workspace: created.data }));
  }, 45_000);
});

/**
 * Runs the checked standalone CLI against one server-mode NanoCore process with a current administrator bearer.
 *
 * @param baseUrl NanoCore base URL.
 * @param args CLI arguments.
 * @param input Standard-input JSON.
 * @returns Parsed successful CLI envelope.
 */
/** Resends the first workspace write while startup capture still refuses it. */
async function runCliThroughCaptureFence(
  baseUrl: string,
  args: string[],
  input: string
): Promise<CliEnvelope> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    try {
      return await runCli(baseUrl, args, input);
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (!/workspace_frozen|temporarily frozen/.test(message) || Date.now() >= deadline) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
}

function runCli(baseUrl: string, args: string[], input = '{}'): Promise<CliEnvelope> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env: {
        ...process.env,
        OPENKIT_NANOCORE_URL: baseUrl,
        OPENKIT_NANOCORE_TOKEN: administratorToken,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timeout = setTimeout(() => child.kill('SIGKILL'), 10_000);
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
    });
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timeout);
      if (code !== 0) {
        reject(new Error(`OpenKit CLI failed with ${code ?? signal}: ${stderr || stdout}`));
        return;
      }
      expect(stderr).toBe('');
      resolve(JSON.parse(stdout) as CliEnvelope);
    });
    child.stdin.end(input);
  });
}
