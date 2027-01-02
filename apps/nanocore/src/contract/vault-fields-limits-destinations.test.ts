// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Caller,
  type Core,
  disposeCores,
  neverInReplies,
  ok,
  seedTeam,
  startCore,
  walkLiveTree,
} from '../test-support/core-process.js';
import { createMcpHttpStub, type McpHttpStub } from '../test-support/mcp-http-stub.js';
import {
  openOperator,
  placeVaultKey,
  presentCredential,
  registerTool,
} from '../test-support/stored-credentials.js';

/*
 * End-to-end HTTP contracts for multi-field Vault items, size/item limits, exact tool-server
 * destinations, HTTP redirect refusal, and clean Workspace export without values,
 * stop wishes or Host places. Anchors: A-VLT-9, A-VLT-10, A-VLT-32, A-VLT-33, A-EVD-12.
 */

let team: Awaited<ReturnType<typeof seedTeam>>;
let core: Core;
let operator: Caller;
let upstreamA: McpHttpStub;
let upstreamB: McpHttpStub;
let redirectServer: Server;
let redirectUrl: string;

beforeAll(async () => {
  team = await seedTeam();
  await placeVaultKey(team.dataRoot);
  upstreamA = await createMcpHttpStub({ toolNames: ['ping'] });
  upstreamB = await createMcpHttpStub({ toolNames: ['ping'] });
  redirectServer = createServer((_req, res) => {
    res.writeHead(302, { location: upstreamB.url });
    res.end();
  });
  await new Promise<void>((resolve) => redirectServer.listen(0, '127.0.0.1', resolve));
  const address = redirectServer.address();
  if (!address || typeof address === 'string') {
    throw new Error('Redirect server failed to bind a TCP port.');
  }
  redirectUrl = `http://127.0.0.1:${address.port}/mcp`;

  core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  operator = await openOperator(core, team.administrator);
});

afterAll(async () => {
  await disposeCores();
  await upstreamA?.close();
  await upstreamB?.close();
  if (redirectServer) {
    await new Promise<void>((resolve) => redirectServer.close(() => resolve()));
  }
});

