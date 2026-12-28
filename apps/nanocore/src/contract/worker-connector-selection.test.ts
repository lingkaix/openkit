// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GeneralConnectorDeclaration } from '@openkit/config-schema/action-declaration';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { readSupplyPolicy } from '../catalog/connector-review.js';
import { selectConnectorOffMain, stageConnectorOffMain } from '../catalog/supply-storage.js';
import {
  convertA1DataRootInStaging,
  type StoppedRootSqlRunner,
} from '../config/a1-root-converter.js';
import { agentKindDescriptor } from '../config/config-kind-descriptors.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { readConfigHeadInTx } from '../config/config-spine-sql.js';
import {
  compileServerPolicy,
  readAdmittedPolicyDocumentOffMain,
  registerLoadedServerPolicy,
} from '../policy/admitted-document.js';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { arrangePolicy } from '../test-support/conversation-policy.js';
import {
  applyStandingConfig,
  disposeCores,
  ok,
  readStandingConfig,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  endOfTask,
  openWorkers,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
  workerTurn,
} from '../test-support/outside-host.js';

let seed: WorkerSeed;
let provider: ModelProvider;
const server = 'openkit-generative';
const scope = { kind: 'server' } as const;
const connector: GeneralConnectorDeclaration = {
  kind: 'http-openapi',
  authentication: { kind: 'none' },
  actions: (['read', 'write'] as const).map((effect) => ({
    id: effect === 'read' ? 'lookup' : 'submit',
    effect,
    purpose: 'Check one order.',
    objectType: 'order',
    targets: ['orderId'],
    dataClass: 'workspace',
    openapi: {
      method: effect === 'read' ? 'GET' : 'POST',
      path: '/orders/{orderId}',
      parameters: [
        { name: 'orderId', in: 'path', required: true, schema: { type: 'string', maxLength: 20 } },
      ],
      response: {
        successStatus: [200],
        schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
      },
    },
  })),
};
let version: string;
beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  seed.needHost();
  const { workspaceId, dataRoot, administrator, owner } = seed.team;
  const sender = { actor: { kind: 'user' as const, id: administrator.userId } };
  const compiledServerPolicy = compileServerPolicy(
    await readAdmittedPolicyDocumentOffMain(dataRoot)
  );
  const unregisterPolicy = registerLoadedServerPolicy(dataRoot, () => compiledServerPolicy);
  let revision = 0;
  try {
    for (const entryId of ['orders', 'neighbour', 'people-only']) {
      const staged = await stageConnectorOffMain(dataRoot, {
        caller: CORE_CALLER,
        sender,
        command: {
          catalogScope: scope,
          entryId,
          declaration: connector,
          expectedRevision: revision,
          requestId: randomUUID(),
        },
      });
      version = staged.value.versionDigest;
      const selected = await selectConnectorOffMain(dataRoot, {
        reviewPolicy: readSupplyPolicy,
        caller: CORE_CALLER,
        sender,
        authorized: true,
        command: {
          catalogScope: scope,
          entryId,
          versionDigest: version,
          expectedRevision: staged.value.revision,
          requestId: randomUUID(),
          connection: {
            kind: 'http-openapi',
            connectionId: 'shop',
            endpoint: 'https://orders.example.test',
            accountId: 'shop',
            connectionValues: {},
            workspaceIds: [workspaceId],
            audiences: { people: entryId === 'people-only', workers: entryId !== 'people-only' },
            grants: {},
          },
        },
      });
      revision = selected.value.revision;
    }
  } finally {
    unregisterPolicy();
    await shutdownCoreStorageClient(dataRoot);
  }
  const anchor = {
    kind: 'workspace' as const,
    owner: { kind: 'workspace' as const, workspaceId },
    id: workspaceId,
  };
  await arrangePolicy(dataRoot, administrator.userId, [
    {
      id: 'review-reads',
      effect: 'require_approval',
      scope: {
        subjects: [{ kind: 'human', id: owner.userId }],
        actions: ['action.read'],
        resources: [{ kind: 'container', container: anchor }],
      },
      lifetime: { anchor },
    },
  ]);
}, 120_000);
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const target = (entryId: string, actionId: string) => ({
  key: { origin: 'connector', scope, entryId, actionId },
  version,
  bindingRevision: 1,
});
async function configuredWorker(
  selection: string[] | null,
  transformDocument?: (doc: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>
) {
  const { core, host } = await openWorkers(seed);
  const agentKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'agent',
    instanceId: WORKER_AGENT,
  };
  const currentAgent = await readStandingConfig(core, seed.team.administrator.session, agentKey);
  const {
    connectors: _removedConnectors,
    requiredFeatures: currentFeatures,
    ...baseDoc
  } = currentAgent.document;
  const remainingFeatures = (Array.isArray(currentFeatures) ? currentFeatures : []).filter(
    (feature: unknown) => feature !== 'openkit.agent-connectors.v1'
  );
  const nextDoc = transformDocument
    ? transformDocument(currentAgent.document)
    : selection
      ? {
          ...baseDoc,
          connectors: selection,
          requiredFeatures: [...remainingFeatures, 'openkit.agent-connectors.v1'],
        }
      : {
          ...baseDoc,
          ...(remainingFeatures.length > 0 ? { requiredFeatures: remainingFeatures } : {}),
        };
  await applyStandingConfig(
    core,
    seed.team.administrator.session,
    agentKey,
    nextDoc,
    currentAgent,
    'Configure Agent connector selection for worker-connector-selection test'
  );
  return { core, host, agentId: WORKER_AGENT };
}

