// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { deriveKnowledgeSourceId } from '../knowledge/knowledge-records.js';
import { KnowledgeNotebook } from '../knowledge/notebook.js';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  fixtureRoot,
  ok,
  openSession,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { workerDelegation } from '../test-support/goal-work.js';
import { restrictThread } from '../test-support/governed-change.js';
import {
  configureModelProvider,
  lastToolResult,
  type ModelProvider,
  standInProviderFields,
  startModelProvider,
  withStandInRoutes,
} from '../test-support/model-provider-stub.js';
import { issueToken } from '../test-support/outside-agent.js';
import { seedWorkers } from '../test-support/outside-host.js';
import { runWorker, useTool } from '../test-support/worker-tools.js';
import { page } from '../test-support/workspace-content.js';
import {
  readDataRootLayoutMarker,
  serverStoragePath,
  workspaceGenerationPath,
} from './fs-layout.js';

let team: Awaited<ReturnType<typeof seedTeam>>;
let seed: string;
let core: Core;
let provider: ModelProvider;
const start = () => startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
const finish = {
  toolCalls: [{ name: 'knowledge_notebook_update', arguments: { summary: 'Reviewed.' } }],
};

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  const setup = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  await configureModelProvider(setup, team.administrator.session, provider);
  await setup.stop();
  seed = team.dataRoot;
});
beforeEach(async () => {
  provider.answer = () => ({ text: 'Understood.' });
  team = { ...team, dataRoot: await copyRoot(seed) };
  core = await start();
});
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

function tell(
  command: string,
  scope: object,
  content: string,
  caller: Caller,
  requestId = randomUUID()
) {
  return (as = caller) => core.call(command, { ...scope, content }, as, requestId);
}

async function busy(command: string, scope: object, caller: Caller) {
  const release = Promise.withResolvers<void>();
  const entering = Promise.withResolvers<void>();
  provider.answer = async () => {
    entering.resolve();
    await release.promise;
    return finish;
  };
  const result = core
    .call(command, { ...scope, instruction: 'Review the notebook.' }, caller)
    .catch(() => null);
  await Promise.race([
    entering.promise,
    result.then((reply) => {
      throw new Error(`Maintenance ended before model work: ${reply?.status}`);
    }),
  ]);
  return async () => {
    release.resolve();
    return result;
  };
}

it('stores each busy request once, then gives each person their own result (A-KNW-20, A-POL-4)', async () => {
  const { workspaceId, owner, member } = team;
  const scope = { workspaceId };
  const end = await busy('knowledge.maintain', scope, owner.session);
  const id = randomUUID();
  const first = tell('knowledge.tell', scope, 'First ferry at six.', owner.session, id);
  const other = tell('knowledge.tell', scope, 'Last ferry at ten.', member.session, id);
  const inputs: string[] = [];
  try {
    const kept = ok(await first());
    expect(kept).toMatchObject({
      outcome: 'kept',
      keptReason: 'busy',
      sourceId: expect.stringMatching(/^ks_/),
    });
    expect(kept.turnId).toBeUndefined();
    expect(ok(await first())).toEqual(kept);
    expect((await tell('knowledge.tell', scope, 'Changed.', owner.session, id)()).status).toBe(409);
    const second = ok(await other());
    expect(second.keptReason).toBe('busy');
    expect(second.sourceId).not.toBe(kept.sourceId);
    provider.answer = (request) => {
      if (lastToolResult(request) !== undefined) return finish;
      const input = JSON.stringify(request.body.messages);
      inputs.push(input);
      const early = input.includes('First ferry at six.');
      const path = early ? 'first.md' : 'last.md';
      const content = page('Ferry', early ? 'Six.' : 'Ten.', { kind: 'workspace', workspaceId }, [
        input.match(/source:ks_[\w-]+@sha256:[a-f0-9]{64}/)?.[0] ??
          `source:${(early ? kept : second).sourceId}`,
      ]);
      return {
        toolCalls: [
          { name: 'knowledge_notebook_edit', arguments: { changes: [{ path, content }] } },
        ],
      };
    };
    ok((await end())!);
    await expect
      .poll(
        async () => {
          const { items } = ok(
            await core.call('thread.items', { ...scope, threadId: kept.threadId }, owner.session)
          );
          return items
            .filter(
              (entry: { knowledgeMaintenanceResult?: object }) => entry.knowledgeMaintenanceResult
            )
            .map(
              (entry: { knowledgeMaintenanceResult: { outcome: string } }) =>
                entry.knowledgeMaintenanceResult.outcome
            );
        },
        { timeout: 30000 }
      )
      .toEqual(['no-change', 'review-required', 'review-required']);
    for (const [read, stored] of [
      [first, kept],
      [other, second],
    ] as const) {
      expect(ok(await read())).toMatchObject({
        outcome: 'review-required',
        sourceId: stored.sourceId,
      });
    }
    const a = ok(await first());
    const b = ok(await other());
    expect(a.turnId).not.toBe(b.turnId);
    expect(a.proposalId).not.toBe(b.proposalId);
    expect(
      inputs.map((text) => [
        text.includes('First ferry at six.'),
        text.includes('Last ferry at ten.'),
      ])
    ).toEqual([
      [true, false],
      [false, true],
    ]);
  } finally {
    await end();
  }
}, 60000);

