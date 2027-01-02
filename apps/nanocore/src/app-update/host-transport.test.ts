// openkit-test-platform: posix
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';

import { APP_UPDATE_RECEIPT_LIMIT_BYTES } from './host-request.js';
import {
  assertAppUpdateSecretPath,
  assertAppUpdateSecretPathAsync,
  buildAppUpdateSshArgs,
  createAppUpdateReceiptTransport,
  createSshAppUpdateHostTransport,
  invokeAppUpdateHostChild,
} from './host-transport.js';

const CONFIG = {
  host: '127.0.0.1',
  identityFile: '/run/openkit/app-update/id_ed25519',
  knownHostsFile: '/run/openkit/app-update/known_hosts',
  port: 22,
  user: 'openkit-update',
};

const COMMIT = 'a'.repeat(40);
const DIGEST = `sha256:${'b'.repeat(64)}`;
const PREPARED_RECEIPT = {
  candidateBoot: null,
  candidateImageId: null,
  completedAt: null,
  error: null,
  expectedCurrentImageId: DIGEST,
  jobId: null,
  outcome: 'prepared' as const,
  predicates: null,
  preparedAt: '2026-09-10T00:00:00.000Z',
  previousAppRestored: null,
  previousBoot: null,
  previousImageId: null,
  requestId: '11111111-1111-4111-8111-111111111111',
  source: { appDigest: DIGEST, sourceCommit: COMMIT, tag: 'v0.1.0' },
  stage: 'prepared' as const,
  startedAt: null,
};