describe('multi-field items, limits, and 512 KiB HTTP body cap (A-VLT-32)', () => {
  it.each(['declared', 'streamed'])(
    'accepts a %s secret request at 512 KiB and rejects the next byte',
    async (transfer) => {
      const material = `fixture-limit-${randomUUID()}`;
      neverInReplies(material, 'a stored secret');
      const input = JSON.stringify({
        workspaceId: team.workspaceId,
        secretKind: 'api-key',
        material,
      });
      // JSON whitespace reaches the transport limit without inflating the secret field.
      for (const size of [524_288, 524_289]) {
        const body = input + ' '.repeat(size - Buffer.byteLength(input));
        const reply = await core.request(
          '/api/app/operations/vault.secret-create',
          {
            headers: { 'content-type': 'application/json', 'x-openkit-request-id': randomUUID() },
            ...(transfer === 'declared'
              ? { body }
              : { body: new Blob([body]).stream(), duplex: 'half' }),
          },
          team.administrator.session
        );
        if (size === 524_288) {
          expect(ok(reply)).toMatchObject({ status: 'active' });
        } else {
          expect(reply.status).toBe(413);
          expect(reply.body).toMatchObject({ code: 'payload_too_large' });
        }
      }
    }
  );

  it('stores and replaces multi-field items with limits and rejects oversize HTTP bodies with 413', async () => {
    const { workspaceId, administrator } = team;
    const originA = new URL(upstreamA.url).origin;
    const originB = new URL(upstreamB.url).origin;
    const tokenVal = `fixture-multi-token-${randomUUID()}`;
    const certBytes = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02]);
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();

    const created = ok(
      await core.call(
        'vault.secret-create',
        {
          workspaceId,
          secretKind: 'api-key',
          displayName: 'Multi-field API item',
          fields: [
            { id: 'token', type: 'concealed', value: tokenVal },
            { id: 'cert', type: 'file', base64: certBytes.toString('base64') },
          ],
          workersMayHold: false,
          peopleMaySee: false,
          destinations: [originA],
          expiresAt,
        },
        administrator.session
      )
    );
    expect(created).toMatchObject({
      status: 'active',
      currentVersion: 1,
      displayName: 'Multi-field API item',
      fields: [
        { id: 'token', type: 'concealed' },
        { id: 'cert', type: 'file' },
      ],
      workersMayHold: false,
      peopleMaySee: false,
      destinations: [originA],
      expiresAt,
    });
    expect(JSON.stringify(created)).not.toContain(tokenVal);

    // Omitting `field` on a multi-field item is refused; naming `field` with an allowed destination succeeds.
    const missingField = await core.call(
      'vault.grant-create',
      { workspaceId, referenceId: created.referenceId, destination: originA },
      administrator.session
    );
    expect(missingField.status).toBe(400);

    const wrongDest = await core.call(
      'vault.grant-create',
      { workspaceId, referenceId: created.referenceId, field: 'token', destination: originB },
      administrator.session
    );
    expect(wrongDest.status).toBe(400);

    // This item has no destination list, so only its refusal to let a Worker hold it applies.
    const unlisted = ok(
      await core.call(
        'vault.secret-create',
        {
          workspaceId,
          secretKind: 'api-key',
          material: `fixture-unheld-${randomUUID()}`,
          workersMayHold: false,
        },
        administrator.session
      )
    );
    const workerHoldRefused = await core.call(
      'vault.grant-create',
      { workspaceId, referenceId: unlisted.referenceId, injectionPath: 'runtime-file' },
      administrator.session
    );
    expect(workerHoldRefused.status).toBe(400);

    const granted = ok(
      await core.call(
        'vault.grant-create',
        { workspaceId, referenceId: created.referenceId, field: 'token', destination: originA },
        administrator.session
      )
    );
    expect(granted).toMatchObject({ field: 'token', destination: originA, status: 'active' });

    // Replacing must supply the exact declared field IDs and types.
    const badRotate = await core.call(
      'vault.secret-rotate',
      {
        workspaceId,
        referenceId: created.referenceId,
        fields: [{ id: 'token', type: 'concealed', value: `rotated-${randomUUID()}` }],
      },
      administrator.session
    );
    expect(badRotate.status).toBe(400);

    const rotated = ok(
      await core.call(
        'vault.secret-rotate',
        {
          workspaceId,
          referenceId: created.referenceId,
          fields: [
            { id: 'token', type: 'concealed', value: `rotated-${randomUUID()}` },
            { id: 'cert', type: 'file', base64: Buffer.from([0x0a, 0x0b]).toString('base64') },
          ],
        },
        administrator.session
      )
    );
    expect(rotated.currentVersion).toBe(2);

    // Pre-parse HTTP body limit of 512 KiB rejects oversize secret payloads with 413 payload_too_large.
    const oversizeMaterial = 'a'.repeat(530 * 1024);
    const oversizeWs = await core.call(
      'vault.secret-create',
      { workspaceId, secretKind: 'api-key', material: oversizeMaterial },
      administrator.session
    );
    expect(oversizeWs.status).toBe(413);
    expect(oversizeWs.body).toMatchObject({ code: 'payload_too_large' });

    const oversizeServer = await core.call(
      'vault.server-mcp-secret-create',
      { material: oversizeMaterial },
      operator
    );
    expect(oversizeServer.status).toBe(413);
    expect(oversizeServer.body).toMatchObject({ code: 'payload_too_large' });
  });
});

