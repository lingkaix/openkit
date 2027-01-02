// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDefaultWorkerMcpGateway,
  type WorkerMcpGatewayServerInput,
} from '../capability/worker-mcp-gateway.js';
import { openBoundMcpCredentials } from '../runtime/team-tool-credentials.js';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { createMcpHttpStub } from '../test-support/mcp-http-stub.js';
import { closeAgents, connectAgent, issueToken } from '../test-support/outside-agent.js';
import { openOperator, placeVaultKey } from '../test-support/stored-credentials.js';
import { getGrantedReferenceOffMain, getVaultGrantOffMain } from '../vault/vault-storage.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';

/**
 * Contract proofs for M3 Sprint (#955, #1116, and ordinary /mcp connector check):
 * - #1116: Two personal accounts on one synthetic MCP server stay strictly isolated across
 *   session partitioning and mid-refresh revocation without crossing accounts.
 * - #955: Desktop /mcp Thread continuity across reconnects and isolated revocation of one
 *   desktop session Token without disrupting another active desktop session or Thread.
 * - Design §4: Ordinary /mcp caller runs action.connector-check with zero external contact.
 */

let team: Awaited<ReturnType<typeof seedTeam>>;
let core: Core;
let outboundProxy: HttpServer;
const outboundAttempts: string[] = [];

beforeAll(async () => {
  outboundProxy = createServer((req, res) => {
    outboundAttempts.push(`${req.method ?? 'GET'} ${req.url ?? ''}`);
    res.statusCode = 502;
    res.end();
  });
  outboundProxy.on('connect', (req, socket) => {
    outboundAttempts.push(`CONNECT ${req.url ?? ''}`);
    socket.destroy();
  });
  await new Promise<void>((resolve) => outboundProxy.listen(0, '127.0.0.1', resolve));
  const proxyPort = (outboundProxy.address() as AddressInfo).port;
  const proxyUrl = `http://127.0.0.1:${proxyPort}`;

  team = await seedTeam();
  await placeVaultKey(team.dataRoot);
  core = await startCore({
    dataRoot: await copyRoot(team.dataRoot),
    mode: 'server',
    env: {
      NODE_USE_ENV_PROXY: '1',
      HTTPS_PROXY: proxyUrl,
      HTTP_PROXY: proxyUrl,
      NO_PROXY: '127.0.0.1,localhost,::1',
    },
  });
});

afterAll(async () => {
  await closeAgents();
  await disposeCores();
  await new Promise<void>((resolve) => outboundProxy?.close(() => resolve()));
});