describe('app-update SSH transport', () => {
  it('builds a forced-command SSH vector with host-key verification and no forwarding', () => {
    const args = buildAppUpdateSshArgs(CONFIG);

    expect(args).toEqual(
      expect.arrayContaining([
        '-o',
        'BatchMode=yes',
        '-o',
        'IdentitiesOnly=yes',
        '-o',
        'StrictHostKeyChecking=yes',
        '-o',
        'ForwardAgent=no',
        '-o',
        'ClearAllForwardings=yes',
        '-o',
        'RequestTTY=no',
        '-p',
        '22',
        '--',
        'openkit-update@127.0.0.1',
      ])
    );
    expect(args.at(-1)).toBe('openkit-update@127.0.0.1');
    expect(args.join(' ')).not.toMatch(/docker|bash -c|SSH_ORIGINAL_COMMAND/);
  });

  it('rejects identity files inside Data Root (sync boot check and async request check)', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-app-update-key-'));
    const nested = join(dataRoot, 'secrets', 'id_ed25519');
    mkdirSync(join(dataRoot, 'secrets'));
    writeFileSync(nested, 'not-a-secret-key\n');

    expect(() => assertAppUpdateSecretPath(nested, dataRoot)).toThrow(/outside Data Root/);
    await expect(assertAppUpdateSecretPathAsync(nested, dataRoot)).rejects.toThrow(
      /outside Data Root/
    );
  });

  it('normalizes equivalent UUID casing when routing prepared receipts across target changes (B2)', async () => {
    const bootCalls: string[] = [];
    const nextCalls: string[] = [];
    const lowerId = '11111111-1111-4111-8111-abcdefabcdef';
    const upperId = lowerId.toUpperCase();
    const bootConfig = { ...CONFIG, host: '127.0.0.1' };
    const nextConfig = { ...CONFIG, host: '127.0.0.2' };
    let activeConfig = bootConfig;

    const router = createAppUpdateReceiptTransport(
      () => activeConfig,
      (cfg) => ({
        invoke: async (command) => {
          const log = cfg.host === '127.0.0.1' ? bootCalls : nextCalls;
          log.push(`${command.op}:${'requestId' in command ? command.requestId : 'prepare'}`);
          return {
            ok: true,
            status: {
              ...PREPARED_RECEIPT,
              requestId: 'requestId' in command ? command.requestId : lowerId,
            },
          };
        },
      })
    );

    // Change configured target after boot, prepare on the new target, then switch the active target again before status/start.
    activeConfig = nextConfig;
    const prepared = await router.invoke({
      op: 'prepare',
      expectedCurrentImageId: DIGEST,
      source: { appDigest: DIGEST, sourceCommit: COMMIT, tag: 'v0.1.0' },
    });
    expect(prepared.ok).toBe(true);
    activeConfig = bootConfig;

    // Both lowercase and uppercase status/start for that UUID route to the prepared target, never the later active target.
    expect((await router.invoke({ op: 'status', requestId: lowerId })).ok).toBe(true);
    expect((await router.invoke({ op: 'status', requestId: upperId })).ok).toBe(true);
    expect(
      (await router.invoke({ op: 'start', maintenanceConsent: true, requestId: upperId })).ok
    ).toBe(true);

    expect(bootCalls).toEqual([]);
    expect(nextCalls).toEqual([
      'prepare:prepare',
      `status:${lowerId}`,
      `status:${upperId}`,
      `start:${upperId}`,
    ]);
  });

  it('keeps the SSH transport serving when the identity file is missing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-app-update-missing-id-'));
    const knownHostsFile = join(dir, 'known_hosts');
    writeFileSync(knownHostsFile, '127.0.0.1 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample\n');
    try {
      const transport = createSshAppUpdateHostTransport(
        {
          ...CONFIG,
          identityFile: join(dir, 'openkit-missing-app-update-id'),
          knownHostsFile,
        },
        null
      );

      await expect(
        transport.invoke({ op: 'status', requestId: PREPARED_RECEIPT.requestId })
      ).resolves.toEqual({
        ok: false,
        code: 'app_update_unavailable',
        message: 'App-update SSH identity is not a usable regular file.',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('classifies a linked identity as unavailable without throwing from transport creation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-app-update-link-'));
    const target = join(dir, 'id_ed25519');
    const linked = join(dir, 'id_ed25519.link');
    const knownHostsFile = join(dir, 'known_hosts');
    writeFileSync(target, 'not-a-secret-key\n');
    writeFileSync(knownHostsFile, 'host-key\n');
    symlinkSync(target, linked);
    const transport = createSshAppUpdateHostTransport(
      {
        ...CONFIG,
        identityFile: linked,
        knownHostsFile,
      },
      null
    );

    const result = await transport.invoke({
      op: 'status',
      requestId: PREPARED_RECEIPT.requestId,
    });

    expect(result).toEqual({
      ok: false,
      code: 'app_update_unavailable',
      message: 'App-update SSH identity is not a usable regular file.',
    });
    expect(JSON.stringify(result)).not.toContain(linked);
  });

  it('rejects oversized stdout while it is still arriving', async () => {
    const child = createFakeHostChild();
    const pending = invokeAppUpdateHostChild(child, Buffer.from('{}\n'));

    child.stdout.write(Buffer.alloc(APP_UPDATE_RECEIPT_LIMIT_BYTES + 1, 0x78));

    await expect(pending).resolves.toEqual({
      ok: false,
      code: 'app_update_recovery_required',
      message: 'App-update host output exceeds the 64 KiB receipt limit.',
    });
    expect(child.killed).toBe(true);
  });

  it('ignores stdin EPIPE and still parses helper stdout', async () => {
    const child = createFakeHostChild();
    const pending = invokeAppUpdateHostChild(child, Buffer.from('{}\n'));
    const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });

    child.stdin.emit('error', epipe);
    child.stdout.write(Buffer.from(JSON.stringify(PREPARED_RECEIPT)));
    child.stdout.end();
    child.emit('close', 0);

    await expect(pending).resolves.toEqual({ ok: true, status: PREPARED_RECEIPT });
  });

  it.each([
    { exitCode: 1, signal: null },
    { exitCode: 255, signal: null },
    { exitCode: null, signal: 'SIGTERM' },
  ])(
    'records a pre-envelope exit without retaining stderr: $exitCode $signal',
    async ({ exitCode, signal }) => {
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const child = createFakeHostChild();
        const pending = invokeAppUpdateHostChild(child, Buffer.from('{}\n'));
        child.stderr.write(Buffer.alloc(APP_UPDATE_RECEIPT_LIMIT_BYTES * 2, 0x78));
        child.stderr.write('/private/host/helper.py token=fixture-secret\n');
        child.emit('close', exitCode, signal);

        await expect(pending).resolves.toEqual({
          ok: false,
          code: 'app_update_unavailable',
          message: 'App-update host helper returned no observation.',
        });
        expect(warning).toHaveBeenCalledExactlyOnceWith(
          'App-update host helper exited before its observation.',
          { code: 'app_update_helper_exit_before_envelope', exitCode, signal }
        );
      } finally {
        warning.mockRestore();
      }
    }
  );

  it.each([0, 1, 255])('keeps a written envelope authoritative on exit %s', async (exitCode) => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const envelope of [
        PREPARED_RECEIPT,
        {
          error: { code: 'app_update_busy', message: 'An App update is running.' },
          helperSha256: 'c'.repeat(64),
        },
      ]) {
        const child = createFakeHostChild();
        const pending = invokeAppUpdateHostChild(child, Buffer.from('{}\n'));
        child.stderr.write('/private/host/helper.py token=fixture-secret\n');
        child.stdout.write(JSON.stringify(envelope));
        child.emit('close', exitCode, null);

        await expect(pending).resolves.toEqual(
          envelope.error ? { ok: false, ...envelope.error } : { ok: true, status: envelope }
        );
      }
      expect(warning).not.toHaveBeenCalled();
    } finally {
      warning.mockRestore();
    }
  });
});

function createFakeHostChild() {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new PassThrough();
  const child = new EventEmitter() as EventEmitter & {
    killed: boolean;
    kill: (signal?: NodeJS.Signals) => boolean;
    stdin: PassThrough;
    stderr: PassThrough;
    stdout: PassThrough;
  };
  child.killed = false;
  child.stdin = stdin;
  child.stderr = stderr;
  child.stdout = stdout;
  child.kill = () => {
    child.killed = true;
    return true;
  };
  return child;
}
