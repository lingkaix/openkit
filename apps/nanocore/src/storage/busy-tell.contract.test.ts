// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { deriveKnowledgeSourceId } from '../knowledge/knowledge-records.js';
import { KnowledgeNotebook } from '../knowledge/notebook.js';
import {
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  ok,
  openSession,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  lastToolResult,
  type ModelProvider,
  startModelProvider,
  useModelProvider,
} from '../test-support/model-provider-stub.js';
import { issueToken } from '../test-support/outside-agent.js';
import { page } from '../test-support/workspace-content.js';
import { workspaceGenerationPath } from './fs-layout.js';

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
  await useModelProvider(team.dataRoot, provider);
  seed = team.dataRoot;
});
beforeEach(async () => {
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
