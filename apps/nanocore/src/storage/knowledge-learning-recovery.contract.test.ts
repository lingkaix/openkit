// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { workspaceHistory } from '../history/work-history.js';
import { createTurn, endTurn, recordTurn } from '../history/work-history-writes.js';
import { readMaintenancePriorState } from '../knowledge/knowledge-learning-read.js';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  applyStandingConfig,
  type Core,
  copyRoot,
  disposeCores,
  fixtureRoot,
  ok,
  readStandingConfig,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  configureModelProvider,
  lastToolResult,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { page } from '../test-support/workspace-content.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import { workspaceGenerationPath } from './fs-layout.js';
import { CORE_CALLER } from './storage-caller.js';

let team: Awaited<ReturnType<typeof seedTeam>>;
let seed: string;
let provider: ModelProvider;
let core: Core;
let bin: string;
const start = () => startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
beforeAll(async () => {
  team = await seedTeam();
  seed = team.dataRoot;
  provider = await startModelProvider();
  const setup = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  await configureModelProvider(setup, team.administrator.session, provider);
  await setup.stop();
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
});
beforeEach(async () => {
  team = { ...team, dataRoot: await copyRoot(seed) };
  // Pause Git while it names the Proposal revision. The notebook already stored the Proposal.
  bin = await fixtureRoot();
  await writeFile(
    join(bin, 'git'),
    `#!/bin/sh
bin=\${PATH%%:*}
export PATH=\${PATH#*:}
case "$*" in
  *"update-ref refs/proposals/"*)
    : > "$bin/ready"
    i=0
    while [ ! -e "$bin/release" ] && [ "$i" -lt 400 ]; do sleep 0.05; i=$((i+1)); done
    git "$@" || exit 1
    : > "$bin/synced"
    exit 0
    ;;
esac
exec git "$@"
`,
    { mode: 0o755 }
  );
  core = await startCore({
    dataRoot: team.dataRoot,
    mode: 'server',
    identified: true,
    env: { PATH: `${bin}:${process.env.PATH}` },
  });
});
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const call = (operation: string, input: object, requestId?: string) =>
  core.call(operation, { workspaceId: team.workspaceId, ...input }, team.owner.session, requestId);
const learn = (requestId?: string) =>
  call('knowledge.maintain', { instruction: 'Learn from the messages.' }, requestId);
async function say(input: string) {
  provider.answer = () => ({ text: 'Thank you.' });
  const { id: threadId } = ok(
    await call('thread.create', { name: 'Harbour', visibility: 'workspace' })
  );
  if (Buffer.byteLength(input) <= 65536)
    return ok(await call('thread.message-append', { threadId, text: input })).turnId as string;
  // The message of a failed Turn is still a statement from its author.
  const refused = ok(
    await call('conversation.submit', {
      threadId,
      input,
      targetRef: 'internal-role:knowledge-manager',
    })
  );
  expect(refused).toMatchObject({ outcome: 'refused', turn: { status: 'failed' } });
  return ok(await call('thread.items', { threadId })).items.find(
    (item: { type: string }) => item.type === 'user-message'
  ).turnId as string;
}

function workspaceDatabase() {
  const { workspaceId, dataRoot } = team;
  return new Database(
    workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1)
  );
}

async function latestRun() {
  const threads = ok(await call('thread.list', {})).items;
  const threadId = threads.find((t: { name: string }) => t.name === 'Knowledge maintenance').id;
  const { turnId } = ok(await call('thread.items', { threadId })).items.at(-1);
  return { threadId, turnId };
}

// Only the injected write fails. Remove the fault before Core opens the database again.
async function refuseWrite(trigger: string, requestId: string) {
  const database = workspaceDatabase();
  try {
    database.exec(
      'CREATE TRIGGER refuse_learning ' +
        trigger +
        " BEGIN SELECT RAISE(ABORT,'injected_write_failure'); END"
    );
    return await learn(requestId);
  } finally {
    database.exec('DROP TRIGGER IF EXISTS refuse_learning');
    database.close();
  }
}
const submit = {
  toolCalls: [{ name: 'knowledge_notebook_update', arguments: { summary: 'Harbour hours.' } }],
};