describe('M3 #1116 two personal accounts on one synthetic server', () => {
  it('partitions two personal accounts on one server and revokes account A mid-refresh without crossing or disrupting account B', async () => {
    const accountAToken = ['tok', 'account_a_personal_1'].join('_');
    const accountBToken = ['tok', 'account_b_personal_2'].join('_');
    const seenAuthorizations: string[] = [];
    let releaseAccountARefresh!: () => void;
    let notifyAccountAEntered!: () => void;
    const accountAEntered = new Promise<void>((resolve) => {
      notifyAccountAEntered = resolve;
    });
    const accountARefreshGate = new Promise<void>((resolve) => {
      releaseAccountARefresh = resolve;
    });
    let listCalls = 0;

    const stub = await createMcpHttpStub({
      toolNames: ['echo'],
      beforeList: async () => {
        listCalls += 1;
        // Hold Account A's first tools/list in flight so revocation hits mid-refresh.
        if (listCalls === 1) {
          notifyAccountAEntered();
          await accountARefreshGate;
        }
      },
      onCall: (message) => {
        seenAuthorizations.push(message);
      },
    });

    const dataRoot = await copyRoot(team.dataRoot);
    const caseCore = await startCore({ dataRoot, mode: 'server' });
    const operator = await openOperator(caseCore, team.administrator);
    const origin = new URL(stub.url).origin;
    const createAccount = async (material: string) => {
      const referenceId = ok(
        await caseCore.call(
          'vault.server-mcp-secret-create',
          { material, destinations: [origin] },
          operator
        )
      ).referenceId;
      const grantId = ok(
        await caseCore.call(
          'vault.server-mcp-grant-create',
          { referenceId, destination: origin },
          operator
        )
      ).grantId;
      return { referenceId, grantId };
    };
    const accountA = await createAccount(accountAToken);
    const accountB = await createAccount(accountBToken);
    await caseCore.stop();
    const vault = createVaultUnlockState({ dataRoot });
    await vault.unlock({ keyFilePath: join(dirname(team.dataRoot), 'vault-key') });
    const openAccount = (grantId: string) =>
      openBoundMcpCredentials(dataRoot, {
        actor: { kind: 'user', id: team.administrator.userId },
        requireCurrent: async (_slot, currentGrantId) => {
          const grant = await getVaultGrantOffMain(
            dataRoot,
            { ownerScope: 'server' },
            currentGrantId
          );
          const reference =
            grant && (await getGrantedReferenceOffMain(dataRoot, grant, team.administrator.userId));
          if (!grant || !reference) throw new Error('Server MCP grant is unavailable.');
          return { grant, reference, backend: vault.backend() };
        },
        callId: allocateEntityId('cap'),
        workspaceId: team.workspaceId,
        isShared: true,
        agentId: null,
        launchId: null,
        logEvent: 'test.m3-mcp',
        refusalCode: 'forbidden',
        refusalStatus: 403,
        refusalMessage: 'MCP credential is unavailable.',
        bindings: [
          {
            slot: 'token',
            vaultGrantId: grantId,
            sink: { kind: 'header', name: 'Authorization' },
            presentation: 'bearer',
          },
        ],
        endpoint: stub.url,
        operation: 'mcp.list-tools',
      });
    const openedA = await openAccount(accountA.grantId);
    const openedB = await openAccount(accountB.grantId);
    if (!openedA.material || !openedB.material) throw new Error('Missing account material.');
    const gateway = createDefaultWorkerMcpGateway({ dataRoot });
    const sharedServer: WorkerMcpGatewayServerInput['server'] = {
      id: 'shared-synthetic-mcp',
      scope: 'server',
      transport: {
        kind: 'http',
        endpoint: stub.url,
        headers: {},
      },
      timeoutMs: 10_000,
      packageRootDigest: null,
      catalogDigest: `sha256:${'b'.repeat(64)}`,
    };

    const accountAInput: WorkerMcpGatewayServerInput = {
      workspaceId: team.workspaceId,
      server: sharedServer,
      sessionPartition: 'person-action',
      accountPartition: 'usr_personal_a',
      credentialGrantIds: openedA.grantIds,
      credentialVersions: openedA.credentialVersions,
      credentials: openedA.material,
      recheckCredentials: openedA.recheckCredentials,
    };

    const accountBInput: WorkerMcpGatewayServerInput = {
      workspaceId: team.workspaceId,
      server: sharedServer,
      sessionPartition: 'person-action',
      accountPartition: 'usr_personal_b',
      credentialGrantIds: openedB.grantIds,
      credentialVersions: openedB.credentialVersions,
      credentials: openedB.material,
      recheckCredentials: openedB.recheckCredentials,
    };

    try {
      // Start Account A's listTools refresh (pauses on synthetic server).
      const accountARefresh = gateway.listTools(accountAInput);
      await accountAEntered;

      // Concurrently open Account B on the exact same server and catalog digest.
      const accountBTools = await gateway.listTools(accountBInput);
      expect(accountBTools.tools.map((tool) => tool.name)).toContain('echo');

      // Revoke ONLY Account A's grant while Account A's refresh is still in flight.
      const revokeA = gateway.closeCredentialGrants?.([accountA.grantId]) ?? Promise.resolve();
      releaseAccountARefresh();
      await Promise.allSettled([accountARefresh, revokeA]);

      // Account A's in-flight refresh MUST fail closed after revocation.
      await expect(accountARefresh).rejects.toThrow();

      // Account B MUST continue working seamlessly with its own credential and zero disruption.
      const accountBCall = await gateway.callTool({
        ...accountBInput,
        toolName: 'echo',
        arguments: { message: 'hello-from-b' },
      });
      expect(accountBCall.content).toBeDefined();
      expect(seenAuthorizations).toContain('hello-from-b');

      // Verify observed Authorization headers never crossed accounts on B's calls.
      const authHeaders = stub.observedHeaders
        .map((headers) => headers.get('authorization'))
        .filter((value): value is string => value !== null);
      expect(authHeaders).toContain(`Bearer ${accountBToken}`);
      // After revocation, the final call on the server carried Account B's token, never Account A's.
      expect(authHeaders[authHeaders.length - 1]).toBe(`Bearer ${accountBToken}`);

      // Changing only accountPartition with identical credentials must still open a distinct MCP session.
      const countInitializations = () =>
        stub.observed.filter((entry) => entry.endsWith('|POST|initialize')).length;
      const beforeSamePartition = countInitializations();
      await gateway.listTools(accountBInput);
      expect(countInitializations()).toBe(beforeSamePartition);
      const distinctPartitionInput: WorkerMcpGatewayServerInput = {
        ...accountBInput,
        accountPartition: 'usr_personal_b_other',
      };
      const distinctTools = await gateway.listTools(distinctPartitionInput);
      expect(distinctTools.tools.map((tool) => tool.name)).toContain('echo');
      expect(countInitializations()).toBe(beforeSamePartition + 1);
    } finally {
      releaseAccountARefresh();
      await gateway.close();
      await stub.close();
      vault.lock();
      await shutdownCoreStorageClient(dataRoot);
    }
  });
});

