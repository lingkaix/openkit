import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as evidenceBundles from '../evidence-bundles.js';
import {
  compactWorkspaceEvidenceBundles,
  listWorkspaceEvidenceBundles,
  readWorkObservationBody,
  workObservationBodyBundleId,
} from '../evidence-bundles.js';
import { FsStore } from '../lib/store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { createTestStore } from '../test-support/store.js';
import {
  ControlStoreWorkerError,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { openAdmittedWorkspaceReadDb, openWorkspaceDb, type WorkspaceDb } from './db.js';
import { applyScopedMigrations } from './migrate.js';
import {
  appendWorkObservation,
  applyControlWorkObservation,
  parseWorkObservationRecord,
  prepareControlWorkObservation,
  readThreadRuntimeActivity,
  readWorkObservations,
  readWorkObservationTurnBinding,
  type WorkObservationDraft,
} from './work-observations.js';

const roots: string[] = [];
const databases: WorkspaceDb[] = [];
afterEach(async () => {
  for (const db of databases.splice(0)) if (db.sqlite.open) db.sqlite.close();
  await shutdownControlStoreWorkerClient();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Checks the native owner's redacted refusal without expecting internal diagnostics across transport. */
async function expectNativeObservationRefusal(result: Promise<unknown>): Promise<void> {
  await expect(result).rejects.toBeInstanceOf(ControlStoreWorkerError);
  await expect(result).rejects.toMatchObject({ code: 'sql-failed', commit: 'not-committed' });
}

/** Creates an actual persisted admission and Workspace evidence database. */
async function fixture(value: 'off' | 'on' = 'on') {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-observations-'));
  roots.push(dataRoot);
  const store = createTestStore({ dataRoot });
  const workspace = await store.createWorkspace('Capture');
  const thread = await store.createThread(workspace.id, 'Capture');
  const turn = await store.createTurn(
    workspace.id,
    thread.id,
    'Request',
    { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
    null,
    { captureCoverage: { scope: 'server', value } }
  );
  const db = openWorkspaceDb(dataRoot, workspace.id);
  databases.push(db);
  applyScopedMigrations(db);
  const owner = { threadId: thread.id, turnId: turn.id };
  const turnRoot = join(
    dataRoot,
    'workspaces',
    workspace.id,
    'threads',
    thread.id,
    'turns',
    turn.id
  );
  return { dataRoot, store, db, owner, turnRoot };
}

/** Reads exact retained observation descriptors and injects faults in their real native authority. */
function observationAuthority(f: Awaited<ReturnType<typeof fixture>>) {
  return {
    read(): string {
      const rows = f.db.sqlite
        .prepare(
          'SELECT record_json FROM control_work_observations WHERE turn_id=? ORDER BY sequence'
        )
        .all(f.owner.turnId) as { record_json: string }[];
      return rows.map((row) => row.record_json).join('\n') + (rows.length ? '\n' : '');
    },
    write(bytes: string): void {
      const rows = bytes.trim().split('\n');
      const update = f.db.sqlite.prepare(
        'UPDATE control_work_observations SET record_json=? WHERE turn_id=? AND sequence=?'
      );
      f.db.sqlite.transaction(() => {
        for (const [index, row] of rows.entries()) update.run(row, f.owner.turnId, index + 1);
      })();
    },
  };
}

/** Reads exact retained Turn bytes; fault injection keeps the indexed native identity unchanged. */
function turnAuthority(f: Awaited<ReturnType<typeof fixture>>) {
  return {
    read(): string {
      return (
        f.db.sqlite
          .prepare('SELECT record_json FROM control_turns WHERE id=?')
          .get(f.owner.turnId) as { record_json: string }
      ).record_json;
    },
    write(bytes: string): void {
      f.db.sqlite
        .prepare('UPDATE control_turns SET record_json=? WHERE id=?')
        .run(bytes, f.owner.turnId);
    },
  };
}

/** Admits an ordinary reply through the real Item writer, independently of native observation identity. */
async function admitReply(f: Awaited<ReturnType<typeof fixture>>, text: string) {
  const item = {
    id: testEntityId('it', `ordinary-${f.owner.turnId}`),
    owner: { kind: 'workspace', workspaceId: f.db.workspaceId },
    ...f.owner,
    type: 'assistant-message',
    status: 'completed',
    text,
    createdAt: '2026-09-22T00:00:10.000Z',
    completedAt: '2026-09-22T00:00:10.000Z',
  } as const;
  await f.store.createItem(item);
  return item;
}

/** Gateway metadata used to prove the shared inline-body path independently of worker transport. */
function model(id = 'observation-one'): WorkObservationDraft {
  return {
    id,
    type: 'model.observed',
    ts: '2026-09-22T00:00:00.000Z',
    obs: 'llm-gateway',
    ret: 'turn-evidence',
    payload: {
      attempt: 0,
      direction: 'response',
      event: 'text_end',
      runtimeOriginRef: null,
      content: { state: 'expected' },
    },
  };
}

/** Minimal Core environment evidence, with no synthetic admission for older records. */
function environment(workspaceId: string, assistantSkillAdmission?: unknown): WorkObservationDraft {
  return {
    id: 'environment-one',
    type: 'env.bound',
    ts: '2026-09-22T00:00:00.000Z',
    obs: 'nanocore',
    ret: 'turn-evidence',
    payload: {
      version: '1',
      workspaceId,
      systemPromptDigest: `sha256:${'a'.repeat(64)}`,
      tools: [],
      ...(assistantSkillAdmission === undefined ? {} : { assistantSkillAdmission }),
    },
  };
}

const admittedSkill = {
  skillId: 'source-skill',
  versionId: `sha256:${'b'.repeat(64)}`,
  contentDigest: `sha256:${'b'.repeat(64)}`,
};

/** Source-validated outward assistant fact with an exact expected body declaration. */
function assistant(bytes: Uint8Array): WorkObservationDraft {
  return {
    id: 'assistant-one',
    type: 'runtime.observed',
    ts: '2026-09-22T00:00:00.000Z',
    obs: 'worker-shim',
    payload: {
      observationId: 'assistant-one',
      sourceRef: 'source-one',
      sourceSequence: 1,
      observedAt: '2026-09-22T00:00:00.000Z',
      fact: {
        kind: 'assistant',
        runtimeOriginRef: 'origin-child',
        phase: 'completed',
        messageRef: 'message-one',
        representation: 'snapshot',
      },
      content: {
        state: 'expected',
        bytes: bytes.byteLength,
        sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
        chunkCount: Math.ceil(bytes.byteLength / (48 * 1024)),
        mediaType: 'text/plain',
        boundary: 'outward-assistant-v1',
      },
    },
  };
}

it.each(['self-parent', 'legacy-thread-owner', 'legacy-turn-owner', 'malformed-login'] as const)(
  'rejects %s in both the narrow binding and the native observation writer',
  async (fault) => {
    const f = await fixture();
    const table = fault === 'legacy-turn-owner' ? 'control_turns' : 'control_threads';
    const id = fault === 'legacy-turn-owner' ? f.owner.turnId : f.owner.threadId;
    const stored = f.db.sqlite.prepare(`SELECT record_json FROM ${table} WHERE id=?`).get(id) as {
      record_json: string;
    };
    const record = JSON.parse(stored.record_json);
    if (fault === 'self-parent') record.parentThreadId = f.owner.threadId;
    else if (fault === 'malformed-login') {
      record.login = { referenceId: null };
      record.requiredFeatures.push('openkit.thread-login.v1');
    } else {
      record.workspaceId = testEntityId('ws', 'foreign-observation-workspace');
    }
    f.db.sqlite
      .prepare(`UPDATE ${table} SET record_json=? WHERE id=?`)
      .run(JSON.stringify(record), id);
    expect(() => readWorkObservationTurnBinding(f.db, f.owner)).toThrow(/recovery_required/);
    await expectNativeObservationRefusal(
      appendWorkObservation(f.db, {
        ...f.owner,
        observation: model(),
        bodies: [],
      })
    );
  }
);

describe('durable work observations', () => {
  it('reads retained environments without inserting an Assistant Skill admission default', async () => {
    const f = await fixture('off');
    await appendWorkObservation(f.db, {
      ...f.owner,
      observation: environment(f.db.workspaceId),
      bodies: [],
    });
    const path = observationAuthority(f);
    const bytes = path.read();
    await shutdownControlStoreWorkerClient();
    f.db.sqlite.close();
    const reopened = openWorkspaceDb(f.dataRoot, f.db.workspaceId);
    databases.push(reopened);
    f.db = reopened;
    const rows = readWorkObservations(reopened, f.owner);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload).not.toHaveProperty('assistantSkillAdmission');
    expect(path.read()).toBe(bytes);
    await expectNativeObservationRefusal(
      appendWorkObservation(reopened, {
        ...f.owner,
        observation: environment(f.db.workspaceId, { catalogRevision: null, skills: [] }),
        bodies: [],
      })
    );
    expect(path.read()).toBe(bytes);
    expect(
      (
        await appendWorkObservation(reopened, {
          ...f.owner,
          observation: environment(f.db.workspaceId),
          bodies: [],
        })
      ).disposition
    ).toBe('duplicate');
    expect(path.read()).toBe(bytes);
  });

  it.each([
    { catalogRevision: null, skills: [] },
    { catalogRevision: 0, skills: [admittedSkill] },
    {
      catalogRevision: 7,
      skills: [admittedSkill, { ...admittedSkill, skillId: 'source-skill-two' }],
    },
  ])('retains exact Assistant Skill admission with full I/O off: %j', async (admission) => {
    const f = await fixture('off');
    const timeline = readThreadRuntimeActivity(f.db, {
      threadId: f.owner.threadId,
      turnIds: [f.owner.turnId],
    });
    const input = {
      ...f.owner,
      observation: environment(f.db.workspaceId, admission),
      bodies: [],
    };
    expect((await appendWorkObservation(f.db, input)).disposition).toBe('committed');
    const path = observationAuthority(f);
    const bytes = path.read();
    expect(JSON.parse(bytes).payload.assistantSkillAdmission).toEqual(admission);
    expect((await appendWorkObservation(f.db, input)).disposition).toBe('duplicate');
    expect(path.read()).toBe(bytes);
    await shutdownControlStoreWorkerClient();
    f.db.sqlite.close();
    const reopened = openWorkspaceDb(f.dataRoot, f.db.workspaceId);
    databases.push(reopened);
    f.db = reopened;
    const rows = readWorkObservations(reopened, f.owner);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload.assistantSkillAdmission).toEqual(admission);
    expect(rows[0]?.ret).toBe('turn-evidence');
    expect(rows[0]?.payload).not.toHaveProperty('bodies');
    expect(listWorkspaceEvidenceBundles(reopened, f.db.workspaceId)).toEqual([]);
    expect(
      readThreadRuntimeActivity(reopened, {
        threadId: f.owner.threadId,
        turnIds: [f.owner.turnId],
      })
    ).toEqual(timeline);
    expect((await appendWorkObservation(reopened, input)).disposition).toBe('duplicate');
    expect(path.read()).toBe(bytes);
  });

  it.each([
    { catalogRevision: 8, skills: [admittedSkill] },
    { catalogRevision: 7, skills: [{ ...admittedSkill, skillId: 'other-skill' }] },
    {
      catalogRevision: 7,
      skills: [
        {
          ...admittedSkill,
          versionId: `sha256:${'c'.repeat(64)}`,
          contentDigest: `sha256:${'c'.repeat(64)}`,
        },
      ],
    },
    { catalogRevision: null, skills: [] },
  ])('refuses changed valid Assistant Skill admission under one identity: %j', async (changed) => {
    const f = await fixture('off');
    const input = {
      ...f.owner,
      observation: environment(f.db.workspaceId, { catalogRevision: 7, skills: [admittedSkill] }),
      bodies: [],
    };
    await appendWorkObservation(f.db, input);
    const path = observationAuthority(f);
    const bytes = path.read();
    await expectNativeObservationRefusal(
      appendWorkObservation(f.db, {
        ...input,
        observation: environment(f.db.workspaceId, changed),
      })
    );
    expect(path.read()).toBe(bytes);
    expect(readWorkObservations(f.db, f.owner)).toHaveLength(1);
    expect((await appendWorkObservation(f.db, input)).disposition).toBe('duplicate');
    expect(path.read()).toBe(bytes);
  });

  it.each([
    ['null tuple', null],
    ['missing revision', { skills: [] }],
    ['missing skills', { catalogRevision: null }],
    ['negative revision', { catalogRevision: -1, skills: [admittedSkill] }],
    ['fractional revision', { catalogRevision: 1.5, skills: [admittedSkill] }],
    ['string revision', { catalogRevision: '7', skills: [admittedSkill] }],
    ['empty with revision', { catalogRevision: 0, skills: [] }],
    ['selected without revision', { catalogRevision: null, skills: [admittedSkill] }],
    ['duplicate IDs', { catalogRevision: 7, skills: [admittedSkill, admittedSkill] }],
    [
      'unordered IDs',
      { catalogRevision: 7, skills: [admittedSkill, { ...admittedSkill, skillId: 'alpha' }] },
    ],
    ['invalid ID', { catalogRevision: 7, skills: [{ ...admittedSkill, skillId: 'Source Skill' }] }],
    [
      'missing digest',
      {
        catalogRevision: 7,
        skills: [{ skillId: 'source-skill', versionId: admittedSkill.versionId }],
      },
    ],
    [
      'invalid digest',
      { catalogRevision: 7, skills: [{ ...admittedSkill, contentDigest: 'b'.repeat(64) }] },
    ],
    [
      'equal malformed version and digest',
      {
        catalogRevision: 7,
        skills: [{ ...admittedSkill, versionId: 'b'.repeat(64), contentDigest: 'b'.repeat(64) }],
      },
    ],
    [
      'changed digest only',
      {
        catalogRevision: 7,
        skills: [{ ...admittedSkill, contentDigest: `sha256:${'c'.repeat(64)}` }],
      },
    ],
    [
      'changed version only',
      { catalogRevision: 7, skills: [{ ...admittedSkill, versionId: `sha256:${'c'.repeat(64)}` }] },
    ],
    [
      'extra admission content',
      { catalogRevision: 7, skills: [admittedSkill], prompt: 'unowned prompt' },
    ],
    ...['name', 'description', 'body', 'path', 'credentials', 'inputSchema'].map((key) => [
      `extra Skill ${key}`,
      { catalogRevision: 7, skills: [{ ...admittedSkill, [key]: 'unowned content' }] },
    ]),
  ])(
    'rejects malformed Assistant Skill admission before persistence: %s',
    async (_name, admission) => {
      const f = await fixture('off');
      const observation = environment(f.db.workspaceId, admission);
      expect(() =>
        parseWorkObservationRecord({ ...observation, turnId: f.owner.turnId, v: 1, seq: 1 })
      ).toThrow();
      await expect(
        appendWorkObservation(f.db, { ...f.owner, observation, bodies: [] })
      ).rejects.toThrow();
      expect(readWorkObservations(f.db, f.owner)).toEqual([]);
      expect(observationAuthority(f).read()).toBe('');
      expect(existsSync(join(f.turnRoot, 'observations.jsonl'))).toBe(false);
    }
  );

  it('reads appends and reopens observations with annotated owning Turn attribution', async () => {
    const f = await fixture();
    expect(readWorkObservations(f.db, f.owner)).toEqual([]);
    const turnPath = turnAuthority(f);
    await shutdownControlStoreWorkerClient();
    const retained = JSON.parse(turnPath.read());
    retained.triggerActor.futureNote = 'Retained attribution';
    turnPath.write(`${JSON.stringify(retained, null, 2)}\n`);
    expect(new FsStore({ dataRoot: f.dataRoot }).getTurnById(f.owner.turnId)?.triggerActor).toEqual(
      {
        kind: 'user',
        id: 'usr_00000000-0000-7000-8000-000000000001',
      }
    );
    expect(readWorkObservations(f.db, f.owner)).toEqual([]);
    const appended = await appendWorkObservation(f.db, {
      ...f.owner,
      observation: model(),
      bodies: [],
    });
    expect(appended.disposition).toBe('committed');
    await shutdownControlStoreWorkerClient();
    f.db.sqlite.close();
    const reopened = openWorkspaceDb(f.dataRoot, f.db.workspaceId);
    databases.push(reopened);
    f.db = reopened;
    expect(readWorkObservations(reopened, f.owner)).toEqual([appended.observation]);
    expect(
      (await appendWorkObservation(reopened, { ...f.owner, observation: model(), bodies: [] }))
        .disposition
    ).toBe('duplicate');
    expect(JSON.parse(turnPath.read()).triggerActor).toEqual(retained.triggerActor);
    expect(new FsStore({ dataRoot: f.dataRoot }).getTurnById(f.owner.turnId)?.triggerActor).toEqual(
      {
        kind: 'user',
        id: 'usr_00000000-0000-7000-8000-000000000001',
      }
    );
  });

  it.each(['running', 'pending'] as const)(
    'does constant prior-row parse work in the native SQL body for a %s Turn',
    async (status) => {
      const f = await fixture('off');
      await f.store.updateTurn(f.owner.turnId, { status });
      await appendWorkObservation(f.db, { ...f.owner, observation: model('warm'), bodies: [] });
      await shutdownControlStoreWorkerClient();
      // This L1 check proves SQL-body parsing only; transport acknowledgement is covered by append/reopen checks.
      // A Main-thread spy cannot observe worker parsing.
      const parse = vi.spyOn(JSON, 'parse');
      try {
        for (let index = 0; index < 20; index++) {
          parse.mockClear();
          const id = `delta-${index}`;
          f.db.sqlite.transaction(() =>
            applyControlWorkObservation(
              f.db.sqlite,
              { kind: 'workspace', workspaceId: f.db.workspaceId },
              prepareControlWorkObservation(
                { kind: 'workspace', workspaceId: f.db.workspaceId },
                { ...f.owner, observation: model(id), bodies: [] }
              )
            )
          )();
          const priorRows = parse.mock.calls.filter(
            ([text]) =>
              typeof text === 'string' &&
              text.includes('"seq":') &&
              text.includes('"type":"model.observed"') &&
              !text.includes(`"id":"${id}"`)
          );
          expect(priorRows).toHaveLength(0);
        }
        parse.mockClear();
        expect(readWorkObservations(f.db, f.owner)).toHaveLength(21);
        expect(parse.mock.calls.filter(([text]) => text.includes('"seq":'))).toHaveLength(21);
      } finally {
        parse.mockRestore();
      }
    }
  );

  it('revalidates externally changed ledgers and does not trust returned observation objects', async () => {
    const f = await fixture('off');
    const input = { ...f.owner, observation: model(), bodies: [] };
    const result = await appendWorkObservation(f.db, input);
    (result.observation.payload.content as { state: string }).state = 'off';
    expect((await appendWorkObservation(f.db, input)).disposition).toBe('duplicate');
    const path = observationAuthority(f);
    const original = path.read();
    await shutdownControlStoreWorkerClient();
    // Same-length replacement must invalidate state, not just growth or truncation.
    const corrupt = original.replace('"seq":1', '"seq":9');
    path.write(corrupt);
    expect(() => readWorkObservations(f.db, f.owner)).toThrow(/native observation index mismatch/);
    await expectNativeObservationRefusal(appendWorkObservation(f.db, input));
    expect(path.read()).toBe(corrupt);
    await shutdownControlStoreWorkerClient();
    path.write(original);
    expect((await appendWorkObservation(f.db, input)).disposition).toBe('duplicate');
    expect(path.read()).toBe(original);
    await shutdownControlStoreWorkerClient();
    f.db.sqlite.close();
    const reopened = openWorkspaceDb(f.dataRoot, f.db.workspaceId);
    databases.push(reopened);
    f.db = reopened;
    await shutdownControlStoreWorkerClient();
    path.write(corrupt);
    await expectNativeObservationRefusal(appendWorkObservation(reopened, input));
    expect(path.read()).toBe(corrupt);
    await shutdownControlStoreWorkerClient();
    path.write(original);
    expect((await appendWorkObservation(reopened, input)).disposition).toBe('duplicate');
    expect(path.read()).toBe(original);
  });

  it('refuses body effects for an observation kind without a body declaration', async () => {
    const f = await fixture();
    await expect(
      appendWorkObservation(f.db, {
        ...f.owner,
        observation: {
          id: 'env-with-body',
          type: 'env.bound',
          obs: 'nanocore',
          ts: '2026-09-29T00:00:00.000Z',
          payload: {
            version: '1',
            workspaceId: f.db.workspaceId,
            content: { state: 'expected' },
            systemPromptDigest: `sha256:${'a'.repeat(64)}`,
            tools: [],
          },
        },
        bodies: [
          {
            id: 'undeclared',
            bytes: Buffer.from('Unconsumed prompt bytes'),
            mediaType: 'text/plain',
            boundary: 'gateway-request-v1',
          },
        ],
      })
    ).rejects.toThrow('Observation body requires a unique expected-content declaration');
    expect(readWorkObservations(f.db, f.owner)).toEqual([]);
  });
  it('normalizes model sampling, content, body and publication additions while retaining their bytes', async () => {
    const f = await fixture();
    const observation = {
      ...model('model-request'),
      payload: {
        attempt: 0,
        direction: 'request',
        event: 'request',
        runtimeOriginRef: null,
        content: { state: 'expected', futureNote: 'ignored' },
        providerRef: 'provider',
        model: 'model',
        systemPromptDigest: `sha256:${'d'.repeat(64)}`,
        sampling: { temperature: 0, futureNote: 'ignored' },
        futureNote: 'ignored',
      },
    };
    const bytes = Buffer.from('Owned model evidence');
    await appendWorkObservation(f.db, {
      ...f.owner,
      observation,
      bodies: [{ id: 'model-body', bytes, mediaType: 'text/plain', boundary: 'model-request-v1' }],
    });
    const path = observationAuthority(f);
    const rows = path
      .read()
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(JSON.stringify(rows)).not.toContain('futureNote');
    await shutdownControlStoreWorkerClient();
    for (const row of rows) {
      row.futureNote = 'retained';
      row.payload.futureNote = 'retained';
      for (const descriptor of row.payload.bodies) descriptor.futureNote = 'retained';
      for (const ref of row.refs ?? []) ref.futureNote = 'retained';
    }
    rows[0].payload.content.futureNote = 'retained';
    rows[0].payload.sampling.futureNote = 'retained';
    path.write(`${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
    const retained = path.read();
    expect(JSON.stringify(readWorkObservations(f.db, f.owner))).not.toContain('futureNote');
    expect(
      (await appendWorkObservation(f.db, { ...f.owner, observation, bodies: [] })).disposition
    ).toBe('duplicate');
    expect(path.read()).toBe(retained);
    expect(() =>
      parseWorkObservationRecord({
        ...rows[0],
        payload: { ...rows[0].payload, turnId: 'tu_00000000-0000-7f7b-9b65-51065b0acd8c' },
      })
    ).toThrow(/header identity/);
  });
  it('normalizes live nested additions and reopens annotated history without rewriting its evidence', async () => {
    const f = await fixture();
    const bytes = Buffer.from('Retained descriptive evidence');
    const observation = assistant(bytes);
    const extended = structuredClone(observation);
    (extended.payload.fact as Record<string, unknown>).futureNote = 'ignored';
    (extended.payload.content as Record<string, unknown>).futureNote = 'ignored';
    extended.payload.futureNote = 'ignored';
    const body = {
      id: 'assistant',
      bytes,
      mediaType: 'text/plain',
      boundary: 'outward-assistant-v1',
    };
    const admitted = await appendWorkObservation(f.db, {
      ...f.owner,
      observation: extended,
      bodies: [body],
    });
    expect(JSON.stringify(admitted.observation)).not.toContain('futureNote');
    const path = observationAuthority(f);
    const rows = path
      .read()
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    await shutdownControlStoreWorkerClient();
    for (const row of rows) {
      row.futureNote = 'retained';
      row.payload.futureNote = 'retained';
      for (const ref of row.refs ?? []) ref.futureNote = 'retained';
      for (const descriptor of row.payload.bodies ?? []) descriptor.futureNote = 'retained';
    }
    rows[0].payload.fact.futureNote = 'retained';
    rows[0].payload.content.futureNote = 'retained';
    path.write(`${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
    const retainedBytes = path.read();
    expect(JSON.stringify(readWorkObservations(f.db, f.owner))).not.toContain('futureNote');
    expect(
      (await appendWorkObservation(f.db, { ...f.owner, observation, bodies: [body] })).disposition
    ).toBe('duplicate');
    expect(path.read()).toBe(retainedBytes);
    await shutdownControlStoreWorkerClient();
    f.db.sqlite.close();
    const reopened = openWorkspaceDb(f.dataRoot, f.db.workspaceId);
    databases.push(reopened);
    f.db = reopened;
    expect(readWorkObservations(reopened, f.owner)).toHaveLength(2);
    // F1 oracle alignment: annotated raw evidence stays readable by its owner, not as an ordinary excerpt.
    const publication = readWorkObservations(reopened, f.owner)[1]!;
    expect(
      readWorkObservationBody(reopened, {
        ...f.owner,
        bundleId: publication.refs![0]!.locator,
        createdAt: observation.ts,
        sha256: publication.refs![0]!.digest!,
      })
    ).toEqual(bytes);
    expect(
      readThreadRuntimeActivity(reopened, {
        threadId: f.owner.threadId,
        turnIds: [f.owner.turnId],
      })[0]?.entries[0]?.text
    ).toBeUndefined();
  });
  it('publishes a large exact body through the native owner while Main has only a readonly Workspace handle', async () => {
    const f = await fixture();
    const workspaceId = f.db.workspaceId;
    await shutdownControlStoreWorkerClient();
    f.db.sqlite.close();
    const reader = openAdmittedWorkspaceReadDb(f.dataRoot, workspaceId);
    databases.push(reader);
    f.db = reader;
    expect(reader.sqlite.readonly).toBe(true);
    expect(reader.sqlite.pragma('query_only', { simple: true })).toBe(1);

    const bytes = Buffer.concat([
      Buffer.alloc(1024 * 1024, 0xa5),
      Buffer.from([0, 255, 10, 13, 0xe9, 0x9b, 0xaa]),
    ]);
    const input = {
      ...f.owner,
      observation: model('native-large-body'),
      bodies: [
        {
          id: 'semantic',
          bytes,
          mediaType: 'application/octet-stream',
          boundary: 'test-binary-v1',
        },
      ],
    };
    const result = await appendWorkObservation(reader, input);
    expect(result.observation.refs).toBeUndefined();
    const committed = readWorkObservations(reader, f.owner);
    expect(committed.map((row) => row.type)).toEqual(['model.observed', 'content.published']);
    const ref = committed[1]!.refs![0]!;
    expect(ref.digest).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(
      readWorkObservationBody(reader, {
        ...f.owner,
        bundleId: ref.locator,
        createdAt: result.observation.ts,
        sha256: ref.digest!,
      })
    ).toEqual(bytes);

    reader.sqlite.close();
    await shutdownControlStoreWorkerClient();
    const reopened = openAdmittedWorkspaceReadDb(f.dataRoot, workspaceId);
    databases.push(reopened);
    f.db = reopened;
    expect(reopened.sqlite.readonly).toBe(true);
    expect(reopened.sqlite.pragma('query_only', { simple: true })).toBe(1);
    expect(readWorkObservations(reopened, f.owner)).toEqual(committed);
    expect(
      readWorkObservationBody(reopened, {
        ...f.owner,
        bundleId: ref.locator,
        createdAt: result.observation.ts,
        sha256: ref.digest!,
      })
    ).toEqual(bytes);
  });
  it.skipIf(process.platform === 'win32').each(['before-publication', 'after-publication'])(
    'preserves the blob/reference boundary after SIGKILL %s and reopen',
    async (boundary) => {
      const f = await fixture();
      const workspaceId = f.db.workspaceId;
      const bytes = Buffer.from('  crash boundary 世界\n\tfinal\r\n');
      const observation = assistant(bytes);
      const body = {
        id: 'assistant',
        bytes,
        mediaType: 'text/plain',
        boundary: 'outward-assistant-v1',
      };
      const input = { ...f.owner, observation, bodies: [body] };
      const bundleId = workObservationBodyBundleId(
        workspaceId,
        f.owner.threadId,
        f.owner.turnId,
        observation.id,
        body.id
      );
      await shutdownControlStoreWorkerClient();
      f.db.sqlite.close();

      // Exercise the real writers in a process that cannot run database or filesystem cleanup.
      // The actual Worker stops after its independent evidence commit, before the publication reference.
      // SIGKILL removes process state; it does not discard the kernel cache or emulate power loss.
      // A file entry keeps eval-only input-type flags out of the real native Worker's inherited arguments.
      const childPath = join(f.dataRoot, 'observation-crash-child.mjs');
      writeFileSync(
        childPath,
        `import fs from 'node:fs';
const input = JSON.parse(process.argv[2]);
const { createRequire, syncBuiltinESMExports } = await import('node:module');
const require = createRequire(input.clientModule);
if (input.boundary === 'before-publication') {
  const threads = require('node:worker_threads');
  const RealWorker = threads.Worker;
  threads.Worker = class extends RealWorker {
    constructor(filename, options) {
      const prelude = \`
        const { parentPort, workerData } = require('node:worker_threads');
        const Database = require(workerData.workBodyDatabaseModule);
        const prepare = Database.prototype.prepare;
        Database.prototype.prepare = function(sql) {
          const statement = prepare.call(this, sql);
          if (/INSERT INTO evidence_bundles/i.test(sql)) {
            const run = statement.run.bind(statement);
            statement.run = (...args) => {
              const result = run(...args);
              parentPort.postMessage({ workBodyBoundary: true });
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
              return result;
            };
          }
          return statement;
        };
      \`;
      const entry = options?.eval ? String(filename) : 'import(' + JSON.stringify(String(filename)) + ');';
      super(prelude + entry, {
        ...options, eval: true,
        workerData: { ...options?.workerData, workBodyDatabaseModule: require.resolve('better-sqlite3') },
      });
      this.on('message', (message) => {
        if (message.workBodyBoundary) {
          fs.writeSync(1, 'before-publication');
          process.kill(process.pid, 'SIGKILL');
        }
      });
    }
  };
  syncBuiltinESMExports();
}
const { openAdmittedWorkspaceReadDb } = await import(input.dbModule);
const { appendWorkObservation } = await import(input.observationModule);
const db = openAdmittedWorkspaceReadDb(input.dataRoot, input.workspaceId);
await appendWorkObservation(db, { ...input.owner, observation: input.observation, bodies: [{ ...input.body, bytes: Buffer.from(input.body.bytes) }] });
fs.writeSync(1, 'after-publication');
process.kill(process.pid, 'SIGKILL');`
      );
      const exited = spawnSync(
        process.execPath,
        [
          '--import',
          'tsx',
          childPath,
          JSON.stringify({
            dataRoot: f.dataRoot,
            workspaceId,
            owner: f.owner,
            observation,
            body: { ...body, bytes: [...bytes] },
            boundary,
            dbModule: new URL('./db.ts', import.meta.url).href,
            observationModule: new URL('./work-observations.ts', import.meta.url).href,
            clientModule: new URL('./control-store-worker-client.ts', import.meta.url).href,
          }),
        ],
        { encoding: 'utf8', timeout: 15_000 }
      );
      expect(exited.error).toBeUndefined();
      expect(exited.stderr).toBe('');
      expect(exited.signal).toBe('SIGKILL');
      expect(exited.stdout).toBe(boundary);

      const reopened = openWorkspaceDb(f.dataRoot, workspaceId);
      databases.push(reopened);
      f.db = reopened;
      const blobPath = join(
        f.dataRoot,
        'workspaces',
        workspaceId,
        'evidence',
        'backend',
        bundleId,
        'raw',
        'content'
      );
      expect(readFileSync(blobPath)).toEqual(bytes);
      const rows = readWorkObservations(reopened, f.owner);
      expect(rows.map((row) => row.type)).toEqual(
        boundary === 'before-publication'
          ? ['runtime.observed']
          : ['runtime.observed', 'content.published']
      );
      expect(rows[0]?.refs).toBeUndefined();
      expect((await appendWorkObservation(reopened, { ...input, bodies: [] })).disposition).toBe(
        'duplicate'
      );
      expect(readWorkObservations(reopened, f.owner)).toEqual(rows);
      if (boundary === 'before-publication') {
        expect(
          readThreadRuntimeActivity(reopened, {
            threadId: f.owner.threadId,
            turnIds: [f.owner.turnId],
          })[0]?.entries.some((entry) => entry.text)
        ).toBe(false);
      }

      // Only an exact-content retry may endorse the orphan; metadata replay must not do so.
      await appendWorkObservation(reopened, input);
      const published = readWorkObservations(reopened, f.owner);
      expect(published).toHaveLength(2);
      const publication = published[1]!;
      expect(publication.parent).toBe(observation.id);
      expect(publication.refs).toEqual([
        {
          kind: 'evidence-bundle',
          scope: { workspaceId, pathClass: 'backend' },
          locator: bundleId,
          digest: createHash('sha256').update(bytes).digest('hex'),
          edge: 'publication',
        },
      ]);
      expect(
        readWorkObservationBody(reopened, {
          ...f.owner,
          bundleId,
          createdAt: observation.ts,
          sha256: publication.refs![0]!.digest!,
        })
      ).toEqual(bytes);
      expect((await appendWorkObservation(reopened, input)).disposition).toBe('duplicate');
      expect(readWorkObservations(reopened, f.owner)).toEqual(published);
    }
  );

  it('retains exact Unicode/whitespace separately, then publishes; reload and replay preserve identity', async () => {
    const f = await fixture();
    const bytes = Buffer.from('  hello 世界\n\tfinal\r\n');
    const input = {
      ...f.owner,
      observation: model(),
      bodies: [{ id: 'semantic', bytes, mediaType: 'text/plain', boundary: 'test-semantic-v1' }],
    };
    const first = await appendWorkObservation(f.db, input);
    expect(first.observation.refs).toBeUndefined();
    const rows = readWorkObservations(f.db, f.owner);
    expect(rows.map((row) => [row.type, row.seq])).toEqual([
      ['model.observed', 1],
      ['content.published', 2],
    ]);
    const ref = rows[1]?.refs?.[0];
    expect(ref).toBeDefined();
    expect(
      readWorkObservationBody(f.db, {
        bundleId: ref!.locator,
        ...f.owner,
        createdAt: first.observation.ts,
        sha256: ref!.digest!,
      })
    ).toEqual(bytes);
    expect(observationAuthority(f).read()).not.toContain('hello');
    expect(listWorkspaceEvidenceBundles(f.db, f.db.workspaceId)).toEqual([]);
    await shutdownControlStoreWorkerClient();
    f.db.sqlite.close();
    const reopened = openWorkspaceDb(f.dataRoot, f.db.workspaceId);
    databases.push(reopened);
    f.db = reopened;
    expect((await appendWorkObservation(reopened, input)).disposition).toBe('duplicate');
    expect((await appendWorkObservation(reopened, { ...input, bodies: [] })).disposition).toBe(
      'duplicate'
    );
    expect(readWorkObservations(reopened, f.owner)).toEqual(rows);
    const beforeConflict = observationAuthority(f).read();
    await expectNativeObservationRefusal(
      appendWorkObservation(reopened, {
        ...input,
        bodies: [{ ...input.bodies[0]!, bytes: Buffer.from('changed') }],
      })
    );
    expect(observationAuthority(f).read()).toBe(beforeConflict);
    expect((await appendWorkObservation(reopened, input)).disposition).toBe('duplicate');
    expect(observationAuthority(f).read()).toBe(beforeConflict);
    expect(JSON.parse(turnAuthority(f).read()).requiredFeatures).toContain(
      'openkit.work-observations.v1'
    );
    await f.store.updateTurn(f.owner.turnId, {
      status: 'failed',
      completedAt: new Date().toISOString(),
      error: { code: 'test', message: 'test' },
    });
    expect(JSON.parse(turnAuthority(f).read()).requiredFeatures).toContain(
      'openkit.work-observations.v1'
    );
  });

  it('records deferred byte identity without retaining content, then publishes only exact admitted bytes', async () => {
    const f = await fixture();
    const bytes = Buffer.from('exact deferred content 世界');
    const input = {
      ...f.owner,
      observation: model(),
      bodies: [{ id: 'semantic', bytes, mediaType: 'text/plain', boundary: 'test-semantic-v1' }],
    };
    await appendWorkObservation(f.db, { ...input, deferBodyPublication: true });
    const [expected] = readWorkObservations(f.db, f.owner);
    expect(expected?.payload.bodies).toEqual([
      expect.objectContaining({ bytes: bytes.byteLength, state: 'expected' }),
    ]);
    expect(f.db.sqlite.prepare('SELECT COUNT(*) AS count FROM evidence_bundles').get()).toEqual({
      count: 0,
    });
    const beforeConflict = observationAuthority(f).read();
    await expectNativeObservationRefusal(
      appendWorkObservation(f.db, {
        ...input,
        bodies: [{ ...input.bodies[0]!, bytes: Buffer.from('changed') }],
      })
    );
    expect(observationAuthority(f).read()).toBe(beforeConflict);
    await appendWorkObservation(f.db, input);
    const rows = readWorkObservations(f.db, f.owner);
    expect(rows).toHaveLength(2);
    expect((await appendWorkObservation(f.db, { ...input, bodies: [] })).disposition).toBe(
      'duplicate'
    );
    expect(readWorkObservations(f.db, f.owner)).toEqual(rows);
  });

  it('keeps the expected fact when body metadata commit fails and completes an exact retry', async () => {
    const f = await fixture();
    f.db.sqlite.exec(
      "CREATE TRIGGER fail_body BEFORE INSERT ON evidence_bundles BEGIN SELECT RAISE(ABORT, 'injected body commit failure'); END"
    );
    const input = {
      ...f.owner,
      observation: model(),
      bodies: [
        {
          id: 'semantic',
          bytes: Buffer.from('complete body'),
          mediaType: 'text/plain',
          boundary: 'test-semantic-v1',
        },
      ],
    };
    const refused = appendWorkObservation(f.db, input);
    await expect(refused).rejects.toBeInstanceOf(ControlStoreWorkerError);
    await expect(refused).rejects.toMatchObject({ code: 'constraint', commit: 'not-committed' });
    expect(readWorkObservations(f.db, f.owner)).toHaveLength(1);
    expect(readWorkObservations(f.db, f.owner)[0]?.refs).toBeUndefined();
    await shutdownControlStoreWorkerClient();
    f.db.sqlite.exec('DROP TRIGGER fail_body');
    await appendWorkObservation(f.db, input);
    expect(readWorkObservations(f.db, f.owner)).toHaveLength(2);
  });

  it('discards uncommitted native rows and rejects corrupt committed interior records', async () => {
    const f = await fixture();
    await appendWorkObservation(f.db, { ...f.owner, observation: model(), bodies: [] });
    await shutdownControlStoreWorkerClient();
    const path = observationAuthority(f);
    const original = path.read();
    const row = readWorkObservations(f.db, f.owner)[0]!;
    f.db.sqlite.exec('BEGIN IMMEDIATE');
    f.db.sqlite
      .prepare(
        'INSERT INTO control_work_observations (turn_id,sequence,id,schema_version,record_json) VALUES (?,?,?,1,?)'
      )
      .run(f.owner.turnId, 2, 'lost-tail', JSON.stringify({ ...row, id: 'lost-tail', seq: 2 }));
    f.db.sqlite.close();
    f.db = openWorkspaceDb(f.dataRoot, f.db.workspaceId);
    databases.push(f.db);
    expect(path.read()).toBe(original);
    expect(readWorkObservations(f.db, f.owner)).toHaveLength(1);
    await appendWorkObservation(f.db, { ...f.owner, observation: model('next'), bodies: [] });
    expect(readWorkObservations(f.db, f.owner).map((entry) => entry.id)).toEqual([
      'observation-one',
      'next',
    ]);
    await shutdownControlStoreWorkerClient();
    const corrupt = f.db.sqlite.prepare(
      'UPDATE control_work_observations SET record_json=? WHERE turn_id=? AND sequence=1'
    );
    expect(() => corrupt.run('{bad}', f.owner.turnId)).toThrow();
    corrupt.run(JSON.stringify({ bad: true }), f.owner.turnId);
    expect(() => readWorkObservations(f.db, f.owner)).toThrow();
    expect(
      readThreadRuntimeActivity(f.db, {
        threadId: f.owner.threadId,
        turnIds: [f.owner.turnId],
      })
    ).toEqual([
      {
        turnId: f.owner.turnId,
        contentCapture: 'on',
        coverage: 'unavailable',
        entries: [],
        omittedEntryCount: 0,
      },
    ]);
  });

  it('rejects body capture when off or missing while retaining metadata under off', async () => {
    const f = await fixture('off');
    const metadata = { ...model(), payload: { ...model().payload, content: { state: 'off' } } };
    await appendWorkObservation(f.db, { ...f.owner, observation: metadata, bodies: [] });
    const beforeRefusal = observationAuthority(f).read();
    await expectNativeObservationRefusal(
      appendWorkObservation(f.db, {
        ...f.owner,
        observation: model('with-body'),
        bodies: [
          {
            id: 'body',
            bytes: Buffer.from('never retained'),
            mediaType: 'text/plain',
            boundary: 'test',
          },
        ],
      })
    );
    expect(f.db.sqlite.prepare('SELECT COUNT(*) AS count FROM evidence_bundles').get()).toEqual({
      count: 0,
    });
    expect(observationAuthority(f).read()).toBe(beforeRefusal);
    expect(
      (await appendWorkObservation(f.db, { ...f.owner, observation: metadata, bodies: [] }))
        .disposition
    ).toBe('duplicate');
    const turnPath = turnAuthority(f);
    await shutdownControlStoreWorkerClient();
    const originalTurn = turnPath.read();
    const raw = JSON.parse(originalTurn);
    delete raw.captureCoverage;
    const missingCoverage = JSON.stringify(raw);
    turnPath.write(missingCoverage);
    await expectNativeObservationRefusal(
      appendWorkObservation(f.db, { ...f.owner, observation: model('missing'), bodies: [] })
    );
    expect(
      readThreadRuntimeActivity(f.db, {
        threadId: f.owner.threadId,
        turnIds: [f.owner.turnId],
      })[0]?.contentCapture
    ).toBe('unknown');
    expect(turnPath.read()).toBe(missingCoverage);
    expect(observationAuthority(f).read()).toBe(beforeRefusal);
    await shutdownControlStoreWorkerClient();
    turnPath.write(originalTurn);
    expect(
      (await appendWorkObservation(f.db, { ...f.owner, observation: metadata, bodies: [] }))
        .disposition
    ).toBe('duplicate');
    expect(observationAuthority(f).read()).toBe(beforeRefusal);
  });

  it.each(['missing', 'stale'] as const)(
    'uses committed native coverage with a %s disposable Turn projection',
    async (projection) => {
      const f = await fixture();
      const turnPath = join(f.turnRoot, 'turn.json');
      if (projection === 'stale') {
        mkdirSync(f.turnRoot, { recursive: true });
        writeFileSync(
          turnPath,
          JSON.stringify({ captureCoverage: { scope: 'server', value: 'off' } })
        );
      }
      const bytes = Buffer.from('Native coverage remains authoritative.');
      await appendWorkObservation(f.db, {
        ...f.owner,
        observation: model(),
        bodies: [{ id: 'body', bytes, mediaType: 'text/plain', boundary: 'test' }],
      });
      await shutdownControlStoreWorkerClient();
      f.db.sqlite.close();
      f.db = openWorkspaceDb(f.dataRoot, f.db.workspaceId);
      databases.push(f.db);
      const rows = readWorkObservations(f.db, f.owner);
      expect(rows.map((row) => row.type)).toEqual(['model.observed', 'content.published']);
      const ref = rows[1]!.refs![0]!;
      expect(
        readWorkObservationBody(f.db, {
          ...f.owner,
          bundleId: ref.locator,
          sha256: ref.digest!,
          createdAt: rows[0]!.ts,
        })
      ).toEqual(bytes);
      expect(
        readThreadRuntimeActivity(f.db, {
          threadId: f.owner.threadId,
          turnIds: [f.owner.turnId],
        })[0]?.contentCapture
      ).toBe('on');
      if (projection === 'missing') expect(existsSync(turnPath)).toBe(false);
      else expect(JSON.parse(readFileSync(turnPath, 'utf8')).captureCoverage.value).toBe('off');
    }
  );

  it('refuses missing native owner authority without rebuilding it from readable projections', async () => {
    const f = await fixture();
    const input = { ...f.owner, observation: model(), bodies: [] };
    await appendWorkObservation(f.db, input);
    await shutdownControlStoreWorkerClient();
    const turn = turnAuthority(f).read();
    const originalTurnRow = f.db.sqlite
      .prepare('SELECT * FROM control_turns WHERE id=?')
      .get(f.owner.turnId) as {
      id: string;
      thread_id: string;
      agent_session_id: string | null;
      status: string;
      schema_version: number;
      revision: number;
      record_json: string;
    };
    const records = observationAuthority(f).read();
    mkdirSync(f.turnRoot, { recursive: true });
    writeFileSync(join(f.turnRoot, 'turn.json'), turn);
    writeFileSync(join(f.turnRoot, 'observations.jsonl'), records);
    // Disable referential enforcement only for this deliberate missing-authority fault.
    f.db.sqlite.pragma('foreign_keys = OFF');
    f.db.sqlite.prepare('DELETE FROM control_turns WHERE id=?').run(f.owner.turnId);
    f.db.sqlite.pragma('foreign_keys = ON');
    expect(() => readWorkObservations(f.db, f.owner)).toThrow(
      /missing or invalid native observation owner/
    );
    await expectNativeObservationRefusal(appendWorkObservation(f.db, input));
    expect(
      f.db.sqlite.prepare('SELECT id FROM control_turns WHERE id=?').get(f.owner.turnId)
    ).toBeUndefined();
    expect(readFileSync(join(f.turnRoot, 'turn.json'), 'utf8')).toBe(turn);
    expect(readFileSync(join(f.turnRoot, 'observations.jsonl'), 'utf8')).toBe(records);
    expect(observationAuthority(f).read()).toBe(records);
    await shutdownControlStoreWorkerClient();
    f.db.sqlite
      .prepare(
        'INSERT INTO control_turns (id,thread_id,agent_session_id,status,schema_version,revision,record_json) VALUES (@id,@thread_id,@agent_session_id,@status,@schema_version,@revision,@record_json)'
      )
      .run(originalTurnRow);
    expect((await appendWorkObservation(f.db, input)).disposition).toBe('duplicate');
    expect(observationAuthority(f).read()).toBe(records);
    expect(turnAuthority(f).read()).toBe(turn);
  });

  it('does not resurrect lawfully expired bodies on exact replay', async () => {
    const f = await fixture();
    const input = {
      ...f.owner,
      observation: model(),
      bodies: [
        { id: 'body', bytes: Buffer.from('expires'), mediaType: 'text/plain', boundary: 'test' },
      ],
    };
    await appendWorkObservation(f.db, input);
    const ref = readWorkObservations(f.db, f.owner)[1]!.refs![0]!;
    const root = join(
      f.dataRoot,
      'workspaces',
      f.db.workspaceId,
      'evidence',
      'backend',
      ref.locator
    );
    compactWorkspaceEvidenceBundles({
      workspaceDb: f.db,
      workspaceId: f.db.workspaceId,
      olderThan: '2026-09-23T00:00:00.000Z',
    });
    expect(existsSync(root)).toBe(false);
    expect((await appendWorkObservation(f.db, input)).disposition).toBe('duplicate');
    expect(existsSync(root)).toBe(false);
  });

  it('rejects unknown semantics and forged publication edges while omitting unowned metadata', () => {
    const row = { ...model(), turnId: testEntityId('tu', 'turn'), v: 1, seq: 1 };
    expect(() => parseWorkObservationRecord({ ...row, type: 'unowned.fact' })).toThrow(
      /Unsupported/
    );
    expect(
      parseWorkObservationRecord({ ...row, payload: { ...row.payload, secretBody: 'forbidden' } })
    ).not.toHaveProperty('payload.secretBody');
    expect(() =>
      parseWorkObservationRecord({
        ...row,
        refs: [{ kind: 'evidence-bundle', scope: {}, locator: 'forged', edge: 'publication' }],
      })
    ).toThrow();
  });

  it('projects child phases separately from bounded ordinary Item text, independent of raw expiry', async () => {
    const f = await fixture();
    const origin = {
      ...assistant(Buffer.from('x')),
      id: 'origin',
      payload: {
        observationId: 'origin',
        sourceRef: 'source-one',
        sourceSequence: 0,
        observedAt: '2026-09-22T00:00:00.000Z',
        fact: {
          kind: 'origin',
          runtimeOriginRef: 'origin-child',
          parentRuntimeOriginRef: 'origin-parent',
          phase: 'started',
        },
        content: { state: 'not-applicable' },
      },
    };
    await appendWorkObservation(f.db, { ...f.owner, observation: origin, bodies: [] });
    // F1 oracle alignment keeps the bounds, native-ref exclusion and coverage controls on the ordinary source.
    const reply = await admitReply(f, 'Useful result '.repeat(100));
    const bytes = Buffer.from('Raw capture canary is not the ordinary reply.');
    await appendWorkObservation(f.db, {
      ...f.owner,
      observation: assistant(bytes),
      bodies: [{ id: 'content', bytes, mediaType: 'text/plain', boundary: 'outward-assistant-v1' }],
    });
    const activity = readThreadRuntimeActivity(f.db, {
      threadId: f.owner.threadId,
      turnIds: [f.owner.turnId],
    })[0]!;
    expect(activity).toMatchObject({
      coverage: 'collecting',
      contentCapture: 'on',
      entries: [
        { kind: 'child-started', label: 'Child 1 started' },
        { kind: 'result', label: 'Child 1: response completed', textTruncated: false },
        {
          label: expect.stringMatching(/turn reply/i),
          observedAt: reply.createdAt,
          textTruncated: true,
        },
      ],
    });
    expect(activity.entries.slice(0, 2).every((entry) => entry.text === undefined)).toBe(true);
    expect(activity.entries[2]?.text).toBe(reply.text.slice(0, 1000));
    expect(activity.entries[2]?.text).toHaveLength(1000);
    expect(JSON.stringify(activity)).not.toContain('origin-child');
    expect(JSON.stringify(activity)).not.toContain(bytes.toString());
    compactWorkspaceEvidenceBundles({
      workspaceDb: f.db,
      workspaceId: f.db.workspaceId,
      olderThan: '2026-09-23T00:00:00.000Z',
    });
    expect(
      readThreadRuntimeActivity(f.db, {
        threadId: f.owner.threadId,
        turnIds: [f.owner.turnId],
      })[0]
    ).toEqual(activity);
  });

  it.each(['intact', 'denied', 'missing', 'corrupt'] as const)(
    'does not read %s restricted bodies when projecting admitted ordinary Items',
    async (state) => {
      const f = await fixture();
      const reply = await admitReply(f, 'Ordinary source canary.');
      const bytes = Buffer.from('Different restricted capture canary.');
      const observation = assistant(bytes);
      await appendWorkObservation(f.db, {
        ...f.owner,
        observation,
        bodies: [
          { id: 'content', bytes, mediaType: 'text/plain', boundary: 'outward-assistant-v1' },
        ],
      });
      const publication = readWorkObservations(f.db, f.owner)[1]!;
      const ref = publication.refs![0]!;
      const rawInput = {
        ...f.owner,
        bundleId: ref.locator,
        createdAt: observation.ts,
        sha256: ref.digest!,
      };
      const rawPath = join(
        f.dataRoot,
        'workspaces',
        f.db.workspaceId,
        'evidence',
        'backend',
        ref.locator,
        'raw',
        'content'
      );
      expect(readWorkObservationBody(f.db, rawInput)).toEqual(bytes);
      expect(listWorkspaceEvidenceBundles(f.db, f.db.workspaceId)).toEqual([]);
      expect(
        f.db.sqlite
          .prepare('SELECT retention_class FROM evidence_bundles WHERE evidence_bundle_id = ?')
          .get(ref.locator)
      ).toEqual({ retention_class: 'restricted-raw' });
      if (state === 'missing') rmSync(rawPath);
      if (state === 'corrupt') writeFileSync(rawPath, 'corrupt fixture bytes');
      const openSync = fs.openSync;
      const opened = vi.spyOn(fs, 'openSync').mockImplementation((path, flags, mode) => {
        if (state === 'denied' && String(path) === rawPath) {
          throw Object.assign(new Error('F1 injected raw-file denial'), { code: 'EACCES' });
        }
        return openSync(path, flags, mode);
      });
      syncBuiltinESMExports();
      const rawRead = vi.spyOn(evidenceBundles, 'readWorkObservationBody');
      try {
        // Prove each fault reaches the real retained-body reader before testing that ordinary reads never enter it.
        if (state === 'denied')
          expect(() => readWorkObservationBody(f.db, rawInput)).toThrow(
            'F1 injected raw-file denial'
          );
        if (state === 'corrupt')
          expect(() => readWorkObservationBody(f.db, rawInput)).toThrow(
            'retained observation body mismatch'
          );
        if (state === 'missing') expect(readWorkObservationBody(f.db, rawInput)).toBeNull();
        opened.mockClear();
        rawRead.mockClear();
        const activity = readThreadRuntimeActivity(f.db, {
          threadId: f.owner.threadId,
          turnIds: [f.owner.turnId],
        })[0]!;
        expect.soft(rawRead).not.toHaveBeenCalled();
        expect.soft(opened.mock.calls.filter(([path]) => String(path) === rawPath)).toEqual([]);
        expect
          .soft(activity)
          .toMatchObject({ coverage: 'collecting', contentCapture: 'on', omittedEntryCount: 0 });
        expect.soft(activity.entries).toEqual([
          {
            sequence: 1,
            observedAt: observation.ts,
            kind: 'result',
            label: 'Worker: response completed',
            textTruncated: false,
          },
          expect.objectContaining({
            label: expect.stringMatching(/turn reply/i),
            observedAt: reply.createdAt,
            text: reply.text,
            textTruncated: false,
          }),
        ]);
        expect.soft(JSON.stringify(activity)).not.toContain(bytes.toString());
        expect.soft(JSON.stringify(activity)).not.toMatch(/message-one|origin-child|source-one/);
        expect.soft(f.store.getTurnById(f.owner.turnId)?.status).toBe('running');
      } finally {
        rawRead.mockRestore();
        opened.mockRestore();
        syncBuiltinESMExports();
      }
    }
  );

  it.each(['absent', 'user-message', 'reasoning', 'empty-reply'] as const)(
    'does not fall back to a published raw body when the ordinary Item is %s',
    async (source) => {
      const f = await fixture();
      const bytes = Buffer.from('Safe-looking raw text must stay restricted.');
      await appendWorkObservation(f.db, {
        ...f.owner,
        observation: assistant(bytes),
        bodies: [
          { id: 'content', bytes, mediaType: 'text/plain', boundary: 'outward-assistant-v1' },
        ],
      });
      if (source === 'empty-reply') await admitReply(f, '');
      if (source === 'user-message' || source === 'reasoning') {
        await f.store.createItem({
          id: testEntityId('it', `not-a-reply-${source}`),
          owner: { kind: 'workspace', workspaceId: f.db.workspaceId },
          ...f.owner,
          ...(source === 'reasoning'
            ? {
                type: 'reasoning',
                summary: ['Private reasoning canary.'],
                content: ['Private reasoning body.'],
              }
            : {
                type: 'user-message',
                actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
                text: 'Non-reply Item canary.',
              }),
          status: 'completed',
          createdAt: '2026-09-22T00:00:10.000Z',
          completedAt: '2026-09-22T00:00:10.000Z',
        });
      }
      const activity = readThreadRuntimeActivity(f.db, {
        threadId: f.owner.threadId,
        turnIds: [f.owner.turnId],
      })[0]!;
      expect(activity).toMatchObject({
        coverage: 'collecting',
        entries: [{ label: 'Worker: response completed' }],
      });
      expect(activity.entries).toHaveLength(1);
      expect(activity.entries[0]).not.toHaveProperty('text');
      expect(activity.entries[0]?.textTruncated).toBe(false);
    }
  );

  it.each(['absent', 'unsupported', 'unavailable'] as const)(
    'keeps ordinary Items with capture off and %s collection without claiming completion',
    async (collector) => {
      const f = await fixture('off');
      const reply = await admitReply(f, 'Admitted reply with full capture off.');
      if (collector !== 'absent') {
        await appendWorkObservation(f.db, {
          ...f.owner,
          observation: {
            id: 'collector-state',
            type: 'runtime.observed',
            ts: '2026-09-22T00:00:00.000Z',
            obs: 'worker-shim',
            payload: {
              observationId: 'collector-state',
              sourceRef: 'source-one',
              sourceSequence: 1,
              observedAt: '2026-09-22T00:00:00.000Z',
              fact: {
                kind: 'coverage',
                runtimeOriginRef: null,
                family: 'child-content',
                coverage: collector,
                ...(collector === 'unavailable' ? { reason: 'collector-failed' } : {}),
              },
              content: { state: 'not-applicable' },
            },
          },
          bodies: [],
        });
      }
      const activity = readThreadRuntimeActivity(f.db, {
        threadId: f.owner.threadId,
        turnIds: [f.owner.turnId],
      })[0]!;
      expect.soft(activity.coverage).toBe('unavailable');
      expect.soft(activity.contentCapture).toBe('off');
      expect.soft(activity.entries).toEqual([
        expect.objectContaining({
          label: expect.stringMatching(/turn reply/i),
          text: reply.text,
          observedAt: reply.createdAt,
        }),
      ]);
      expect(f.store.getTurnById(f.owner.turnId)?.status).toBe('running');
      expect(f.db.sqlite.prepare('SELECT COUNT(*) AS count FROM evidence_bundles').get()).toEqual({
        count: 0,
      });
    }
  );

  it('screens the entire ordinary source before truncation without exposing reasoning or native identities', async () => {
    const f = await fixture('off');
    const reply = await admitReply(f, 'Safe ordinary text 世界\nSecond line.');
    const read = () =>
      readThreadRuntimeActivity(f.db, {
        threadId: f.owner.threadId,
        turnIds: [f.owner.turnId],
      })[0]!;
    expect.soft(read().entries.map((entry) => entry.text)).toEqual([reply.text]);
    for (const text of [
      'Authorization: Bearer f1-test-value',
      'token=f1-test-value',
      'Path /private/f1-canary',
      'native_session_id=f1-canary',
      '00000000-0000-7000-8000-000000000001',
      'Control\u0000character',
      `${'Safe prefix '.repeat(100)} api_key=f1-test-value`,
    ]) {
      await f.store.updateItem(reply.id, { text });
      expect.soft(read().entries, text).toEqual([]);
    }
    expect(f.store.getTurnById(f.owner.turnId)?.status).toBe('running');
  });

  it('counts the ordinary reply within the 50-entry bound and keeps fixed structural tool labels', async () => {
    const f = await fixture('off');
    const reply = await admitReply(f, 'Bounded ordinary text '.repeat(100));
    for (let index = 0; index < 52; index++) {
      await appendWorkObservation(f.db, {
        ...f.owner,
        observation: {
          id: `tool-${index}`,
          type: 'runtime.observed',
          ts: '2026-09-22T00:00:00.000Z',
          obs: 'worker-shim',
          payload: {
            observationId: `tool-${index}`,
            sourceRef: 'source-one',
            sourceSequence: index,
            observedAt: '2026-09-22T00:00:00.000Z',
            fact: {
              kind: 'tool',
              runtimeOriginRef: null,
              phase: 'completed',
              toolName: index === 51 ? 'private-native-tool-name' : 'bash',
              callRef: `native-call-${index}`,
              exitCode: 0,
            },
            content: { state: 'off' },
          },
        },
        bodies: [],
      });
    }
    const activity = readThreadRuntimeActivity(f.db, {
      threadId: f.owner.threadId,
      turnIds: [f.owner.turnId],
    })[0]!;
    expect.soft(activity.entries).toHaveLength(50);
    expect.soft(activity.omittedEntryCount).toBe(3);
    expect.soft(activity.coverage).toBe('collecting');
    const ordinary = activity.entries.filter((entry) => entry.text !== undefined);
    expect.soft(ordinary).toEqual([
      expect.objectContaining({
        text: reply.text.slice(0, 1000),
        textTruncated: true,
        label: expect.stringMatching(/turn reply/i),
      }),
    ]);
    const structural = activity.entries.filter((entry) => entry.text === undefined);
    expect.soft(structural).toHaveLength(49);
    expect.soft(structural.at(-1)).toMatchObject({
      kind: 'result',
      label: 'Worker: tool completed (exit 0)',
      textTruncated: false,
    });
    expect
      .soft(
        structural.slice(0, -1).every((entry) => entry.label === 'Worker: bash completed (exit 0)')
      )
      .toBe(true);
    expect
      .soft(JSON.stringify(activity))
      .not.toMatch(/private-native-tool-name|native-call|source-one/);
    expect(f.store.listThreadItems(f.db.workspaceId, f.owner.threadId)).toContainEqual(
      expect.objectContaining({ id: reply.id, text: reply.text })
    );
  });

  it.each(['malformed-frame', 'partial-frame'] as const)(
    'keeps observed child activity partial after a %s collection gap',
    async (reason) => {
      const f = await fixture();
      await appendWorkObservation(f.db, {
        ...f.owner,
        observation: {
          id: 'observed-child',
          type: 'runtime.observed',
          ts: '2026-09-22T00:00:00.000Z',
          obs: 'worker-shim',
          payload: {
            observationId: 'observed-child',
            sourceRef: 'source-one',
            sourceSequence: 0,
            observedAt: '2026-09-22T00:00:00.000Z',
            fact: {
              kind: 'origin',
              runtimeOriginRef: 'origin-child',
              parentRuntimeOriginRef: 'origin-parent',
              phase: 'started',
            },
            content: { state: 'not-applicable' },
          },
        },
        bodies: [],
      });
      await appendWorkObservation(f.db, {
        ...f.owner,
        observation: {
          id: `gap-${reason}`,
          type: 'runtime.observed',
          ts: '2026-09-22T00:00:01.000Z',
          obs: 'worker-shim',
          payload: {
            observationId: `gap-${reason}`,
            sourceRef: 'source-one',
            sourceSequence: 1,
            observedAt: '2026-09-22T00:00:01.000Z',
            fact: {
              kind: 'coverage',
              runtimeOriginRef: null,
              family: 'child-content',
              coverage: 'unavailable',
              reason,
            },
            content: { state: 'not-applicable' },
          },
        },
        bodies: [],
      });

      expect(
        readThreadRuntimeActivity(f.db, {
          threadId: f.owner.threadId,
          turnIds: [f.owner.turnId],
        })[0]
      ).toMatchObject({
        coverage: 'partial',
        contentCapture: 'on',
        entries: [{ kind: 'child-started', label: 'Child 1 started' }],
      });
    }
  );

  it('S4P W4 — interleaves private observation append and terminal publication across two Threads and preserves required features, cutoff, revisions, event count and unaffected sibling across reopen', async () => {
    const f = await fixture('on');
    const siblingThread = await f.store.createThread(f.db.workspaceId, 'Unaffected sibling Thread');
    const siblingTurn = await f.store.createTurn(
      f.db.workspaceId,
      siblingThread.id,
      'Sibling request',
      { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      null,
      { captureCoverage: { scope: 'server', value: 'on' } }
    );
    const readTurnRow = (turnId: string) =>
      f.db.sqlite
        .prepare('SELECT revision, status, record_json FROM control_turns WHERE id = ?')
        .get(turnId) as { revision: number; status: string; record_json: string };
    const siblingBefore = readTurnRow(siblingTurn.id);
    const siblingEventsBefore = f.store.getTurnEvents(siblingTurn.id);

    // Seed initial observation so turnA acquires openkit.work-observations.v1 and private observation fields.
    await appendWorkObservation(f.db, {
      ...f.owner,
      observation: environment(f.db.workspaceId),
      bodies: [],
    });
    const afterFirstObs = readTurnRow(f.owner.turnId);
    const parsedAfterObs = JSON.parse(afterFirstObs.record_json) as {
      requiredFeatures?: string[];
      observationCounter?: Record<string, unknown>;
    };
    expect(parsedAfterObs.requiredFeatures).toContain('openkit.work-observations.v1');

    // Interleave a private observation append (triggering cutoff or second observation) and terminal publication.
    const completedAt = '2026-09-22T00:01:00.000Z';
    const [obsResult, terminalResult] = await Promise.allSettled([
      appendWorkObservation(f.db, {
        ...f.owner,
        observation: model('interleaved-obs'),
        bodies: [],
      }),
      f.store.completeTurn(f.owner.turnId, {
        status: 'completed',
        completedAt,
      }),
    ]);

    // Terminal publication must succeed (or if it lost a revision race, retrying on current head must succeed).
    if (terminalResult.status === 'rejected') {
      await f.store.completeTurn(f.owner.turnId, { status: 'completed', completedAt });
    }
    expect(['fulfilled', 'rejected']).toContain(obsResult.status);

    // Competing terminal producer on the now-sealed Turn must receive a refusal without adding another turn.completed event.
    await expect(
      f.store.completeTurn(f.owner.turnId, {
        status: 'failed',
        completedAt: '2026-09-22T00:02:00.000Z',
        error: { code: 'competing_producer', message: 'Must not overwrite sealed Turn.' },
      })
    ).rejects.toThrow();

    const finalRow = readTurnRow(f.owner.turnId);
    const finalParsed = JSON.parse(finalRow.record_json) as {
      status: string;
      requiredFeatures?: string[];
      observationCounter?: Record<string, unknown>;
    };
    expect(finalRow.status).toBe('completed');
    expect(finalParsed.status).toBe('completed');
    expect(finalParsed.requiredFeatures).toContain('openkit.work-observations.v1');
    expect(finalRow.revision).toBeGreaterThan(afterFirstObs.revision);
    expect(
      f.store.getTurnEvents(f.owner.turnId).filter((event) => event.event === 'turn.completed')
    ).toHaveLength(1);
    expect(readTurnRow(siblingTurn.id)).toEqual(siblingBefore);
    expect(f.store.getTurnEvents(siblingTurn.id)).toEqual(siblingEventsBefore);

    // Repeat across commit-before-ACK / cold reopen: retained SQLite tuple, features, revisions, event count and sibling stay exact.
    await shutdownControlStoreWorkerClient();
    const reopenedStore = new FsStore({ dataRoot: f.dataRoot });
    const reopenedRow = readTurnRow(f.owner.turnId);
    expect(reopenedRow).toEqual(finalRow);
    expect(
      reopenedStore
        .getTurnEvents(f.owner.turnId)
        .filter((event) => event.event === 'turn.completed')
    ).toHaveLength(1);
    expect(readTurnRow(siblingTurn.id)).toEqual(siblingBefore);
    expect(reopenedStore.getTurnById(siblingTurn.id).status).toBe('running');
  });
});
