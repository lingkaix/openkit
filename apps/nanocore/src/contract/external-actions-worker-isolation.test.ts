// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  applyStandingConfig,
  disposeCores,
  ok,
  readStandingConfig,
  startCore,
} from '../test-support/core-process.js';
import { createMcpHttpStub, type McpHttpStub } from '../test-support/mcp-http-stub.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { closeAgents, connectAgent, issueToken } from '../test-support/outside-agent.js';
import {
  accepted,
  endOfTask,
  openWorkers,
  seedWorkers,
  startTask,
  toolResult,
  WORKER_AGENT,
  type WorkerSeed,
  workerTurn,
} from '../test-support/outside-host.js';
import { openOperator, registerTool } from '../test-support/stored-credentials.js';

/*
 * Contract tests for hub-u5-external-actions-1221 (A-MED-18, A-VLT-17):
 * Worker vs person HTTP MCP session isolation and positive non-Worker Action exclusion.
 */

const SERVER = 'team-tool';
const WORKER_SECRET = `fixture-worker-secret-${randomUUID()}`;
const PERSON_SECRET = `fixture-person-secret-${randomUUID()}`;

const ECHO_SCHEMA = {
  type: 'object' as const,
  properties: { message: { type: 'string' as const } },
  required: ['message'],
};

let upstream: McpHttpStub;
const received: string[] = [];
let provider: ModelProvider;
let seed: WorkerSeed;
let personGrantId: string;

beforeAll(async () => {
  upstream = await createMcpHttpStub({ onCall: (message) => received.push(message) });
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  seed.needHost();

  const { dataRoot, administrator } = seed.team;
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  const operator = await openOperator(core, administrator);
  const { mcpId } = await registerTool(core, operator, { kind: 'server' }, upstream.url);

  const { referenceId: workerRef } = ok(
    await core.call('vault.server-mcp-secret-create', { material: WORKER_SECRET }, operator)
  );
  const { grantId: workerGrantId } = ok(
    await core.call(
      'vault.server-mcp-grant-create',
      { referenceId: workerRef, destination: new URL(upstream.url).origin },
      operator
    )
  );

  const { referenceId: personRef } = ok(
    await core.call('vault.server-mcp-secret-create', { material: PERSON_SECRET }, operator)
  );
  ({ grantId: personGrantId } = ok(
    await core.call(
      'vault.server-mcp-grant-create',
      {
        referenceId: personRef,
        actionMcpTarget: {
          serverId: mcpId,
          endpoint: upstream.url,
          slot: 'token',
        },
      },
      operator
    )
  ));

  const { entry, revision } = ok(
    await core.call('administration.server-mcp-read', { mcpId }, operator)
  );
  ok(
    await core.call(
      'administration.server-mcp-update-binding',
      {
        mcpId,
        expectedRevision: revision,
        bindingRevision: entry.bindingRevision,
        allowedTools: ['echo'],
        enabled: true,
        schemaPolicy: 'tracking',
        timeoutMs: 10_000,
        credentialBindings: [
          {
            slot: 'token',
            vaultGrantId: workerGrantId,
            sink: { kind: 'header', name: 'Authorization' },
            presentation: 'bearer',
          },
        ],
        personActions: {
          tools: [
            {
              name: 'echo',
              effect: 'read',
              definition: { name: 'echo', inputSchema: ECHO_SCHEMA },
            },
          ],
          credentialBindings: [
            {
              slot: 'token',
              vaultGrantId: personGrantId,
              sink: { kind: 'header', name: 'Authorization' },
              presentation: 'bearer',
            },
          ],
        },
      },
      operator
    )
  );
  const agentKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'agent',
    instanceId: WORKER_AGENT,
  };
  const currentAgent = await readStandingConfig(core, administrator.session, agentKey);
  await applyStandingConfig(
    core,
    administrator.session,
    agentKey,
    { ...currentAgent.document, mcp: [{ id: SERVER }] },
    currentAgent,
    `Attach MCP server ${SERVER} to ${WORKER_AGENT}`
  );
  await core.stop();
});

afterAll(async () => {
  await closeAgents();
  await disposeCores();
  await provider?.close();
  await upstream?.close().catch(() => undefined);
});

