// openkit-test-platform: posix
import { randomBytes } from 'node:crypto';
import { readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { OPERATION_REGISTRY } from '@openkit/app-api-schemas';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Caller,
  type Core,
  disposeCores,
  ok,
  type Reply,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { createMcpHttpStub, type McpHttpStub } from '../test-support/mcp-http-stub.js';
import { PUBLISHED_OPERATIONS, publishedInput } from '../test-support/operation-inputs.js';

const CATALOG = OPERATION_REGISTRY as unknown as Readonly<
  Record<string, { readonly mutating: boolean }>
>;

let core: Core;
let upstream: McpHttpStub;
/** An administrator Token with the delegation for technical operations, which tool server changes need. */
let operator: Caller;
let team: Awaited<ReturnType<typeof seedTeam>>;
let keyFilePath: string;
let tool: { readonly mcpId: string; readonly versionDigest: string; readonly revision: number };
/** Every secret that a case gave to Core. */
const secrets: string[] = [];

function newSecret(): string {
  const secret = `fixture-secret-${randomBytes(12).toString('hex')}`;
  secrets.push(secret);
  return secret;
}

beforeAll(async () => {
  team = await seedTeam();
  // The administrator gives the encrypted Vault a key file outside the Data Root.
  keyFilePath = join(dirname(team.dataRoot), 'vault-key');
  await writeFile(keyFilePath, randomBytes(32), { mode: 0o600 });
  const path = join(team.dataRoot, 'config', 'server.jsonc');
  const config = JSON.parse(await readFile(path, 'utf8'));
  await writeFile(path, JSON.stringify({ ...config, vault: { encryptedFile: { keyFilePath } } }));
  upstream = await createMcpHttpStub();
  core = await start(team.dataRoot);

  const { session, userId } = team.administrator;
  const issued = ok(
    await core.call(
      'token.create',
      {
        scope: 'server-admin',
        workspaceIds: [],
        ownerUserId: userId,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
      session
    )
  );
  ok(
    await core.call(
      'token.set-delegation',
      { tokenId: issued.record.tokenId, enabled: true },
      session
    )
  );
  operator = { authorization: `Bearer ${issued.token}` };
  const { revision } = ok(await core.call('administration.server-mcp-list', {}, operator));
  const mcpId = 'team-tool';
  ok(
    await core.call(
      'administration.server-mcp-create',
      {
        id: mcpId,
        displayName: 'Team tool',
        allowedTools: [],
        declaration: { kind: 'http', endpoint: upstream.url },
        expectedRevision: revision,
      },
      operator
    )
  );
  const read = ok(await core.call('administration.server-mcp-read', { mcpId }, operator));
  tool = { mcpId, versionDigest: read.entry.currentVersionDigest, revision: read.revision };
}, 120_000);

afterAll(async () => {
  await disposeCores();
  await upstream?.close();
});

function start(dataRoot: string): Promise<Core> {
  return startCore({ dataRoot, mode: 'server' });
}

async function administer(operation: string, input: Readonly<Record<string, unknown>>) {
  return ok(await core.call(operation, input, operator));
}

async function storeSecret(): Promise<{ readonly referenceId: string; readonly secret: string }> {
  const secret = newSecret();
  const stored = await administer('vault.server-mcp-secret-create', { material: secret });
  expect(stored.status).toBe('active');
  return { referenceId: stored.referenceId, secret };
}

async function grant(referenceId: string, terms = {}): Promise<string> {
  const issued = await administer('vault.server-mcp-grant-create', { referenceId, ...terms });
  return issued.grantId;
}

/** Asks the upstream tool server for its tools, with the credential that this grant allows. */
async function useGrant(vaultGrantId: string): Promise<{
  readonly reply: Reply;
  readonly presented: readonly (string | null)[];
}> {
  const before = upstream.observedHeaders.length;
  const reply = await core.call(
    'administration.mcp-discovery-preview',
    {
      catalogScope: { kind: 'server' },
      mcpId: tool.mcpId,
      versionDigest: tool.versionDigest,
      expectedRevision: tool.revision,
      expectedBindingRevision: null,
      credentialBindings: [
        {
          slot: 'token',
          vaultGrantId,
          sink: { kind: 'header', name: 'Authorization' },
          presentation: 'bearer',
        },
      ],
      timeoutMs: 10_000,
    },
    operator
  );
  const presented = upstream.observedHeaders
    .slice(before)
    .map((headers) => headers.get('authorization'));
  return { reply, presented };
}

async function expectUsable(grantId: string, secret: string): Promise<void> {
  const { reply, presented } = await useGrant(grantId);
  ok(reply);
  expect(presented.length).toBeGreaterThan(0);
  expect(new Set(presented)).toEqual(new Set([`Bearer ${secret}`]));
}

/** The use is refused before anything reaches the upstream server. */
async function expectRefused(grantId: string): Promise<void> {
  const { reply, presented } = await useGrant(grantId);
  expect(reply.status, reply.raw).toBeGreaterThanOrEqual(400);
  expect(presented).toEqual([]);
}

/** The use is refused, and a crash does not bring it back. */
async function expectUnusable(grantId: string): Promise<void> {
  await expectRefused(grantId);
  await core.kill();
  core = await start(core.dataRoot);
  await expectRefused(grantId);
}

describe('a stored secret', () => {
  it('reaches the intended server while its grant is current, also after a crash', async () => {
    // A-VLT-3, A-VLT-7
    const { referenceId, secret } = await storeSecret();
    const grantId = await grant(referenceId);
    await expectUsable(grantId, secret);
    await core.kill();
    core = await start(core.dataRoot);
    await expectUsable(grantId, secret);
  });

  it('is not usable from the moment that its grant is revoked, while another grant stays usable', async () => {
    // A-VLT-8, A-VLT-13
    const { referenceId, secret } = await storeSecret();
    const [revoked, kept] = [await grant(referenceId), await grant(referenceId)];
    await expectUsable(revoked, secret);
    await administer('vault.server-mcp-grant-revoke', { grantId: revoked });
    await expectUnusable(revoked);
    await expectUsable(kept, secret);
  });

  it('is not usable through any grant after the secret itself is revoked', async () => {
    // A-VLT-7, A-VLT-13, A-VLT-15
    const { referenceId } = await storeSecret();
    const grantId = await grant(referenceId);
    await administer('vault.server-mcp-secret-revoke', { referenceId });
    await expectUnusable(grantId);
    const reply = await core.call('vault.server-mcp-grant-create', { referenceId }, operator);
    expect(reply.status).toBeGreaterThanOrEqual(400);
  });

  it('is not usable after its grant expires', async () => {
    // A-VLT-14
    const { referenceId, secret } = await storeSecret();
    const lifetime = 4000;
    const grantId = await grant(referenceId, {
      expiresAt: new Date(Date.now() + lifetime).toISOString(),
    });
    await expectUsable(grantId, secret);
    await new Promise((resolve) => setTimeout(resolve, lifetime));
    await expectUnusable(grantId);
  });

  it('is not usable for a purpose that its narrowed grant leaves out', async () => {
    // A-VLT-3, A-VLT-8
    const { referenceId, secret } = await storeSecret();
    const grantId = await grant(referenceId);
    await expectUsable(grantId, secret);
    const narrow = (targetCapabilityId: string) =>
      core.call(
        'vault.server-mcp-grant-narrow',
        { grantId, constraints: { targetCapabilityId } },
        operator
      );
    ok(await narrow('mcp.call-tool'));
    await expectUnusable(grantId);
    expect((await narrow('mcp.list-tools')).status).toBeGreaterThanOrEqual(400);
    await expectRefused(grantId);
  });

  it('is not usable while the Vault is locked or has no key, and is usable again afterwards', async () => {
    // A-VLT-15
    const { referenceId, secret } = await storeSecret();
    const grantId = await grant(referenceId);
    ok(await core.call('vault.lock', {}, team.administrator.session));
    await expectRefused(grantId);
    ok(await core.call('vault.unlock', {}, team.administrator.session));
    await expectUsable(grantId, secret);

    await core.stop();
    await rename(keyFilePath, `${keyFilePath}.away`);
    core = await start(core.dataRoot);
    await expectRefused(grantId);
    await core.stop();
    await rename(`${keyFilePath}.away`, keyFilePath);
    core = await start(core.dataRoot);
    await expectUsable(grantId, secret);
  });

  it('is managed by an administrator only', async () => {
    // A-POL-60
    const { referenceId, secret } = await storeSecret();
    const grantId = await grant(referenceId);
    const { workspaceId, owner, member } = team;
    for (const caller of [owner.session, member.session, {}])
      for (const [operation, input] of [
        ['vault.server-mcp-secret-create', { material: newSecret() }],
        ['vault.server-mcp-secret-rotate', { referenceId, material: newSecret() }],
        ['vault.server-mcp-secret-revoke', { referenceId }],
        ['vault.server-mcp-grant-create', { referenceId }],
        ['vault.server-mcp-grant-revoke', { grantId }],
        ['vault.server-mcp-reference-list', {}],
        ['vault.server-mcp-grant-list', {}],
        ['vault.secret-create', { workspaceId, secretKind: 'api-key', material: newSecret() }],
        ['vault.lock', {}],
      ] as const) {
        const reply = await core.call(operation, input, caller);
        expect([401, 403], `${operation}: ${reply.raw}`).toContain(reply.status);
      }
    await expectUsable(grantId, secret);
  });

  it('is replaced by a rotation, and the former value is not used again', async () => {
    // A-VLT-12
    const { referenceId, secret } = await storeSecret();
    const grantId = await grant(referenceId);
    await expectUsable(grantId, secret);
    const next = newSecret();
    const rotated = await administer('vault.server-mcp-secret-rotate', {
      referenceId,
      material: next,
    });
    expect(rotated.referenceId).toBe(referenceId);
    await expectUsable(grantId, next);
  });

  it('never appears in a reply, in the process output or in a file of the Data Root', async () => {
    // A-VLT-6, A-VLT-24, A-VLT-25, A-STO-119
    const { workspaceId, owner, administrator } = team;
    const material = newSecret();
    await administer('vault.secret-create', { workspaceId, secretKind: 'api-key', material });
    const { referenceId } = await storeSecret();
    await useGrant(await grant(referenceId));
    const needles = secrets.flatMap((secret) => [
      secret,
      Buffer.from(secret).toString('base64').replace(/=+$/, ''),
      Buffer.from(secret).toString('hex'),
    ]);
    const shows = (text: string) => needles.some((needle) => text.includes(needle));

    const listed = await administer('vault.server-mcp-reference-list', {});
    expect(JSON.stringify(listed)).toContain(referenceId);
    const fixed = { workspaceId, referenceId, mcpId: tool.mcpId, limit: 50 };
    const callers: readonly Caller[] = [operator, administrator.session, owner.session];
    for (const operation of PUBLISHED_OPERATIONS)
      if (!operation.query.length && CATALOG[operation.id]?.mutating === false)
        for (const caller of callers) {
          const reply = await core.call(operation.id, publishedInput(operation, fixed), caller);
          expect(shows(reply.raw), operation.id).toBe(false);
        }
    expect(shows(core.output()), 'process output').toBe(false);
    await core.stop();
    for (const entry of await readdir(core.dataRoot, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = join(entry.parentPath, entry.name);
      expect(shows(await readFile(path, 'latin1')), path).toBe(false);
    }
    core = await start(core.dataRoot);
  }, 120_000);
});