it('a maintenance timeout reduces the next batch without passing over either message (A-KNW-15)', async () => {
  const earlier = await say('The first train leaves at six.');
  const later = await say('The last train leaves at ten.');
  await core.stop();
  core = await startCore({
    dataRoot: team.dataRoot,
    mode: 'server',
    identified: true,
    shorterWaits: { overMs: 240_000, by: 30 },
  });
  provider.answer = () => ({ text: 'Reviewing.', hold: true });
  const interrupted = ok(await learn());
  expect(interrupted.outcome).toBe('failed');
  const { threadId, turnId } = interrupted;
  expect(ok(await call('turn.read', { threadId, turnId })).error.code).toBe(
    'knowledge_manager_timeout'
  );
  await core.stop();
  core = await start();
  const inputs: string[][] = [];
  provider.answer = (request) => {
    const input = JSON.stringify(request.body.messages);
    inputs.push([earlier, later].filter((id) => input.includes(id)));
    return submit;
  };
  expect(ok(await learn()).waitingMessages).toBe(1);
  expect(ok(await learn()).outcome).toBe('no-change');
  expect(inputs).toEqual([[earlier], [later]]);
});

it('does not pass an oversized Turn without its Audit after restart (A-KNW-14)', async () => {
  const large = await say('茶'.repeat(22000));
  const next = await say('Harbour opens at six.');
  const inputs: string[] = [];
  provider.answer = (request) => {
    inputs.push(JSON.stringify(request.body.messages));
    return submit;
  };
  const refused = await refuseWrite(
    "BEFORE INSERT ON audit_events WHEN NEW.action='knowledge.maintenance.skip'",
    randomUUID()
  );
  await core.kill();
  core = await start();
  const result = ok(await learn());
  const audit = ok(await call('audit.workspace-list', { limit: 100 })).auditEvents;
  expect(audit).toContainEqual(
    expect.objectContaining({ action: 'knowledge.maintenance.skip', resource: `turn:${large}` })
  );
  expect(ok(refused).outcome).toBe('failed');
  expect(result.outcome).toBe('no-change');
  expect(inputs.at(-1)?.includes(next)).toBe(true);
  expect(inputs.some((input) => input.includes('茶茶茶'))).toBe(false);
  expect(ok(await call('thread.items', { threadId: result.threadId })).items).toContainEqual(
    expect.objectContaining({ summary: expect.stringContaining(large) })
  );
});

function proposeHours() {
  const content = page('Hours', 'Closes at eight.', {
    kind: 'workspace',
    workspaceId: team.workspaceId,
  });
  provider.answer = (request) =>
    lastToolResult(request) === undefined
      ? {
          toolCalls: [
            {
              name: 'knowledge_notebook_edit',
              arguments: { changes: [{ path: 'hours.md', content }] },
            },
          ],
        }
      : submit;
}

// Git runs after the durable Proposal write. Hold off the next database write until Core stops.
async function storeProposal(requestId: string) {
  proposeHours();
  const request = learn(requestId).catch(() => null);
  await expect.poll(() => existsSync(join(bin, 'ready')), { timeout: 20000 }).toBe(true);
  return {
    async crash() {
      const lock = workspaceDatabase();
      try {
        lock.exec('BEGIN IMMEDIATE');
        await writeFile(join(bin, 'release'), '');
        await expect
          .poll(() => existsSync(join(bin, 'synced')), { interval: 10, timeout: 10000 })
          .toBe(true);
        await core.kill();
        await request;
      } finally {
        lock.close();
      }
    },
  };
}