/**
 * Runs genuine A1 stopped-root conversion on a predecessor root whose `agents/codex.agent.jsonc`
 * carries an unmarked legacy `connectors` key (without `openkit.agent-connectors.v1`), returning
 * the resulting converted `AgentConfigV2` head document.
 */
function convertUnmarkedLegacyAgent(
  liveAgentDoc: Readonly<Record<string, unknown>>,
  legacyConnectors: readonly string[]
): Record<string, unknown> {
  const scratch = mkdtempSync(join(tmpdir(), 'openkit-a1-unmarked-conn-'));
  const sourceRoot = join(scratch, 'src');
  const recoveryRoot = join(scratch, 'rec');
  const candidateRoot = join(scratch, 'cand');
  const wrapDb = (db: Database.Database): ConfigSqlHandle => ({
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).get(...params) as T | undefined,
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).all(...params) as T[],
    run: (sql: string, ...params: unknown[]) => ({
      changes: db.prepare(sql).run(...params).changes,
    }),
  });
  const sqlRunner: StoppedRootSqlRunner = {
    runInTransaction<T>(dbPath: string, fn: (tx: ConfigSqlHandle) => T): T {
      const db = new Database(dbPath);
      try {
        const tx = wrapDb(db);
        return db.transaction(() => fn(tx))();
      } finally {
        db.close();
      }
    },
    resolveWorkspaceDbPath(dataRoot: string, workspaceId: string): string {
      return join(dataRoot, 'workspaces', workspaceId, 'db', `ws_${workspaceId}.gen_1.sqlite`);
    },
  };
  try {
    mkdirSync(join(sourceRoot, 'server', 'db'), { recursive: true });
    mkdirSync(join(sourceRoot, 'config', 'agents'), { recursive: true });
    mkdirSync(join(recoveryRoot, 'server'), { recursive: true });
    const layout = JSON.stringify({
      layoutVersion: 1,
      deploymentId: 'dep_0195f000-0000-7000-8000-000000000079',
    });
    writeFileSync(join(sourceRoot, 'server', 'layout.json'), layout);
    writeFileSync(join(recoveryRoot, 'server', 'layout.json'), layout);
    writeFileSync(
      join(sourceRoot, 'config', 'server.jsonc'),
      JSON.stringify({ schemaVersion: 1, mode: 'server' })
    );
    const {
      schemaVersion: _v2,
      requiredFeatures: _rf,
      connectors: _c,
      ...legacyBody
    } = liveAgentDoc;
    writeFileSync(
      join(sourceRoot, 'config', 'agents', 'codex.agent.jsonc'),
      JSON.stringify({
        ...legacyBody,
        schemaVersion: 1,
        connectors: legacyConnectors,
      })
    );
    convertA1DataRootInStaging({
      sourceRoot,
      recoveryCopyRoot: recoveryRoot,
      candidateRoot,
      sqlRunner,
      conversionAuditEventId: 'aud_unmarked_legacy_conn',
      convertedAt: '2026-12-28T19:30:00.000Z',
    });
    const coreDb = new Database(join(candidateRoot, 'server', 'db', 'core.sqlite'), {
      readonly: true,
    });
    try {
      const converted = readConfigHeadInTx(wrapDb(coreDb), agentKindDescriptor, {
        scopeKind: 'server',
        ownerId: 'server',
        kind: 'agent',
        instanceId: WORKER_AGENT,
      })?.document;
      if (!converted) {
        throw new Error(`Expected A1-converted Agent head for ${WORKER_AGENT}.`);
      }
      expect(converted.requiredFeatures).toBeUndefined();
      expect(converted.connectors).toBeUndefined();
      return converted as unknown as Record<string, unknown>;
    } finally {
      coreDb.close();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

it('A-POL-65/104: only the administrator sees which active selection has no Worker pin', async () => {
  const { workspaceId, administrator, owner } = seed.team;
  for (const selection of [null, ['orders', 'unavailable']]) {
    const { core, agentId } = await configuredWorker(selection);
    const input = { workspaceId, agentId };
    const operation = 'administration.connector-worker-check';
    expect(ok(await core.call(operation, input, administrator.session))).toEqual({
      ...input,
      selections: selection
        ? [
            { entryId: 'orders', usable: true },
            { entryId: 'unavailable', usable: false },
          ]
        : [],
    });
    for (const reply of [
      await core.call(operation, input, owner.session),
      await core.call(
        operation,
        { ...input, workspaceId: allocateEntityId('ws') },
        administrator.session
      ),
      await core.call(operation, { ...input, agentId: 'missing' }, administrator.session),
    ]) {
      expect([403, 404]).toContain(reply.status);
      expect(JSON.stringify(reply.body)).not.toContain('orders');
    }
  }
});

it('A-POL-65/104: current setup excludes people-only and disabled bindings without revealing either reason', async () => {
  const { workspaceId, administrator } = seed.team;
  const { core, agentId } = await configuredWorker(['people-only', 'orders']);
  const check = async (usable: boolean) => {
    const input = { workspaceId, agentId };
    expect(
      ok(await core.call('administration.connector-worker-check', input, administrator.session))
    ).toEqual({
      ...input,
      selections: [
        { entryId: 'people-only', usable: false },
        { entryId: 'orders', usable },
      ],
    });
  };
  await check(true);
  const { revision } = ok(
    await core.call('administration.connector-list', {}, administrator.session)
  );
  const requestId = randomUUID();
  ok(
    await core.call(
      'administration.connector-disable',
      { catalogScope: scope, entryId: 'orders', expectedRevision: revision, requestId },
      administrator.session,
      requestId
    )
  );
  await check(false);
});

async function worker(
  selection: string[] | null,
  transformDocument?: (doc: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>
) {
  const { workspaceId, owner } = seed.team;
  const { core, host, agentId } = await configuredWorker(selection, transformDocument);
  const diagnostics = ok(await core.call('diagnostics.setup', {}, seed.team.administrator.session));
  expect(diagnostics.agents.find((entry: { id: string }) => entry.id === agentId)).toMatchObject({
    setup: { status: 'ready' },
  });
  host.worker = (turn) => turn.start();
  const task = await startTask(core, workspaceId, owner);
  const turn = await workerTurn(host, task);
  accepted(await turn.tools(server));
  const call = async (name: string, input: Record<string, unknown>, id: string) => {
    const reply = await turn.tool(server, name, input, id);
    accepted(reply);
    return JSON.parse(reply.text).result;
  };
  const requests = async () => {
    const { items } = ok(
      await core.call('thread.items', { workspaceId, threadId: task.threadId }, owner.session)
    );
    return items
      .filter(({ type }: { type: string }) => type === 'approval-request')
      .map(({ approvalRequestId }: { approvalRequestId: string }) => approvalRequestId) as string[];
  };
  const finish = async () => {
    accepted(await turn.finish());
    await endOfTask(core, host, task, owner);
  };
  const refuse = async (approvalRequestId: string) => {
    const requestId = randomUUID();
    return core.call(
      'approval.respond',
      { ...task, decision: 'denied', requestId, approvalRequestId },
      owner.session,
      requestId
    );
  };
  return { call, requests, finish, refuse };
}

it('A-SUP-4, A-POL-80: a legacy key does not expose either eligible connector', async () => {
  const { call, finish } = await worker(null, (liveAgentDoc) =>
    convertUnmarkedLegacyAgent(liveAgentDoc, ['orders'])
  );
  const search = await call('action_search', { query: '', limit: 50 }, 'search');
  expect(
    search.structuredContent.items.filter(
      (item: { key: { origin: string } }) => item.key.origin === 'connector'
    )
  ).toEqual([]);
  expect((await call('action_describe', target('orders', 'lookup'), 'read')).isError).toBe(true);
  await finish();
}, 120_000);

it('A-POL-104, A-PRT-60: the selected connector uses the raising Turn, and only a write outlives it', async () => {
  const { call, requests, finish, refuse } = await worker(['orders']);
  const search = await call('action_search', { query: '', limit: 50 }, 'search');
  const entries = search.structuredContent.items.filter(
    (item: { key: { origin: string } }) => item.key.origin === 'connector'
  );
  expect(entries.map((item: { key: { entryId: string } }) => item.key.entryId)).toEqual([
    'orders',
    'orders',
  ]);
  const read = target('orders', 'lookup');
  const write = target('orders', 'submit');
  expect((await call('action_describe', target('neighbour', 'lookup'), 'neighbour')).isError).toBe(
    true
  );
  expect((await call('action_describe', read, 'read-description')).structuredContent).toMatchObject(
    { requiresApproval: true, authority: { decision: 'ask' } }
  );
  expect(
    (await call('action_describe', write, 'write-description')).structuredContent
  ).toMatchObject({ requiresApproval: true, authority: { decision: 'ask' } });
  const args = { orderId: '42' };
  await call('action_read', { ...read, arguments: args }, 'read');
  const [readId] = await requests();
  expect(readId).toBeTruthy();
  await call('action_call', { ...write, arguments: args }, 'write');
  await call('action_call', { ...write, arguments: args }, 'write');
  expect(await requests()).toHaveLength(2);
  await call('action_call', { ...write, arguments: args }, 'other-write');
  const all = await requests();
  expect(new Set(all).size).toBe(3);
  await finish();
  expect((await refuse(readId!)).status).toBe(409);
  for (const id of all.filter((id) => id !== readId)) ok(await refuse(id));
}, 120_000);