describe('exact tool-server destination enforcement and redirect refusal (A-VLT-33)', () => {
  it('delivers only to the approved origin, refuses another endpoint origin, and refuses HTTP 302 redirects', async () => {
    const originA = new URL(upstreamA.url).origin;
    const originR = new URL(redirectUrl).origin;
    const secretVal = `fixture-dest-secret-${randomUUID()}`;

    const toolA = await registerTool(core, operator, { kind: 'server' }, upstreamA.url);
    const { referenceId } = ok(
      await core.call('vault.server-mcp-secret-create', { material: secretVal }, operator)
    );

    // Creating a non-connector tool-server grant without `destination` is refused.
    const missingDest = await core.call('vault.server-mcp-grant-create', { referenceId }, operator);
    expect(missingDest.status).toBe(400);

    // Grant bound to originA succeeds against originA.
    const { grantId: grantA } = ok(
      await core.call(
        'vault.server-mcp-grant-create',
        { referenceId, destination: originA },
        operator
      )
    );
    const okPreview = await presentCredential(core, operator, upstreamA, toolA, grantA);
    expect(okPreview.reply.status, okPreview.reply.raw).toBe(200);
    expect(okPreview.presented).toContain(`Bearer ${secretVal}`);

    // Register a second Server MCP tool at originB and attempt to present grantA -> refused before sending!
    const { readSet: secondBase } = ok(
      await core.call('administration.server-mcp-list', {}, operator)
    );
    const toolBCreated = ok(
      await core.call(
        'administration.server-mcp-create',
        {
          id: 'team-tool-b',
          displayName: 'Other server',
          allowedTools: [],
          declaration: { kind: 'http', endpoint: upstreamB.url },
          expectedReadSet: secondBase,
        },
        operator
      )
    );
    const toolB = {
      scope: { kind: 'server' as const },
      mcpId: 'team-tool-b',
      versionDigest: toolBCreated.versionDigest as string,
      readSet: ok(await core.call('administration.server-mcp-list', {}, operator)).readSet,
    };
    const wrongOriginPreview = await presentCredential(core, operator, upstreamB, toolB, grantA);
    expect(wrongOriginPreview.reply.status, wrongOriginPreview.reply.raw).toBeGreaterThanOrEqual(
      400
    );
    expect(wrongOriginPreview.presented).toEqual([]);

    // Register a tool at originR that returns HTTP 302 to upstreamB -> redirect fails and upstreamB never gets credentials!
    const { readSet: redirectBase } = ok(
      await core.call('administration.server-mcp-list', {}, operator)
    );
    const toolRCreated = ok(
      await core.call(
        'administration.server-mcp-create',
        {
          id: 'team-tool-redirect',
          displayName: 'Redirecting server',
          allowedTools: [],
          declaration: { kind: 'http', endpoint: redirectUrl },
          expectedReadSet: redirectBase,
        },
        operator
      )
    );
    const toolR = {
      scope: { kind: 'server' as const },
      mcpId: 'team-tool-redirect',
      versionDigest: toolRCreated.versionDigest as string,
      readSet: ok(await core.call('administration.server-mcp-list', {}, operator)).readSet,
    };
    const { grantId: grantR } = ok(
      await core.call(
        'vault.server-mcp-grant-create',
        { referenceId, destination: originR },
        operator
      )
    );
    const beforeB = upstreamB.observedHeaders.length;
    const redirectPreview = await presentCredential(core, operator, upstreamB, toolR, grantR);
    expect(redirectPreview.reply.status, redirectPreview.reply.raw).toBeGreaterThanOrEqual(400);
    expect(upstreamB.observedHeaders.slice(beforeB)).toEqual([]);
  });
});

