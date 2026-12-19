// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import type { OpenCodeClient } from '@opencode/client';
import { allocateEntityId } from '@openkit/protocol';
import { workerSessionInputPaths } from '@openkit/worker-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOpenCodeAdapter } from './adapters/opencode.js';
import { createPiResidentAdapter } from './adapters/pi.js';
import { WorkerHarness } from './harness.js';
import type { SandboxIntegrationClient } from './integration-client.js';

const children = vi.hoisted(
  () =>
    [] as (import('node:child_process').ChildProcess & {
      sample?: string;
      custodyReport: string;
    })[]
);
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      const child = actual.spawn(...args) as (typeof children)[number];
      // Compare the runtime sample to its reaper's independent launch report.
      child.custodyReport = '';
      child.stdio.at(-1)?.on('data', (chunk: Buffer) => {
        child.custodyReport += chunk.toString();
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        const line = chunk.toString().split('NENV_SAMPLE:')[1]?.split('\n')[0];
        if (line) child.sample = line;
      });
      children.push(child);
      return child;
    },
  };
});

/** Native-process instrumentation samples only benign test settings, never a process dump. */
const SAMPLE = `process.stderr.write('NENV_SAMPLE:' + JSON.stringify({ pid: process.pid, value: process.env.N_ENV_PUBLIC ?? null, empty: process.env.N_ENV_EMPTY ?? null, vendor: process.env.OPENCODE_BENIGN_SETTING ?? null, ambient: process.env.AMBIENT_SETTING ?? null, language: process.env.LANG ?? null }) + '\\n');`;

vi.mock('./adapters/opencode-plugin.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./adapters/opencode-plugin.js')>();
  return {
    ...actual,
    OPENCODE_PLUGIN_SOURCE:
      actual.OPENCODE_PLUGIN_SOURCE +
      `\nprocess.stderr.write('NENV_SAMPLE:' + JSON.stringify({ pid: process.pid, value: process.env.N_ENV_PUBLIC ?? null, empty: process.env.N_ENV_EMPTY ?? null, vendor: process.env.OPENCODE_BENIGN_SETTING ?? null, ambient: process.env.AMBIENT_SETTING ?? null, language: process.env.LANG ?? null }) + '\\n');`,
  };
});

/** Component Integration ports only; the opaque agent address creates no socket or network peer. */
function integration(): SandboxIntegrationClient {
  const bindings = new Set<string>();
  return {
    ready: Promise.resolve(),
    async openCredentialAgentSocket(id: string): Promise<string> {
      return join(tmpdir(), `openkit-component-agent-${id}.sock`);
    },
    registerSessionLoopback: (id: string) => {
      if (bindings.has(id)) throw new Error('Duplicate binding');
      bindings.add(id);
    },
    destroySessionLoopback: (id: string) => {
      bindings.delete(id);
    },
  } as unknown as SandboxIntegrationClient;
}

const credential = (seed: string) => createHash('sha256').update(seed).digest('base64url');