it('keeps a failed idle tell separate from a later follow-up and an explicit retry (A-KNW-14)', async () => {
  const { workspaceId, owner } = team;
  const scope = { workspaceId };
  const idle = tell('knowledge.tell', scope, 'The dock is shut.', owner.session);
  provider.answer = () => ({ status: 503, message: 'Unavailable.' });
  const failed = ok(await idle());
  expect(failed.outcome).toBe('failed');
  const id = /source:(ks_[\w-]+)/.exec(failed.summary)![1]!;
  const end = await busy('knowledge.maintain', scope, owner.session);
  const later = tell('knowledge.tell', scope, 'The boat is open.', owner.session);
  try {
    const waiting = ok(await later());
    expect(ok(await idle())).toEqual(failed);
    let given = '';
    provider.answer = (request) => {
      given = JSON.stringify(request.body.messages);
      return finish;
    };
    await end();
    await expect
      .poll(async () => ok(await later()))
      .toMatchObject({ outcome: 'no-change', sourceId: waiting.sourceId });
    expect(given.includes('The boat is open.')).toBe(true);
    expect(given.includes('The dock is shut.')).toBe(false);
    expect(given.includes(id)).toBe(false);
    ok(
      await core.call(
        'knowledge.maintain',
        { workspaceId, instruction: 'Resume the failed request.', sourceIds: [id] },
        owner.session
      )
    );
    expect(given.includes(id)).toBe(true);
    expect(given.includes(waiting.sourceId)).toBe(false);
    expect(ok(await idle())).toEqual(failed);
  } finally {
    await end();
  }
}, 60000);