describe('M3 #955 desktop Thread continuity, isolated revocation, and ordinary /mcp connector check', () => {
  it('maintains Thread continuity across reconnects, isolates single-session token revocation, and allows ordinary /mcp action.connector-check without external contact', async () => {
    const tokenA = await issueToken(core, team.administrator, team.member, {
      scope: 'workspace',
      workspaceIds: [team.workspaceId],
      forMcpClient: true,
    });
    const tokenB = await issueToken(core, team.administrator, team.member, {
      scope: 'workspace',
      workspaceIds: [team.workspaceId],
      forMcpClient: true,
    });

    const desktopA1 = await connectAgent(core, tokenA.token);
    const desktopB = await connectAgent(core, tokenB.token);

    // Ordinary /mcp caller can run action.connector-check with zero persistence and zero contact.
    const outboundBeforeCheck = outboundAttempts.length;
    const checkReply = await desktopA1.read('action.connector-check', {
      workspaceId: team.workspaceId,
      entryId: 'issue-tracker',
      endpoint: 'https://api.example.test',
      declaration: {
        kind: 'http-openapi',
        authentication: { kind: 'header', headerName: 'Authorization', scheme: 'bearer' },
        connectionFields: [{ name: 'orgSlug', required: true, maxLength: 64 }],
        actions: [
          {
            id: 'list_tickets',
            purpose: 'List tickets for one project.',
            effect: 'read',
            objectType: 'ticket',
            targets: ['orgSlug'],
            dataClass: 'workspace',
            openapi: {
              method: 'GET',
              path: '/orgs/{org}/tickets',
              parameters: [
                { name: 'org', in: 'path', required: true, schema: { connectionField: 'orgSlug' } },
              ],
              response: {
                successStatus: [200],
                schema: {
                  type: 'object',
                  properties: {
                    items: {
                      type: 'array',
                      maxItems: 50,
                      items: { type: 'string', maxLength: 64 },
                    },
                  },
                  required: ['items'],
                },
              },
            },
          },
          {
            id: 'create_ticket',
            purpose: 'Create a ticket.',
            effect: 'write',
            objectType: 'ticket',
            targets: ['orgSlug', 'title'],
            dataClass: 'workspace',
            openapi: {
              method: 'POST',
              path: '/orgs/{org}/tickets',
              parameters: [
                { name: 'org', in: 'path', required: true, schema: { connectionField: 'orgSlug' } },
              ],
              requestBody: {
                contentType: 'application/json',
                schema: {
                  type: 'object',
                  properties: { title: { type: 'string', maxLength: 120 } },
                  required: ['title'],
                },
              },
              response: {
                successStatus: [201],
                schema: {
                  type: 'object',
                  properties: { id: { type: 'string', maxLength: 64 } },
                  required: ['id'],
                },
              },
            },
          },
        ],
      },
    });
    expect(checkReply.refused).toBe(false);
    const preview = checkReply.answer as {
      proposalDigest: string;
      actions: { id: string; effect: string }[];
      readSet: unknown;
      catalogRevision: unknown;
    };
    expect(preview.proposalDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    // Writes are listed before reads in compiled review preview.
    expect(preview.actions.map((action) => action.id)).toEqual(['create_ticket', 'list_tickets']);
    expect(preview.readSet).toBeNull();
    expect(preview.catalogRevision).toBeNull();
    expect(outboundAttempts.slice(outboundBeforeCheck)).toEqual([]);
    const searchAfterCheck = await desktopA1.read('action.search', {
      workspaceId: team.workspaceId,
      query: 'issue-tracker',
      limit: 50,
    });
    expect(searchAfterCheck.refused).toBe(false);
    expect((searchAfterCheck.answer as { items?: unknown[] }).items).toEqual([]);

    // Desktop session A creates a Thread and posts one message.
    const created = await desktopA1.call(
      'thread.create',
      { workspaceId: team.workspaceId, name: 'Desktop continuity check' },
      randomUUID()
    );
    expect(created.refused).toBe(false);
    const threadId = (created.answer as { id: string }).id;

    const firstMsg = await desktopA1.call(
      'thread.message-append',
      {
        workspaceId: team.workspaceId,
        threadId,
        text: 'Message one from desktop session A',
      },
      randomUUID()
    );
    expect(firstMsg.refused).toBe(false);

    // Reconnect a brand-new MCP client using tokenA and verify full Thread continuity.
    await desktopA1.client.close();
    const desktopA2 = await connectAgent(core, tokenA.token);
    const continued = await desktopA2.call(
      'thread.message-append',
      {
        workspaceId: team.workspaceId,
        threadId,
        text: 'Message two after reconnect on session A',
      },
      randomUUID()
    );
    expect(continued.refused).toBe(false);

    // Revoke ONLY tokenA; tokenB for the same person MUST stay completely unaffected.
    ok(
      await core.call(
        'credential.revoke',
        { kind: 'access-token', id: tokenA.tokenId },
        team.member.session
      )
    );

    // tokenA is refused immediately on /mcp.
    const rawRevoked = await core.send('/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokenA.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(rawRevoked.status).toBe(401);

    // tokenB (other desktop session of the same person) still reads and appends to the exact Thread.
    const readByB = await desktopB.use('thread_read', {
      workspaceId: team.workspaceId,
      threadId,
    });
    expect(readByB.refused).toBe(false);
    expect((readByB.answer as { id: string }).id).toBe(threadId);

    const msgByB = await desktopB.call(
      'thread.message-append',
      {
        workspaceId: team.workspaceId,
        threadId,
        text: 'Message three from surviving session B',
      },
      randomUUID()
    );
    expect(msgByB.refused).toBe(false);

    // Fresh tokenC resumes the same Thread cleanly.
    const tokenC = await issueToken(core, team.administrator, team.member, {
      scope: 'workspace',
      workspaceIds: [team.workspaceId],
      forMcpClient: true,
    });
    const desktopC = await connectAgent(core, tokenC.token);
    const itemsByC = await desktopC.read('thread.items', {
      workspaceId: team.workspaceId,
      threadId,
    });
    expect(itemsByC.refused).toBe(false);
    const messagesByC = (itemsByC.answer as { items: Array<{ type: string; text?: string }> }).items
      .filter((item) => item.type === 'user-message')
      .map((item) => item.text);
    expect(messagesByC).toEqual([
      'Message one from desktop session A',
      'Message two after reconnect on session A',
      'Message three from surviving session B',
    ]);
  });
});