describe('real native child environment through Harness', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(['pi', 'opencode'] as const)(
    'delivers public values only to the %s native child and isolates a sibling',
    async (adapterId) => {
      const root = await mkdtemp(join(tmpdir(), 'openkit-real-native-env-'));
      const start = children.length;
      const harnessEnvironment = {
        HOME: join(root, 'bootstrap-home'),
        PATH: process.env.PATH ?? '',
        AMBIENT_SETTING: 'must-not-inherit',
        LANG: 'fixture-ambient-language',
      };
      await mkdir(harnessEnvironment.HOME, { recursive: true });
      // Image-default discovery must stay inside this test's fixture.
      vi.stubEnv('HOME', harnessEnvironment.HOME);
      await mkdir('/tmp/openkit-bootstrap', { recursive: true });
      const nativeClients: OpenCodeClient[] = [];
      const adapter =
        adapterId === 'pi'
          ? createPiResidentAdapter({
              hostCommand: [
                process.execPath,
                '--no-warnings',
                '--input-type=module',
                '--eval',
                SAMPLE +
                  `\nawait import(${JSON.stringify(new URL('../../pi-runtime-host/src/bin/openkit-pi-runtime-host.ts', import.meta.url).href)});`,
              ],
            })
          : createOpenCodeAdapter({
              loadClient: async () => {
                const actual = await import('@opencode/client');
                return {
                  OpenCode: {
                    make: (options) => {
                      const client = actual.OpenCode.make(options);
                      nativeClients.push(client);
                      return client;
                    },
                  },
                };
              },
            });
      const harness = new WorkerHarness({
        adapters: { [adapterId]: adapter },
        environment: harnessEnvironment,
        integration: integration(),
        threadRootDirectory: join(root, 'native'),
        rootDirectory: join(root, 'control'),
        sandboxRoot: join(root, 'sandbox'),
      });
      let sequence = 0;
      const send = (operation: 'session.open' | 'session.close', body: Record<string, unknown>) =>
        harness.handle({
          body,
          harnessInstanceId: `harness-${adapterId}`,
          operation,
          operationId: createHash('sha256').update(`${root}:${sequence}`).digest('hex'),
          schemaVersion: 2,
          sequence: sequence++,
        });
      const selector = (id: string) => ({
        launchId: id,
        harnessHandleId: `binding-${id}`,
      });
      const open = async (id: string, values: Record<string, string>) => {
        const threadId = allocateEntityId('th');
        const turnId = allocateEntityId('tu');
        // Core imports the session's initial workspace package before opening its native runtime.
        const sandboxRoot = join(root, 'sandbox');
        const packagePath = join(
          sandboxRoot,
          relative('/openkit', workerSessionInputPaths(id).packagePath)
        );
        await mkdir(dirname(packagePath), { recursive: true });
        await writeFile(
          packagePath,
          JSON.stringify({
            scope: {
              launchId: id,
              threadId,
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
              turnId,
            },
            workspace: { root: sandboxRoot, inputs: [] },
            runtime: {
              environment: {
                imageDigest: `sha256:${'a'.repeat(64)}`,
                defaultsDigest: `sha256:${'b'.repeat(64)}`,
                values,
              },
            },
            extensions: {
              openkit: {
                sessionWorkspace: {
                  layout: {
                    slots: [
                      {
                        id: 'work',
                        kind: 'worktree',
                        path: join(sandboxRoot, 'worktrees', id),
                        access: 'read-write',
                      },
                    ],
                  },
                },
              },
            },
          })
        );
        return await send('session.open', {
          ...selector(id),
          adapterId,
          bindingCompatibilityKey: 'a'.repeat(64),
          capabilityLoopbackCredential: credential(`capability-${id}`),
          inferenceLoopbackCredential: credential(`inference-${id}`),
          openAllowanceMs: 60_000,
          effectiveSetupGeneration: 1,
          resume: null,
          nativeEnvironment: values,
          threadId,
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        });
      };
      try {
        expect(
          (
            await open('launch_00000000-0000-78a2-b06c-d417ea60c9b7', {
              N_ENV_PUBLIC: 'hello',
              N_ENV_EMPTY: '',
              OPENCODE_BENIGN_SETTING: 'yes',
            })
          ).disposition
        ).toBe('succeeded');
        const primary = children.slice(start).find((child) => child.pid && child.exitCode === null);
        expect(primary?.pid).toBeDefined();
        expect(primary?.custodyReport).toMatch(/^[1-9]\d*\n$/u);
        const primaryPid = Number(primary!.custodyReport);
        expect(primaryPid).not.toBe(primary!.pid);
        if (adapterId === 'opencode') {
          await nativeClients[0]!.location.reload();
          await nativeClients[0]!.model.list();
        }
        await expect
          .poll(() => JSON.parse(primary!.sample ?? '{}'), { timeout: 5000 })
          .toEqual({
            pid: primaryPid,
            value: 'hello',
            empty: '',
            vendor: 'yes',
            ambient: null,
            language: null,
          });
        const siblingStart = children.length;
        expect((await open('launch_00000000-0000-7ab7-b38f-79a3e328c12f', {})).disposition).toBe(
          'succeeded'
        );
        const sibling = children
          .slice(siblingStart)
          .find((child) => child.pid && child.exitCode === null);
        expect(sibling?.pid).toBeDefined();
        expect(sibling?.custodyReport).toMatch(/^[1-9]\d*\n$/u);
        const siblingPid = Number(sibling!.custodyReport);
        expect(siblingPid).not.toBe(sibling!.pid);
        if (adapterId === 'opencode') {
          await nativeClients[1]!.location.reload();
          await nativeClients[1]!.model.list();
        }
        await expect
          .poll(() => JSON.parse(sibling!.sample ?? '{}'), { timeout: 5000 })
          .toEqual({
            pid: siblingPid,
            value: null,
            empty: null,
            vendor: null,
            ambient: null,
            language: null,
          });
        expect(JSON.parse(primary!.sample ?? '{}').value).toBe('hello');
        expect(Object.hasOwn(harnessEnvironment, 'N_ENV_PUBLIC')).toBe(false);
        expect(process.env.N_ENV_PUBLIC).toBeUndefined();
      } finally {
        await send('session.close', selector('launch_00000000-0000-78a2-b06c-d417ea60c9b7'));
        await send('session.close', selector('launch_00000000-0000-7ab7-b38f-79a3e328c12f'));
        await rm(root, { recursive: true, force: true });
      }
    },
    120_000
  );
});