it('passes over a troublesome Source only after a neighbour succeeds (A-KNW-14)', async () => {
  const { workspaceId, owner } = team;
  const scope = { workspaceId };
  const end = await busy('knowledge.maintain', scope, owner.session);
  const old = tell('knowledge.tell', scope, 'Illegible position.', owner.session);
  const next = tell('knowledge.tell', scope, 'Meet at eight.', owner.session);
  try {
    const stuck = ok(await old());
    const later = ok(await next());
    provider.answer = (request) =>
      JSON.stringify(request.body.messages).includes('Illegible position.') ? { text: '' } : finish;
    await end();
    await expect
      .poll(async () => ok(await next()), { timeout: 30000 })
      .toMatchObject({ outcome: 'no-change', sourceId: later.sourceId });
    expect(ok(await old())).toMatchObject({
      outcome: 'kept',
      keptReason: 'passed-over',
      sourceId: stuck.sourceId,
    });
    const audit = ok(
      await core.call('audit.workspace-list', { workspaceId, limit: 100 }, owner.session)
    ).auditEvents;
    expect(audit).toContainEqual(
      expect.objectContaining({
        action: 'knowledge.maintenance.skip',
        resource: `knowledge-source:${stuck.sourceId}`,
      })
    );
  } finally {
    await end();
  }
}, 60000);
it('leaves the Source and reports the current refusal when the original credential is revoked (A-POL-80)', async () => {
  const { workspaceId, owner, member, administrator } = team;
  const scope = { workspaceId };
  const issued = await issueToken(core, administrator, member, {
    scope: 'workspace',
    workspaceIds: [workspaceId],
  });
  const end = await busy('knowledge.maintain', scope, owner.session);
  const read = tell('knowledge.tell', scope, 'West gate.', {
    authorization: `Bearer ${issued.token}`,
  });
  try {
    const kept = ok(await read());
    expect(kept.keptReason).toBe('busy');
    let revoked = false;
    provider.answer = async (request) => {
      if (!lastToolResult(request)) {
        const content = page('West gate', 'Open.', { kind: 'workspace', workspaceId }, [
          `source:${kept.sourceId}`,
        ]);
        return {
          toolCalls: [
            {
              name: 'knowledge_notebook_edit',
              arguments: { changes: [{ path: 'gate.md', content }] },
            },
          ],
        };
      }
      ok(
        await core.call(
          'credential.revoke',
          { kind: 'access-token', id: issued.tokenId },
          administrator.session
        )
      );
      revoked = true;
      return finish;
    };
    await end();
    await expect
      .poll(async () => ok(await read(member.session)))
      .toMatchObject({ outcome: 'kept', keptReason: 'not-permitted', sourceId: kept.sourceId });
    expect(revoked).toBe(true);
    expect(
      ok(await core.call('knowledge.source.list', scope, member.session)).items
    ).toContainEqual(expect.objectContaining({ id: kept.sourceId }));
  } finally {
    await end();
  }
});

it('refuses work after the teller loses Server authority (A-POL-80)', async () => {
  const { administrator, member } = team;
  const issued = await issueToken(core, administrator, member, { scope: 'server-admin' });
  const admin = await openSession(core, 'member');
  const end = await busy('knowledge.server.maintain', {}, administrator.session);
  const read = tell('knowledge.server.tell', {}, 'Server hours.', admin.session);
  try {
    const kept = ok(await read());
    expect(kept.keptReason).toBe('busy');
    ok(
      await core.call(
        'credential.revoke',
        { kind: 'access-token', id: issued.tokenId },
        administrator.session
      )
    );
    provider.answer = () => finish;
    await end();
    await expect
      .poll(
        async () =>
          ok(await core.call('audit.server-list', { limit: 100 }, administrator.session))
            .auditEvents
      )
      .toContainEqual(
        expect.objectContaining({
          action: 'knowledge.server.tell',
          outcome: 'denied',
          resource: `knowledge-source:${kept.sourceId}`,
        })
      );
  } finally {
    await end();
  }
});

it('keeps a busy Memory message through restart without passing it to another notebook (A-KNW-20)', async () => {
  const { workspaceId, owner } = team;
  const scope = { workspaceId };
  ok(
    await core.call(
      'thread.create',
      { ...scope, name: 'Notes', visibility: 'private' },
      owner.session
    )
  );
  const end = await busy('memory.maintain', scope, owner.session);
  const read = tell('memory.tell', scope, 'Remember my favourite tea.', owner.session);
  let received = false;
  try {
    const kept = ok(await read());
    expect(kept.keptReason).toBe('busy');
    await core.kill();
    provider.answer = (request) => {
      received ||= JSON.stringify(request.body.messages).includes('Remember my favourite tea.');
      return finish;
    };
    core = await start();
    await expect
      .poll(async () => ok(await read()))
      .toMatchObject({ outcome: 'no-change', sourceId: kept.sourceId });
    expect(received).toBe(true);
  } finally {
    await end();
  }
});