describe('Workspace export excludes values and Host places (A-VLT-9, A-EVD-12)', () => {
  it('writes vault_use_records without values, holder places or stop wishes', async () => {
    const { workspaceId, administrator } = team;
    const originA = new URL(upstreamA.url).origin;
    const wsTool = await registerTool(
      core,
      operator,
      { kind: 'workspace', workspaceId },
      upstreamA.url
    );
    const wsSecret = `fixture-export-secret-${randomUUID()}`;
    const { referenceId } = ok(
      await core.call(
        'vault.secret-create',
        { workspaceId, secretKind: 'mcp-credential', material: wsSecret },
        administrator.session
      )
    );
    const { grantId } = ok(
      await core.call(
        'vault.grant-create',
        { workspaceId, referenceId, injectionPath: 'gateway-only', destination: originA },
        administrator.session
      )
    );
    const preview = await presentCredential(core, operator, upstreamA, wsTool, grantId);
    expect(preview.reply.status, preview.reply.raw).toBe(200);

    const exported = ok(
      await core.call('workspace.export', { workspaceId }, administrator.session)
    ) as { exportId: string; checkedFiles: string[] };
    expect(exported.checkedFiles).toContain('records/tables/vault_use_records.jsonl');

    const tree = await walkLiveTree(core.dataRoot);
    const useFile = tree.find(
      (entry) =>
        entry.kind === 'file' &&
        entry.path.includes(exported.exportId) &&
        entry.path.endsWith('records/tables/vault_use_records.jsonl')
    );
    expect(useFile).toBeDefined();
    const raw = await readFile(useFile!.path, 'utf8');
    expect(raw).not.toContain(wsSecret);
    const rows = raw
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(rows.length).toBeGreaterThanOrEqual(1);
    for (const row of rows) {
      expect(row).not.toHaveProperty('holder_place_json');
      expect(row).not.toHaveProperty('stop_requested_at');
    }
  });

  it('allows vault.secret-edit to strictly narrow limits or rename without replacing values and refuses equal or wider limits naming vault.secret-rotate (A-VLT-32)', async () => {
    const { workspaceId, administrator } = team;
    const created = ok(
      await core.call(
        'vault.secret-create',
        {
          workspaceId,
          secretKind: 'api-key',
          displayName: 'Editable Key',
          material: 'edit-secret-material-value',
          workersMayHold: true,
          peopleMaySee: true,
          destinations: ['https://a.example.com', 'https://b.example.com'],
          expiresAt: '2099-06-01T00:00:00.000Z',
        },
        administrator.session
      )
    );

    // Strictly narrowing limits + renaming succeeds without advancing material version.
    const narrowed = ok(
      await core.call(
        'vault.secret-edit',
        {
          workspaceId,
          referenceId: created.referenceId,
          displayName: 'Narrowed Key',
          workersMayHold: false,
          peopleMaySee: false,
          destinations: ['https://a.example.com'],
          expiresAt: '2099-03-01T00:00:00.000Z',
        },
        administrator.session
      )
    );
    expect(narrowed.currentVersion).toBe(1);
    expect(narrowed.displayName).toBe('Narrowed Key');
    expect(narrowed.workersMayHold).toBe(false);
    expect(narrowed.peopleMaySee).toBe(false);
    expect(narrowed.destinations).toEqual(['https://a.example.com']);
    expect(narrowed.expiresAt).toBe('2099-03-01T00:00:00.000Z');

    // Equal or wider values are refused with a clear sentence naming full replacement (`vault.secret-rotate`).
    for (const badEdit of [
      { workersMayHold: false },
      { workersMayHold: true },
      { peopleMaySee: true },
      { destinations: ['https://a.example.com'] },
      { destinations: ['https://a.example.com', 'https://b.example.com'] },
      { destinations: null },
      { expiresAt: '2099-03-01T00:00:00.000Z' },
      { expiresAt: '2099-09-01T00:00:00.000Z' },
      { expiresAt: null },
    ]) {
      const refused = await core.call(
        'vault.secret-edit',
        {
          workspaceId,
          referenceId: created.referenceId,
          ...badEdit,
        },
        administrator.session
      );
      expect(refused.status).toBe(400);
      expect(JSON.stringify(refused.body)).toMatch(/vault\.secret-rotate/i);
    }

    // Plain administrator Token without operations delegation is refused.
    const plainAdminToken = ok(
      await core.call(
        'token.create',
        {
          scope: 'server-admin',
          ownerUserId: administrator.userId,
          workspaceIds: [],
          expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
        },
        administrator.session
      )
    );
    const tokenRefused = await core.call(
      'vault.secret-edit',
      {
        workspaceId,
        referenceId: created.referenceId,
        displayName: 'Token Blocked',
      },
      { authorization: `Bearer ${plainAdminToken.token}` }
    );
    expect(tokenRefused.status).toBe(403);
  });
});
