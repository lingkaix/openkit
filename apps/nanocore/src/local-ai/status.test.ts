// openkit-test-platform: posix
import { existsSync } from 'node:fs';
import { unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { disposeCores, fixtureRoot, ok, startCore } from '../test-support/core-process.js';
import { LOCAL_SPEECH_MODEL_ID } from './profiles.js';
import { writeLocalAiState } from './store.js';
import { LocalAiSupervisor } from './supervisor.js';

afterAll(disposeCores);

it('reads local AI status without starting a program or holding up a configuration read', async () => {
  const root = await fixtureRoot();
  const script = '#!/bin/sh\n: > "$PROBE/started"\nsleep 3\n: > "$PROBE/finished"\n';
  await writeFile(join(root, 'ffmpeg'), script, { mode: 0o700 });
  const core = await startCore({
    dataRoot: join(root, 'data'),
    env: { PATH: `${root}:${process.env.PATH}`, PROBE: root },
  });
  const started = () => existsSync(join(root, 'started'));
  const begin = performance.now();
  const statusPromise = core.call('local-ai.status').then((res) => ({
    res,
    elapsed: Math.round(performance.now() - begin),
  }));
  const configPromise = core
    .call('config.read', {
      key: { scopeKind: 'server', ownerId: 'server', kind: 'gateway', instanceId: 'default' },
    })
    .then((res) => ({
      res,
      elapsed: Math.round(performance.now() - begin),
    }));
  const [statusResult, configResult] = await Promise.all([statusPromise, configPromise]);
  ok(statusResult.res);
  ok(configResult.res);
  const waited = existsSync(join(root, 'finished'));
  await core.stop();
  expect(
    { started: started(), waited },
    `local-ai.status took ${statusResult.elapsed} ms and config.read took ${configResult.elapsed} ms`
  ).toEqual({
    started: false,
    waited: false,
  });
  expect(statusResult.elapsed).toBeLessThan(2000);
  expect(configResult.elapsed).toBeLessThan(2000);
}, 60_000);

it('distinguishes a failed ffmpeg check from a missing program on restore and enable', async () => {
  const dataRoot = await fixtureRoot();
  const executable = join(dataRoot, 'ffmpeg');
  await writeFile(executable, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const backendId = 'sherpa-onnx-asr';
  writeLocalAiState(dataRoot, {
    schemaVersion: 1,
    backends: {
      [backendId]: {
        enabled: true,
        selectedModelId: LOCAL_SPEECH_MODEL_ID,
        threads: 4,
        licenseAcceptedAt: '2026-11-07T00:00:00.000Z',
      },
    },
  });
  vi.stubEnv('PATH', dataRoot);
  const supervisor = new LocalAiSupervisor({ dataRoot });
  const phase = () =>
    supervisor.status().backends.find((row) => row.backendId === backendId)?.phase;
  const enable = () => supervisor.enable({ backendId, acceptLicense: true });
  try {
    await supervisor.checkHealth();
    expect(phase()).toBe('error');
    await expect(enable()).rejects.toMatchObject({
      code: 'local_ai_failed',
      message: 'The ffmpeg check failed.',
    });
    expect(phase()).toBe('error');
    await unlink(executable);
    await expect(enable()).rejects.toMatchObject({ code: 'ffmpeg_missing' });
    expect(phase()).toBe('ffmpeg_missing');
  } finally {
    vi.unstubAllEnvs();
    await supervisor.close();
  }
});