it('admits the next Server maintenance after a stop during model work (KC-03)', async () => {
  const caller = team.administrator.session;
  const end = await busy('knowledge.server.maintain', {}, caller);
  const check = tell('knowledge.server.tell', {}, 'Server maintenance at dawn.', caller);
  let sourceId: string;
  try {
    const kept = ok(await check());
    sourceId = kept.sourceId;
    expect(kept.keptReason).toBe('busy');
    await core.kill();
  } finally {
    await end();
  }
  let received = false;
  provider.answer = (request) => {
    received ||= JSON.stringify(request.body.messages).includes('Server maintenance at dawn.');
    return finish;
  };
  core = await start();
  await expect
    .poll(async () => ok(await check()), { timeout: 30000 })
    .toMatchObject({ outcome: 'no-change', sourceId });
  expect(received).toBe(true);
  expect(
    ok(await core.call('knowledge.server.maintain', { instruction: 'Review again.' }, caller))
      .outcome
  ).toBe('no-change');
});

it('keeps tells through a Proposal revision and gives the next person separate runs when the batch is full (A-KNW-14, A-KNW-20)', async () => {
  const { workspaceId, owner, member } = team;
  const scope = { workspaceId };
  const content = page('Tickets', 'Two trips.', { kind: 'workspace', workspaceId });
  provider.answer = (request) =>
    lastToolResult(request) === undefined
      ? {
          toolCalls: [
            {
              name: 'knowledge_notebook_edit',
              arguments: { changes: [{ path: 'tickets.md', content }] },
            },
          ],
        }
      : finish;
  const draft = ok(
    await core.call(
      'knowledge.maintain',
      { workspaceId, instruction: 'Draft a page.' },
      owner.session
    )
  );
  expect(draft.outcome).toBe('review-required');
  const end = await busy(
    'knowledge.maintain',
    { workspaceId, proposalId: draft.proposalId },
    owner.session
  );
  const held = tell('knowledge.tell', scope, 'Unclear timetable.', owner.session);
  const correction = tell('knowledge.tell', scope, 'Revised timetable.', owner.session);
  const morning = tell(
    'knowledge.tell',
    scope,
    `Morning timetable.${'m'.repeat(33000)}`,
    member.session
  );
  const evening = tell(
    'knowledge.tell',
    scope,
    `Evening timetable.${'e'.repeat(33000)}`,
    member.session
  );
  try {
    for (const send of [held, correction, morning, evening])
      expect(ok(await send()).keptReason).toBe('busy');
    const received: string[][] = [];
    let unavailable = true;
    provider.answer = (request) => {
      const input = JSON.stringify(request.body.messages);
      const names = ['Unclear', 'Revised', 'Morning', 'Evening'].filter((name) =>
        input.includes(`${name} timetable.`)
      );
      received.push(names);
      if (unavailable && names.includes('Unclear')) {
        if (names.includes('Revised')) return { text: '' };
        unavailable = false;
        return { status: 400, message: 'Model setting refused.' };
      }
      return finish;
    };
    expect(ok((await end())!).outcome).toBe('no-change');
    await expect
      .poll(async () => ok(await evening()).outcome, { timeout: 30000 })
      .toBe('no-change');
    expect(ok(await morning()).outcome).toBe('no-change');
    expect(ok(await held()).keptReason).toBe('busy');
    expect(ok(await correction()).keptReason).toBe('busy');
    expect(received).toEqual([['Unclear', 'Revised'], ['Unclear'], ['Morning'], ['Evening']]);
  } finally {
    await end();
  }
});

