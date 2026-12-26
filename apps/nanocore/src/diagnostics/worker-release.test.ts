import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReleaseBuildIdentitySchema } from '@openkit/app-api-schemas';
import { expect, it } from 'vitest';
import { pairedWorkerImage, readReleaseIdentity } from './release-identity.js';

it('keeps the complete Worker pair with its boot identity without extending diagnostics.app', () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-pair-'));
  const path = join(root, 'identity.json');
  const identity = { releaseTag: 'v0.2.0-rc.8', sourceCommit: 'a'.repeat(40) };
  const reference = `ghcr.io/example/openkit-worker-runtimes@sha256:${'b'.repeat(64)}`;
  const platforms = [
    { platform: 'linux/amd64', digest: `sha256:${'c'.repeat(64)}` },
    { platform: 'linux/arm64', digest: `sha256:${'d'.repeat(64)}` },
  ];
  try {
    const load = (workerImage: unknown) => {
      writeFileSync(path, JSON.stringify({ ...identity, workerImage }));
      return readReleaseIdentity(path);
    };
    const boot = load({ reference, platforms });
    expect(ReleaseBuildIdentitySchema.parse(boot)).toEqual(identity);
    for (const malformed of [
      undefined,
      { reference, platforms: platforms.slice(1) },
      { reference, platforms: [platforms[0], platforms[0]] },
      { reference: reference.replace('openkit-worker-runtimes', 'custom'), platforms },
    ])
      expect(pairedWorkerImage(load(malformed))).toBeNull();
    expect(pairedWorkerImage(boot)).toEqual({
      reference,
      platforms,
      releaseTag: identity.releaseTag,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