it('reconciles a stored Proposal after a stop before completion and still learns the next message (A-KNW-14)', async () => {
  const first = await say('The harbour closes at eight.');
  const requestId = randomUUID();
  const interrupted = await storeProposal(requestId);
  const run = await latestRun();
  const next = await say('Closed on Sunday.');
  await interrupted.crash();
  const inputs: string[] = [];
  provider.answer = (request) => {
    inputs.push(JSON.stringify(request.body.messages));
    return submit;
  };
  core = await start();
  const key = {
    scopeKind: 'workspace' as const,
    ownerId: team.workspaceId,
    kind: 'workspace.settings',
    instanceId: 'default',
  };
  const current = await readStandingConfig(core, team.administrator.session, key);
  await applyStandingConfig(
    core,
    team.administrator.session,
    key,
    {
      ...current.document,
      knowledgeMaintenance: {
        enabled: false,
        schedule: { enabled: true },
        reviewRequiredPageIds: [],
      },
    },
    current,
    'Enable the daily knowledge maintenance schedule of this Workspace.'
  );
  await core.stop();
  core = await start();
  await expect
    .poll(
      async () => {
        const { items } = ok(await call('thread.items', { threadId: run.threadId }));
        return items
          .filter(
            (item: { knowledgeMaintenanceResult?: object }) => item.knowledgeMaintenanceResult
          )
          .map(
            (item: { knowledgeMaintenanceResult: { outcome: string } }) =>
              item.knowledgeMaintenanceResult.outcome
          );
      },
      { timeout: 30000 }
    )
    .toEqual(['review-required', 'no-change']);
  const original = ok(await learn(requestId));
  expect(original.outcome).toBe('review-required');
  expect(original.summary).toContain(original.proposalId);
  expect(inputs.some((text) => text.includes(next))).toBe(true);
  expect(inputs.some((text) => text.includes(first))).toBe(false);
});

it('a stop before hand-in leaves the message for another run, a stop after a stored Proposal completes it (A-KNW-14)', async () => {
  const first = await say('The harbour closes at eight.');
  provider.answer = () => ({ text: 'Reviewing.', hold: true });
  const before = learn();
  await expect.poll(provider.waiting, { timeout: 20000 }).toBe(1);
  const paused = await latestRun();
  expect(ok(await call('turn.interrupt', paused)).status).toBe('interrupted');
  expect(ok(await before).outcome).toBe('failed');
  provider.requests.length = 0;
  proposeHours();
  const after = learn();
  try {
    await expect.poll(() => existsSync(join(bin, 'ready')), { timeout: 20000 }).toBe(true);
    const stored = await latestRun();
    const stop = call('turn.interrupt', stored);
    await expect
      .poll(
        async () =>
          ok(await call('audit.workspace-list', { limit: 50 })).auditEvents.filter(
            (e: { action: string }) => e.action === 'turn.interrupt'
          ).length
      )
      .toBe(2);
    await writeFile(join(bin, 'release'), '');
    expect(ok(await stop).status).toBe('completed');
    const result = ok(await after);
    expect(result.outcome).toBe('review-required');
    expect(result.summary).toContain(result.proposalId);
    expect(result.summary).toMatch(/before the run stopped/);
    expect(provider.requests.some((r) => JSON.stringify(r.body.messages).includes(first))).toBe(
      true
    );
    const inputs: string[] = [];
    provider.answer = (r) => {
      inputs.push(JSON.stringify(r.body.messages));
      return submit;
    };
    ok(await learn());
    expect(inputs.some((text) => text.includes(first))).toBe(false);
  } finally {
    await writeFile(join(bin, 'release'), '');
    await after;
  }
});

it('an unreadable Proposal interrupts only its own recovery and leaves its messages for another run (A-KNW-14)', async () => {
  const first = await say('The harbour closes at eight.');
  const { id: threadId } = ok(
    await call('thread.create', { name: 'Question', visibility: 'workspace' })
  );
  provider.answer = () => ({ text: 'Reading.', hold: true });
  const question = call('conversation.submit', {
    threadId,
    input: 'What time is high tide?',
    targetRef: 'internal-role:knowledge-manager',
  }).catch(() => null);
  await expect.poll(provider.waiting, { timeout: 20000 }).toBe(1);
  const { turnId } = ok(await call('thread.items', { threadId })).items.at(-1);
  const interrupted = await storeProposal(randomUUID());
  const run = await latestRun();
  await interrupted.crash();
  await question;
  const database = workspaceDatabase();
  const actor = database.prepare('SELECT actor_json FROM notebook_proposals').pluck().get();
  // As in the damaged Proposal fixture, put the trigger back before Core sees the database.
  const changeActor = database.transaction((value: unknown) => {
    const trigger = database
      .prepare(
        "SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='notebook_proposals_no_update'"
      )
      .pluck()
      .get() as string;
    database.exec('DROP TRIGGER notebook_proposals_no_update');
    database.prepare('UPDATE notebook_proposals SET actor_json=?').run(value);
    database.exec(trigger);
  });
  try {
    changeActor('{}');
    core = await start();
    for (const ids of [run, { threadId, turnId }])
      expect(ok(await call('turn.read', ids)).status).toBe('interrupted');
  } finally {
    changeActor(actor);
    database.close();
  }
  let received = false;
  provider.answer = (r) => {
    received ||= JSON.stringify(r.body.messages).includes(first);
    return submit;
  };
  expect(ok(await learn()).outcome).toBe('no-change');
  expect(received).toBe(true);
});