function publishSources(
  db: Database.Database,
  notebook: KnowledgeNotebook,
  baseRevision: string,
  sourcePointers: Record<string, string>
) {
  const revision = notebook.prepareAndPublishSync({
    baseRevision,
    changes: {},
    sourcePointers,
    metadata: {
      ...notebook.inspectRevision(baseRevision).metadata,
      summary: 'Pending notes.',
      changeRequest: {
        requestId: randomUUID(),
        inputDigest: `sha256:${sha256CanonicalJson(sourcePointers)}`,
      },
    },
  });
  db.prepare('UPDATE notebook_heads SET notebook_commit = ?').run(revision);
}

// Bulk fixture, with Core stopped. A real registration supplies the Source bytes and the teller.
// The two public requests below compete for the last place while the first batch is running.
function fillNotebook(baseRevision: string, id: string) {
  const { workspaceId, dataRoot } = team;
  const root = join(dataRoot, 'workspaces', workspaceId);
  const contents = join(root, 'knowledge', 'raw', 'sources');
  const notebook = new KnowledgeNotebook({
    repositoryPath: join(root, 'knowledge', 'notebook.git'),
    selectedRevision: baseRevision,
  });
  const pointer = notebook.readSourcePointers(baseRevision)[id]!;
  const sourcePointers: Record<string, string> = {};
  const db = new Database(workspaceGenerationPath(root, workspaceId, 1));
  try {
    const capture = db.prepare(`INSERT INTO audit_events
      (audit_event_id, workspace_id, request_id, actor_json, authentication_json, category, action, resource,
       outcome, severity, summary, schema_version, created_at, occurred_at)
      SELECT ?, workspace_id, ?, actor_json, authentication_json, category, action, ?,
       outcome, severity, summary, schema_version, created_at, occurred_at
      FROM audit_events WHERE resource=? AND action='knowledge.source.register'`);
    db.transaction(() => {
      for (let i = 1; i < 255; i++) {
        const requestId = randomUUID();
        const next = deriveKnowledgeSourceId(workspaceId, requestId);
        mkdirSync(join(contents, next));
        copyFileSync(join(contents, id, 'original'), join(contents, next, 'original'));
        sourcePointers[next] = pointer.replaceAll(id, next);
        capture.run(
          allocateEntityId('aud'),
          requestId,
          `knowledge-source:${next}`,
          `knowledge-source:${id}`
        );
      }
      publishSources(db, notebook, baseRevision, sourcePointers);
    })();
  } finally {
    db.close();
  }
}

