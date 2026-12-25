// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { copyRoot, disposeCores, ok, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  eventually,
  openWorkers,
  preparationOfTheImage,
  seedWorkers,
  type WorkerSeed,
} from '../test-support/outside-host.js';

const AGENT_FILE = 'agents/codex.agent.jsonc';
const EMPTY_BUILD_CONTEXT_REF = 'build-context://empty/v1';
const EMPTY_BUILD_CONTEXT_DIGEST =
  'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const DOCKERFILE_LIMIT_BYTES = 262_144;

function sha256(content: string): string {
  return `sha256:${createHash('sha256').update(content, 'utf8').digest('hex')}`;
}

function makeBuildDeclaration(content: string) {
  return {
    arguments: {},
    contextDigest: EMPTY_BUILD_CONTEXT_DIGEST,
    contextRef: EMPTY_BUILD_CONTEXT_REF,
    egress: [{ host: 'registry.npmjs.org', port: 443 }],
    input: {
      content,
      digest: sha256(content),
      kind: 'dockerfile' as const,
    },
    kind: 'build' as const,
    layerLimit: 16,
    outputLimitBytes: 1_073_741_824,
    timeLimitSeconds: 600,
  };
}

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
}, 300_000);

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

describe('dockerfile-limit-1225', () => {
  it('refuses a 300,000-byte Dockerfile immediately at worker-environment.prepare with both real size and limit', async () => {
    // A-PRT-114, dockerfile-limit-1225
    const { administrator } = seed.team;
    const { core, host } = await openWorkers(seed);
    const base = await preparationOfTheImage(core, administrator);

    const prefix = 'FROM node:24\n# ';
    const oversizedContent = prefix + 'a'.repeat(300_000 - Buffer.byteLength(prefix, 'utf8'));
    expect(Buffer.byteLength(oversizedContent, 'utf8')).toBe(300_000);

    const reply = await core.call(
      'worker-environment.prepare',
      {
        ...base,
        declaration: makeBuildDeclaration(oversizedContent),
      },
      administrator.session
    );

    expect(reply.status).toBe(400);
    expect(reply.body).toMatchObject({
      code: 'invalid_request',
      message: expect.stringMatching(/300000.*262144|262144.*300000/),
    });
    expect(host.openImages).toBe(0);
    expect(host.reported.filter((line) => line.startsWith('image '))).toHaveLength(0);
  }, 120_000);

  it('enforces the 262,144-byte UTF-8 limit for multi-byte characters and accepts exact 262,144 bytes', async () => {
    // A-PRT-114, dockerfile-limit-1225
    const { administrator } = seed.team;
    const { core, host } = await openWorkers(seed);
    const base = await preparationOfTheImage(core, administrator);

    const prefix = 'FROM node:24\n# ';
    const multiByteContent = prefix + 'é'.repeat(150_000);
    const multiByteLen = Buffer.byteLength(multiByteContent, 'utf8');
    expect(multiByteContent.length).toBeLessThanOrEqual(DOCKERFILE_LIMIT_BYTES);
    expect(multiByteLen).toBeGreaterThan(DOCKERFILE_LIMIT_BYTES);

    const refused = await core.call(
      'worker-environment.prepare',
      {
        ...base,
        declaration: makeBuildDeclaration(multiByteContent),
      },
      administrator.session
    );
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({
      code: 'invalid_request',
      message: expect.stringContaining(String(multiByteLen)),
    });
    expect(String((refused.body as { message?: string }).message)).toContain(
      String(DOCKERFILE_LIMIT_BYTES)
    );

    const exactContent =
      prefix + 'a'.repeat(DOCKERFILE_LIMIT_BYTES - Buffer.byteLength(prefix, 'utf8'));
    expect(Buffer.byteLength(exactContent, 'utf8')).toBe(DOCKERFILE_LIMIT_BYTES);

    const accepted = ok(
      await core.call(
        'worker-environment.prepare',
        {
          ...base,
          declaration: makeBuildDeclaration(exactContent),
        },
        administrator.session
      )
    );
    const turn = {
      workspaceId: accepted.workspaceId,
      threadId: base.administrationThreadId,
      turnId: accepted.turnId,
    };
    const resolved = await eventually(
      'exact 262,144-byte Dockerfile preparation settles',
      async () => {
        const { preparation } = ok(await core.call('turn.read', turn, administrator.session));
        return preparation && preparation.state !== 'pending' ? preparation : undefined;
      },
      host
    );
    expect(resolved.state).toBe('resolved');
  }, 120_000);

  it('still starts and reads an already-stored Agent configuration containing a 300,000-byte Dockerfile (DA-1, DA-2)', async () => {
    // DA-1, DA-2, dockerfile-limit-1225
    const { administrator } = seed.team;
    const dataRoot = await copyRoot(seed.team.dataRoot);
    const agentPath = join(dataRoot, 'config', AGENT_FILE);
    const existing = JSON.parse(await readFile(agentPath, 'utf8')) as Record<string, unknown>;
    const prefix = 'FROM node:24\n# ';
    const oversizedContent = prefix + 'a'.repeat(300_000 - Buffer.byteLength(prefix, 'utf8'));
    const updated = {
      ...existing,
      runtime: {
        ...(existing.runtime as Record<string, unknown>),
        image: makeBuildDeclaration(oversizedContent),
      },
    };
    await writeFile(agentPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');

    const core = await startCore({ dataRoot, mode: 'server', identified: true });
    const fileRead = ok(
      await core.call('runtime.file-read', { id: AGENT_FILE }, administrator.session)
    );
    expect(fileRead.file.id).toBe(AGENT_FILE);
    expect(Buffer.byteLength(fileRead.content, 'utf8')).toBeGreaterThan(300_000);

    const agentRead = ok(
      await core.call('agent.read', { agentId: String(existing.id) }, administrator.session)
    );
    expect(agentRead.id).toBe(existing.id);
  }, 120_000);
});