it('retains a full list of deferred work across a failed run, a revision and a restart (A-KNW-14)', async () => {
  const { workspaceId, owner, dataRoot } = team;
  await writeFile(join(bin, 'release'), '');
  proposeHours();
  const proposal = ok(await learn());
  expect(proposal.outcome).toBe('review-required');
  const { id: threadId } = ok(
    await call('thread.create', { name: 'Seats', visibility: 'workspace' })
  );
  const append = async (text: string) =>
    ok(await call('thread.message-append', { threadId, text })).turnId;
  const ids: string[] = [];
  for (let n = 0; n < 64; n++) ids.push(await append(`Seat ${n}`));

  // Arrange a completed run which saw these 64 Turns while they were still running.
  // All have ended by the time Core opens the Workspace again.
  await core.stop();
  const scope = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
  const id = allocateEntityId('tu');
  try {
    await createTurn(scope, {
      turn: {
        id,
        owner: { kind: 'workspace', workspaceId },
        threadId: proposal.threadId,
        triggerActor: { kind: 'user', id: owner.userId },
        error: null,
        configVersion: null,
        startedAt: new Date().toISOString(),
        completedAt: null,
        durationMs: null,
      },
      preview: 'Maintain',
      start: true,
    });
    const { currentAdmissionOrder } = await readMaintenancePriorState(scope, proposal.threadId, id);
    await recordTurn(scope, id, {
      knowledgeMaintenance: {
        learnedThroughAdmissionOrder: currentAdmissionOrder - 1,
        deferredRunningTurnIds: ids,
      },
    });
    await endTurn(scope, id, { outcome: 'completed' });
  } finally {
    await shutdownCoreStorageClient(dataRoot);
  }
  core = await start();
  ids.push(await append('Last seat.'));
  provider.answer = () => ({ status: 400, message: 'Model setting refused.' });
  expect(ok(await learn()).outcome).toBe('failed');

  const note = 'Seats must be reserved.';
  const enter = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  provider.answer = async ({ raw }) => {
    if (raw.includes(note)) return { text: 'Held.', hold: true };
    enter.resolve();
    await release.promise;
    return submit;
  };
  const revision = call('knowledge.maintain', {
    proposalId: proposal.proposalId,
    instruction: 'Revise.',
  });
  const requestId = randomUUID();
  const tell = () => call('knowledge.tell', { content: note }, requestId);
  let kept: { sourceId: string; keptReason: string };
  try {
    await Promise.race([
      enter.promise,
      revision.then(() => {
        throw new Error('Revision ended before model work.');
      }),
    ]);
    kept = ok(await tell());
    expect(kept.keptReason).toBe('busy');
  } finally {
    release.resolve();
  }
  expect(ok(await revision).outcome).toBe('no-change');
  await expect.poll(provider.waiting, { timeout: 30000 }).toBe(1);
  await core.kill();

  const delivered: string[] = [];
  provider.answer = ({ raw }) => {
    if (raw.includes(note)) delivered.push(note);
    delivered.push(
      ...ids.filter((id) => raw.includes(id)).sort((a, b) => raw.indexOf(a) - raw.indexOf(b))
    );
    return submit;
  };
  core = await start();
  await expect
    .poll(async () => ok(await tell()), { timeout: 30000 })
    .toMatchObject({ outcome: 'no-change', sourceId: kept.sourceId });
  expect(delivered).toEqual([note]);
  for (let i = 0; i < 6; i++) expect(ok(await learn()).outcome).toBe('no-change');
  expect(delivered).toEqual([note, ...ids]);
}, 180000);