it('admits just one of two tells competing for the last of 256 places, and still answers a repeat (A-KNW-14)', async () => {
  const { workspaceId, owner } = team;
  const scope = { workspaceId };
  const send = (text: string) => tell('knowledge.tell', scope, text, owner.session);
  const end = await busy('knowledge.maintain', scope, owner.session);
  const check = send('First note.');
  const first = await check()
    .then(ok)
    .finally(async () => {
      await core.kill();
      await end();
    });
  fillNotebook(first.notebookRevision, first.sourceId);
  provider.answer = () => ({ text: 'Reviewing.', hold: true });
  core = await start();
  try {
    await expect.poll(provider.waiting, { timeout: 30000 }).toBe(1);
    const final = await Promise.all([send('Next note.')(), send('Last note.')()]);
    expect(final.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(final.find((r) => r.status === 409)?.raw).toContain('256 messages');
    expect(ok(await check())).toMatchObject({ sourceId: first.sourceId, keptReason: 'busy' });
    expect(ok(await core.call('knowledge.source.list', scope, owner.session)).items.length).toBe(
      256
    );
  } finally {
    await core.kill();
  }
});

it('refuses a busy tell by a Worker and a Goal Coordinator without storing it (A-KNW-20)', async () => {
  await core.stop();
  const active = await runWorker(await seedWorkers(provider));
  core = active.core;
  const { workspaceId, owner, host, worker, read } = active;
  const end = await busy('knowledge.maintain', { workspaceId }, owner.session);
  try {
    const workerResult = await useTool(worker, 'knowledge_tell', { content: 'First boat.' });
    let coordinatorCode: string | undefined;
    provider.answer = (request) => {
      const result = lastToolResult(request);
      if (result === undefined)
        return { toolCalls: [{ name: 'knowledge_tell', arguments: { content: 'Last boat.' } }] };
      coordinatorCode = JSON.stringify(result).includes('thread_busy') ? 'thread_busy' : 'other';
      return { text: 'Finished.' };
    };
    const requestId = randomUUID();
    ok(
      await core.call(
        'goal.create',
        {
          workspaceId,
          intent: 'Write one file.',
          delegation: workerDelegation(workspaceId, `g_${requestId}`),
        },
        owner.session,
        requestId
      )
    );
    await expect.poll(() => coordinatorCode, { timeout: 15000 }).toBeDefined();
    expect([
      workerResult.code,
      coordinatorCode,
      (await read('knowledge.source.list')).items.length,
    ]).toEqual(['thread_busy', 'thread_busy', 0]);
  } finally {
    provider.answer = () => finish;
    await end();
    await core.stop();
    await host.disconnect();
  }
}, 90000);

it('checks the current mode on restart for a tell kept in local mode (A-POL-80)', async () => {
  await core.stop();
  const dataRoot = join(await fixtureRoot(), 'data');
  const local = () => startCore({ dataRoot, mode: 'local', identified: true });
  core = await local();
  const targetGeneration = readDataRootLayoutMarker(dataRoot).deploymentId;
  const server = { scopeKind: 'server', ownerId: 'server' };
  const profile = {
    schemaVersion: 2,
    ...standInProviderFields(provider),
    credentialSource: { kind: 'none' },
  };
  const providerKey = { ...server, kind: 'provider', instanceId: profile.id };
  const gatewayKey = { ...server, kind: 'gateway', instanceId: 'default' };
  const read = async (key: typeof gatewayKey) => ok(await core.call('config.read', { key }, {}));
  const apply = async (
    key: typeof gatewayKey,
    expectedRevisionId: string | null,
    document: object
  ) => {
    const requestId = randomUUID();
    const result = ok(
      await core.call(
        'config.apply',
        {
          requestId,
          key,
          targetGeneration,
          expectedRevisionId,
          text: JSON.stringify(document),
          remove: false,
          reason: 'Route local notebook maintenance to the test provider.',
        },
        {},
        requestId
      )
    );
    expect(result.outcome).toBe('active');
    return result.revisionId;
  };
  const gateway = await read(gatewayKey);
  let current = gateway.document;
  if (gateway.currentRevisionId === null) {
    // A fresh root has no authored gateway. Keep the shipped models and omit its empty legacy envelope.
    const { extensions, ...shipped } = JSON.parse(
      await readFile(new URL('../../data-templates/config/gateway.jsonc', import.meta.url), 'utf8')
    );
    expect(extensions).toEqual({});
    current = shipped;
  }
  const routed = withStandInRoutes(current);
  const providerRevision = await apply(providerKey, null, profile);
  const gatewayRevision = await apply(gatewayKey, gateway.currentRevisionId, routed);
  await core.stop();
  core = await local();
  expect(await read(providerKey)).toMatchObject({
    currentRevisionId: providerRevision,
    document: profile,
  });
  expect(await read(gatewayKey)).toMatchObject({
    currentRevisionId: gatewayRevision,
    document: routed,
  });
  const end = await busy('knowledge.server.maintain', {}, {});
  let kept: { sourceId: string; keptReason: string };
  try {
    kept = ok(await tell('knowledge.server.tell', {}, 'Harbour schedule.', {})());
    expect(kept.keptReason).toBe('busy');
    await core.kill();
  } finally {
    await end();
  }
  let received = false;
  provider.answer = (request) => {
    received ||= JSON.stringify(request.body.messages).includes('Harbour schedule.');
    return finish;
  };
  core = await startCore({ dataRoot, mode: 'server', identified: true });
  // The local deployment has no Server administrator session. Read the retained Audit outcome.
  const db = new Database(serverStoragePath(dataRoot, 'server-knowledge'), { readonly: true });
  try {
    const denied = db
      .prepare(
        `SELECT outcome FROM audit_events WHERE action = 'knowledge.server.tell' AND resource = ?`
      )
      .pluck();
    await expect
      .poll(
        () =>
          denied.get(`knowledge-source:${kept.sourceId}`) ?? (received ? 'received' : undefined),
        { timeout: 10000 }
      )
      .toBe('denied');
  } finally {
    db.close();
  }
  expect(received).toBe(false);
}, 60000);

// A shared conversation with the Assistant may continue but cannot be opened today.
// Seed the earlier visibility while Core is stopped, then tell through the Assistant.
async function sharedAssistant() {
  const { dataRoot, workspaceId, owner } = team;
  await core.stop();
  await arrangeConversationPolicy(dataRoot, team.administrator.userId);
  core = await start();
  const submit = (threadId: string, input: string, session = owner.session) =>
    core.call(
      'conversation.submit',
      { workspaceId, threadId, input, targetRef: 'internal-role:assistant' },
      session
    );
  const open = async (name: string, session: Caller) => {
    const { id } = ok(
      await core.call('thread.create', { workspaceId, name, visibility: 'private' }, session)
    );
    provider.answer = () => ({ text: 'Ready.' });
    ok(await submit(id, 'Hello.', session));
    return id as string;
  };
  // Each person has one private conversation. Once shared, both tells below come from the owner.
  const first = await open('Early boats', owner.session);
  const second = await open('Late boats', team.member.session);
  expect(first).not.toBe(second);
  await core.stop();
  const root = join(dataRoot, 'workspaces', workspaceId);
  const db = new Database(workspaceGenerationPath(root, workspaceId, 1));
  try {
    db.prepare(`UPDATE control_threads SET record_json =
      json_remove(json_set(record_json, '$.visibility', 'workspace'), '$.privateOwnerUserId')
      WHERE id IN (?, ?)`).run(first, second);
  } finally {
    db.close();
  }
  core = await start();
  const end = await busy('knowledge.maintain', { workspaceId }, owner.session);
  const send = async (threadId: string, content: string) => {
    let result: unknown;
    provider.answer = (request) => {
      result = lastToolResult(request);
      return result === undefined
        ? { toolCalls: [{ name: 'knowledge_tell', arguments: { content } }] }
        : { text: 'Understood.' };
    };
    ok(await submit(threadId, 'Tell the notebook.'));
    expect(result).toMatchObject({ keptReason: 'busy' });
    return result as { sourceId: string; threadId: string };
  };
  return { first, second, end, send };
}

async function completedFollowUp(threadId: string) {
  const { workspaceId, owner } = team;
  const scope = { workspaceId, threadId };
  const latest = async () => {
    const { items } = ok(await core.call('thread.items', scope, owner.session));
    return items.findLast(
      (item: { knowledgeMaintenanceResult?: object }) => item.knowledgeMaintenanceResult
    );
  };
  await expect
    .poll(async () => (await latest())?.knowledgeMaintenanceResult.outcome, { timeout: 15000 })
    .toBe('no-change');
  return ok(
    await core.call('turn.read', { ...scope, turnId: (await latest()).turnId }, owner.session)
  );
}

it('sets aside only the closed conversation on restart and works in the other tell (A-KNW-20)', async () => {
  const { workspaceId, owner } = team;
  const { first, second, send, end } = await sharedAssistant();
  let closed: Awaited<ReturnType<typeof send>>;
  try {
    closed = await send(first, 'East ferry at six.');
    await send(second, 'West ferry at nine.');
    await restrictThread(core, workspaceId, owner, { target: first, readers: [owner] });
    await core.kill();
  } finally {
    await end();
  }
  const inputs: string[] = [];
  provider.answer = (request) => {
    inputs.push(JSON.stringify(request.body.messages));
    return finish;
  };
  core = await start();
  const decision = async () => {
    const { auditEvents } = ok(
      await core.call('audit.workspace-list', { workspaceId, limit: 100 }, owner.session)
    );
    return auditEvents.find(
      (e: { action: string; resource: string; outcome: string }) =>
        e.action === 'knowledge.tell' &&
        e.outcome === 'denied' &&
        e.resource === `knowledge-source:${closed.sourceId}`
    );
  };
  await expect.poll(decision, { timeout: 10000 }).toBeDefined();
  const { summary } = await decision();
  expect(summary).toContain('conversation');
  expect(summary).not.toContain(first);
  expect(summary).not.toContain('East ferry');
  await completedFollowUp(closed.threadId);
  expect(inputs.some((text) => text.includes('West ferry at nine.'))).toBe(true);
  expect(inputs.some((text) => text.includes('East ferry at six.'))).toBe(false);
  await core.stop();
  core = await start();
  expect(await decision()).toBeDefined();
}, 60000);

it('carries outside influence from a waiting tell into the next run (A-KNW-23)', async () => {
  const { workspaceId, dataRoot } = team;
  const { first, send, end } = await sharedAssistant();
  let kept: Awaited<ReturnType<typeof send>>;
  try {
    kept = await send(first, 'East ferry at six.');
    await core.kill();
  } finally {
    await end();
  }
  const root = join(dataRoot, 'workspaces', workspaceId);
  const db = new Database(workspaceGenerationPath(root, workspaceId, 1));
  try {
    db.prepare(`UPDATE control_turns SET record_json =
      json_set(record_json, '$.externallyInfluenced', json('true')) WHERE thread_id = ?`).run(
      first
    );
  } finally {
    db.close();
  }
  provider.answer = () => finish;
  core = await start();
  expect((await completedFollowUp(kept.threadId)).externallyInfluenced).toBe(true);
}, 60000);

it('does not treat an imported capture channel as a local request (A-KNW-20)', async () => {
  const { workspaceId, owner, dataRoot } = team;
  const { source } = ok(
    await core.call(
      'knowledge.source.register',
      { workspaceId, kind: 'document', title: 'Boats', content: 'Imported schedule.' },
      owner.session
    )
  );
  const { notebookRevision } = ok(
    await core.call('knowledge.notebook.list', { workspaceId }, owner.session)
  );
  await core.stop();
  // A package author can choose a capture channel. Imports remint the Source without its Audit.
  const root = join(dataRoot, 'workspaces', workspaceId);
  const notebook = new KnowledgeNotebook({
    repositoryPath: join(root, 'knowledge', 'notebook.git'),
    selectedRevision: notebookRevision,
  });
  const pointer = notebook.readSourcePointers(notebookRevision)[source.id]!;
  const db = new Database(workspaceGenerationPath(root, workspaceId, 1));
  try {
    publishSources(db, notebook, notebookRevision, {
      [source.id]: pointer.replace('knowledge.source.register', 'knowledge.tell'),
    });
  } finally {
    db.close();
  }
  core = await start();
  const route = (op: string, id: string) =>
    `/api/app/operations/knowledge.package.${op}?workspaceId=${id}`;
  const response = await core.send(route('export', workspaceId), { method: 'POST' }, owner.session);
  expect(response.status).toBe(200);
  const { id } = ok(await core.call('workspace.create', { name: 'New' }, owner.session));
  ok(
    await core.request(
      route('import', id),
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-tar', 'x-openkit-request-id': randomUUID() },
        body: await response.arrayBuffer(),
      },
      owner.session
    )
  );
  provider.answer = () => finish;
  const result = ok(
    await tell('knowledge.tell', { workspaceId: id }, 'New timetable.', owner.session)()
  );
  expect(result.outcome).toBe('no-change');
}, 60000);