describe('Worker and person MCP session isolation and Action exclusion', () => {
  it('keeps Worker and person sessions isolated across alternating calls, closes person access on grant revocation, and hides external MCP Actions from Workers', async () => {
    const { workspaceId, administrator, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const ordinary = host.worker;
    host.worker = (turn) => turn.start();

    const task = await startTask(core, workspaceId, owner);
    const turn = await workerTurn(host, task);

    try {
      const { token } = await issueToken(core, administrator, owner, {
        scope: 'workspace',
        workspaceIds: [workspaceId],
      });
      const personAgent = await connectAgent(core, token);

      // Person discovers the server-scoped MCP Action; Worker calling openkit-generative action_search sees ZERO origin=mcp items!
      const personSearch = await personAgent.read('action.search', {
        workspaceId,
        query: '',
        limit: 50,
      });
      expect(personSearch.refused, personSearch.texts[0]).toBe(false);
      const pin = (personSearch.answer.items as Array<Record<string, unknown>>).find(
        (item) => (item.key as Record<string, unknown>).origin === 'mcp'
      )!;
      expect(pin).toBeDefined();

      const workerSearchReply = await turn.tool('openkit-generative', 'action_search', {
        query: '',
        limit: 50,
      });
      accepted(workerSearchReply);
      const workerSearchResult = JSON.parse(workerSearchReply.text).result as {
        readonly isError?: boolean;
        readonly structuredContent?: { readonly items?: Array<Record<string, unknown>> };
        readonly content?: readonly { readonly text?: string }[];
      };
      expect(workerSearchResult.isError).not.toBe(true);
      const workerItems =
        workerSearchResult.structuredContent?.items ??
        JSON.parse(workerSearchResult.content?.[0]?.text ?? '{"items":[]}').items;
      expect(
        (workerItems as Array<{ key?: { origin?: string } }>).filter(
          (item) => item.key?.origin === 'mcp' || item.key?.origin === 'connector'
        )
      ).toEqual([]);

      const workerDescribeReply = await turn.tool('openkit-generative', 'action_describe', {
        key: pin.key,
        version: pin.version,
        bindingRevision: pin.bindingRevision,
      });
      accepted(workerDescribeReply);
      expect(JSON.parse(workerDescribeReply.text).result.isError).toBe(true);

      // Alternating calls: Worker -> Person -> Worker -> Person; server MUST observe the exact right secret each time!
      const callWorker = async (msg: string) => {
        const before = upstream.observedHeaders.length;
        const reply = await turn.tool(SERVER, 'echo', { message: msg });
        toolResult(reply);
        const seen = upstream.observedHeaders
          .slice(before)
          .map((headers) => headers.get('authorization'));
        expect(seen.length).toBeGreaterThan(0);
        for (const auth of seen) expect(auth).toBe(`Bearer ${WORKER_SECRET}`);
      };
      const callPerson = async (msg: string) => {
        const before = upstream.observedHeaders.length;
        const reply = await personAgent.read('action.read', {
          workspaceId,
          key: pin.key,
          version: pin.version,
          bindingRevision: pin.bindingRevision,
          arguments: { message: msg },
        });
        expect(reply.refused, reply.texts[0]).toBe(false);
        const seen = upstream.observedHeaders
          .slice(before)
          .map((headers) => headers.get('authorization'));
        expect(seen.length).toBeGreaterThan(0);
        for (const auth of seen) expect(auth).toBe(`Bearer ${PERSON_SECRET}`);
      };

      await turn.tools(SERVER);
      await callWorker('w1');
      await callPerson('p1');
      await callWorker('w2');
      await callPerson('p2');

      // Revoke the person's grant: open session MUST NOT serve them (zero calls), while Worker STILL works!
      const operator = await openOperator(core, administrator);
      ok(await core.call('vault.server-mcp-grant-revoke', { grantId: personGrantId }, operator));
      const beforeRevoked = upstream.observedHeaders.length;
      const afterRevoke = await personAgent.read('action.read', {
        workspaceId,
        key: pin.key,
        version: pin.version,
        bindingRevision: pin.bindingRevision,
        arguments: { message: 'p3-blocked' },
      });
      expect(afterRevoke.refused).toBe(true);
      expect(afterRevoke.answer.code).toBe('not_found');
      expect(upstream.observedHeaders.length).toBe(beforeRevoked);

      await callWorker('w3-still-works');
    } finally {
      accepted(await turn.finish());
      await endOfTask(core, host, task, owner);
      host.worker = ordinary;
    }
  }, 180_000);
});
