import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createArtifactReview } from './artifact-reviews.js';
import {
  createCandidateSet,
  listCandidateSets,
  readCandidateSet,
  selectCandidateSet,
} from './evaluation-candidates.js';
import { createEvaluationJudgementOperationImplementations } from './evaluation-judgement-operations.js';
import { createEvaluationOperationImplementations } from './evaluation-operations.js';
import { FsStore } from './lib/store.js';
import type { InflightIdempotentCommand } from './runtime/idempotent-command.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './storage/control-store-worker-client.js';
import { type CoreDb, openCoreDb, openWorkspaceDb, type WorkspaceDb } from './storage/db.js';
import { applyMigrations, applyScopedMigrations } from './storage/migrate.js';
import { ensureLocalUser } from './test-support/local-user.js';
import { workspaceMembershipDecisionFixture } from './test-support/resource-policy.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';
import { removeWorkspaceMember } from './workspace-sharing.js';

const roots: string[] = [];
const databases: Array<CoreDb | WorkspaceDb> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const db of databases.splice(0).reverse()) if (db.sqlite.open) db.sqlite.close();
  await shutdownControlStoreWorkerClient();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Real Workspace, exact original Artifacts and current Core membership authority. */
async function fixture(privateSecond = false) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'evaluation-candidates-'));
  roots.push(dataRoot);
  const coreDb = openCoreDb(dataRoot);
  databases.push(coreDb);
  applyMigrations(coreDb);
  const userId = ensureLocalUser(coreDb);
  const store = new FsStore({ dataRoot });
  const workspace = await store.createWorkspace('Candidate comparison');
  recordWorkspaceOwnerMembership({ coreDb, workspaceId: workspace.id, ownerUserId: userId });
  const bob = allocateEntityId('usr');
  coreDb.sqlite
    .prepare(`INSERT INTO users (id, kind, display_name, email, email_verified, created_at, updated_at, last_seen_at)
    SELECT ?, 'human', display_name, ?, email_verified, created_at, updated_at, last_seen_at FROM users WHERE id = ?`)
    .run(bob, `${bob}@fixture.invalid`, userId);
  const now = new Date().toISOString();
  coreDb.sqlite
    .prepare(`INSERT INTO workspace_members (workspace_id,user_id,status,joined_at,revision,created_at,updated_at)
    VALUES (?,?,'active',?,1,?,?)`)
    .run(workspace.id, bob, now, now, now);
  const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
  databases.push(workspaceDb);
  applyScopedMigrations(workspaceDb);
  const candidates = await Promise.all(
    ['First exact output\r\n', 'Second exact output\n'].map(async (body, index) => {
      const requestId = `import-candidate-${index}`;
      const contentDigest = `sha256:${createHash('sha256').update(body).digest('hex')}`;
      const timestamp = new Date().toISOString();
      const privateThread =
        privateSecond && index === 1
          ? await store.createThread(workspace.id, 'Private source', undefined, 'conversation', {
              visibility: 'private',
              privateOwnerUserId: userId,
            })
          : null;
      const sourceTurn = privateThread
        ? await store.createTurn(workspace.id, privateThread.id, 'Produce private candidate', {
            kind: 'user',
            id: userId,
          })
        : null;
      const artifact = await store.createArtifact({
        id: allocateEntityId('ar'),
        workspaceId: workspace.id,
        threadId: privateThread?.id ?? null,
        turnId: sourceTurn?.id ?? null,
        kind: 'file',
        title: `Candidate ${index + 1}`,
        status: 'ready',
        summary: null,
        version: 1,
        content: { format: 'text', body },
        contentDigest,
        lastMutationRequestId: requestId,
        origin:
          privateThread && sourceTurn
            ? { kind: 'turn-output', threadId: privateThread.id, turnId: sourceTurn.id, requestId }
            : {
                kind: 'imported',
                sourceKind: 'direct-import',
                sourceId: requestId,
                sourceDigest: contentDigest,
                actor: { kind: 'user', id: userId },
                requestId,
                recordedAt: timestamp,
              },
        createdAt: timestamp,
        updatedAt: timestamp,
      });
      if (sourceTurn)
        await store.updateTurn(sourceTurn.id, {
          status: 'completed',
          completedAt: new Date().toISOString(),
        });
      return { artifactId: artifact.id, artifactVersion: artifact.version, contentDigest };
    })
  );
  const inflightCommands = new WeakMap<FsStore, Map<string, InflightIdempotentCommand>>();
  const access = {
    coreDb,
    workspaceDb,
    store,
    actor: { kind: 'session' as const, userId },
    inflightCommands,
  };
  return { coreDb, workspaceDb, store, workspace, userId, candidates, dataRoot, bob, access };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** Public operation dependencies with an optional connection-local Main write refusal. */
function dependencies(state: Fixture, readOnly = false) {
  return {
    coreDb: state.coreDb,
    store: state.store,
    inflightCommands: state.access.inflightCommands,
    repositoryWorkspaceDb: (workspaceId: string) => {
      const handle = openWorkspaceDb(state.dataRoot, workspaceId);
      databases.push(handle);
      if (readOnly) {
        handle.sqlite.pragma('query_only = ON');
        expect(handle.sqlite.pragma('query_only', { simple: true })).toBe(1);
      }
      return handle;
    },
  };
}

/** Exact authenticated public actor and Workspace selected by the fixture. */
function publicContext(
  state: Fixture,
  recheckAdmission?: () => Promise<void>,
  userId = state.userId
) {
  return {
    kind: 'public' as const,
    actor: { kind: 'session' as const, userId },
    actorRef: { kind: 'user' as const, id: userId },
    scope: { kind: 'workspace' as const, workspaceId: state.workspace.id },
    ...(recheckAdmission ? { recheckAdmission } : {}),
  };
}

describe('Workspace candidate set authority', () => {
  it('has one Workspace SQLite family for immutable membership and ordered human selections', async () => {
    const state = await fixture();
    expect(
      state.workspaceDb.sqlite.prepare('SELECT payload_json FROM evaluation_candidate_sets').all()
    ).toEqual([]);
  });

  it('writes and reads the shared retained v1 marker for membership and selection history', async () => {
    const state = await fixture();
    const created = await createCandidateSet(state.access, {
      workspaceId: state.workspace.id,
      requestId: 'shared-retained-marker',
      candidates: state.candidates,
    });
    const selected = await selectCandidateSet(state.access, {
      workspaceId: state.workspace.id,
      candidateSetId: created.candidateSetId,
      requestId: 'shared-retained-choice',
      choice: state.candidates[1]!,
    });
    const raw = JSON.parse(
      (
        state.workspaceDb.sqlite
          .prepare(
            'SELECT payload_json AS payloadJson FROM evaluation_candidate_sets WHERE candidate_set_id = ?'
          )
          .get(created.candidateSetId) as { payloadJson: string }
      ).payloadJson
    );
    for (const record of [raw, raw.judgements[0]]) {
      expect.soft(record.schemaVersion).toBe(1);
      expect.soft(record).not.toHaveProperty('formatVersion');
    }
    expect(readCandidateSet(state.access, created.candidateSetId)).toEqual(selected);
    const update = state.workspaceDb.sqlite.prepare(
      'UPDATE evaluation_candidate_sets SET payload_json = ? WHERE candidate_set_id = ?'
    );
    const legacy = { ...raw, formatVersion: 1 };
    delete legacy.schemaVersion;
    update.run(JSON.stringify(legacy), created.candidateSetId);
    expect
      .soft(() => readCandidateSet(state.access, created.candidateSetId))
      .toThrow(expect.objectContaining({ code: 'recovery_required' }));
    update.run(JSON.stringify({ ...raw, schemaVersion: 2 }), created.candidateSetId);
    expect
      .soft(() => readCandidateSet(state.access, created.candidateSetId))
      .toThrow(expect.objectContaining({ code: 'recovery_required' }));
    const legacyJudgement = { ...raw.judgements[0], formatVersion: 1 };
    delete legacyJudgement.schemaVersion;
    update.run(JSON.stringify({ ...raw, judgements: [legacyJudgement] }), created.candidateSetId);
    expect
      .soft(() => readCandidateSet(state.access, created.candidateSetId))
      .toThrow(expect.objectContaining({ code: 'recovery_required' }));
    update.run(JSON.stringify(raw), created.candidateSetId);
    state.workspaceDb.sqlite.close();
    const reopenedDb = openWorkspaceDb(state.dataRoot, state.workspace.id);
    databases.push(reopenedDb);
    expect(
      readCandidateSet(
        {
          ...state.access,
          workspaceDb: reopenedDb,
          store: new FsStore({ dataRoot: state.dataRoot }),
        },
        created.candidateSetId
      )
    ).toEqual(selected);
  });

  it('retains two exact members, attributable choices, replay prefixes and restart history without changing pinned versions', async () => {
    const state = await fixture();
    const create = {
      workspaceId: state.workspace.id,
      requestId: 'ordered-comparison',
      candidates: state.candidates,
    };
    await expect(
      createCandidateSet(state.access, {
        ...create,
        requestId: 'duplicate-members',
        candidates: [state.candidates[0]!, state.candidates[0]!],
      })
    ).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(
      createCandidateSet(state.access, {
        ...create,
        requestId: 'wrong-original-digest',
        candidates: [
          { ...state.candidates[0]!, contentDigest: `sha256:${'0'.repeat(64)}` },
          state.candidates[1]!,
        ],
      })
    ).rejects.toMatchObject({ code: 'source_digest_mismatch' });
    const original = await createCandidateSet(state.access, create);
    expect(original.candidateSetId).toBe(create.requestId);
    expect(original.judgements).toEqual([]);
    expect(original.createdBy).toEqual({ kind: 'user', id: state.userId });
    const firstInput = {
      workspaceId: state.workspace.id,
      candidateSetId: original.candidateSetId,
      requestId: 'first-human-choice',
      choice: state.candidates[0]!,
      note: 'Prefer the first output.',
    };
    await expect(
      selectCandidateSet(state.access, {
        ...firstInput,
        requestId: 'nonmember-choice',
        choice: { ...state.candidates[0]!, artifactVersion: 9 },
      })
    ).rejects.toMatchObject({ code: 'invalid_request' });
    // Seed the pre-existing Reviews only in a stopped fixture phase; selection remains with its current owner.
    await shutdownControlStoreWorkerClient();
    for (const candidate of state.candidates) {
      createArtifactReview(state.workspaceDb, {
        ...candidate,
        sourceThreadId: null,
        sourceTurnId: null,
        sourceAgentId: null,
        materialProposal: null,
        createdAt: state.store.getArtifactVersion(
          state.workspace.id,
          candidate.artifactId,
          candidate.artifactVersion
        ).version.recordedAt,
      });
    }
    const reviewsBeforeChoice = state.workspaceDb.sqlite
      .prepare('SELECT * FROM artifact_reviews ORDER BY review_id')
      .all();
    const first = await selectCandidateSet(state.access, firstInput);
    expect(
      state.workspaceDb.sqlite.prepare('SELECT * FROM artifact_reviews ORDER BY review_id').all()
    ).toEqual(reviewsBeforeChoice);
    const bobAccess = { ...state.access, actor: { kind: 'session' as const, userId: state.bob } };
    const second = await selectCandidateSet(bobAccess, {
      ...firstInput,
      requestId: 'second-human-choice',
      choice: state.candidates[1]!,
      note: 'Prefer the second output.',
    });
    expect(second.judgements.map((judgement) => judgement.actor)).toEqual([
      { kind: 'user', id: state.userId },
      { kind: 'user', id: state.bob },
    ]);
    expect(
      second.judgements.every((judgement) => Number.isFinite(Date.parse(judgement.recordedAt)))
    ).toBe(true);
    expect(second.candidates).toEqual(state.candidates);
    const rawBeforeRating = JSON.parse(
      (
        state.workspaceDb.sqlite
          .prepare(
            'SELECT payload_json AS payloadJson FROM evaluation_candidate_sets WHERE candidate_set_id = ?'
          )
          .get(original.candidateSetId) as { payloadJson: string }
      ).payloadJson
    );
    rawBeforeRating.descriptiveAnnotation = { retained: true };
    rawBeforeRating.createdBy.displayName = 'Historical creator';
    rawBeforeRating.candidates[0].description = 'Original description';
    rawBeforeRating.judgements[0].actor.displayName = 'Historical reviewer';
    rawBeforeRating.judgements[0].choice.description = 'Chosen original';
    state.workspaceDb.sqlite
      .prepare('UPDATE evaluation_candidate_sets SET payload_json = ? WHERE candidate_set_id = ?')
      .run(JSON.stringify(rawBeforeRating), original.candidateSetId);
    const judgementOperations = createEvaluationJudgementOperationImplementations({
      store: state.store,
      coreDb: state.coreDb,
      inflightCommands: state.access.inflightCommands,
      repositoryWorkspaceDb: (workspaceId) => openWorkspaceDb(state.dataRoot, workspaceId),
    });
    await judgementOperations['evaluation.judgement-add'](
      {
        workspaceId: state.workspace.id,
        requestId: 'human-rating',
        judgement: {
          target: { kind: 'candidate-set', candidateSetId: original.candidateSetId },
          kind: 'rate',
          choice: { value: 4, lowerBound: 1, upperBound: 5 },
          note: 'Useful comparison.',
        },
      },
      {
        kind: 'public',
        actor: state.access.actor,
        actorRef: { kind: 'user', id: state.userId },
        scope: { kind: 'workspace', workspaceId: state.workspace.id },
      }
    );
    const rated = readCandidateSet(state.access, original.candidateSetId);
    expect(rated.judgements).toHaveLength(3);
    expect(
      JSON.parse(
        (
          state.workspaceDb.sqlite
            .prepare(
              'SELECT payload_json AS payloadJson FROM evaluation_candidate_sets WHERE candidate_set_id = ?'
            )
            .get(original.candidateSetId) as { payloadJson: string }
        ).payloadJson
      )
    ).toMatchObject({
      descriptiveAnnotation: { retained: true },
      createdBy: { displayName: 'Historical creator' },
      candidates: [{ description: 'Original description' }, {}],
      judgements: [
        {
          actor: { displayName: 'Historical reviewer' },
          choice: { description: 'Chosen original' },
        },
        {},
        {},
      ],
    });
    expect(
      rated.judgements.filter((judgement) => judgement.kind === 'select').at(-1)?.choice
    ).toEqual(state.candidates[1]);
    expect(await createCandidateSet(state.access, create)).toEqual(original);
    expect(await selectCandidateSet(state.access, firstInput)).toEqual(first);
    await expect(
      selectCandidateSet(state.access, { ...firstInput, choice: state.candidates[1]! })
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict' });
    await expect(
      createCandidateSet(state.access, { ...create, candidates: [...state.candidates].reverse() })
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict' });
    expect(readCandidateSet(state.access, original.candidateSetId).judgements).toHaveLength(3);
    const publicationThread = await state.store.createThread(
      state.workspace.id,
      'Later source version'
    );
    await state.store.commitArtifactVersion({
      workspaceId: state.workspace.id,
      artifactId: state.candidates[0]!.artifactId,
      threadId: publicationThread.id,
      expectedArtifactVersion: 1,
      actor: { kind: 'user', id: state.userId },
      requestId: 'later-artifact-version',
      recordedAt: new Date().toISOString(),
      title: 'Newer output',
      summary: null,
      content: { format: 'text', body: 'A later original.' },
    });
    state.workspaceDb.sqlite.close();
    const reopenedDb = openWorkspaceDb(state.dataRoot, state.workspace.id);
    databases.push(reopenedDb);
    const reopened = readCandidateSet(
      {
        ...state.access,
        workspaceDb: reopenedDb,
        store: new FsStore({ dataRoot: state.dataRoot }),
      },
      original.candidateSetId
    );
    expect(reopened).toEqual(rated);
    expect(reopened.candidates[0]).toEqual(state.candidates[0]);
    expect(
      state.store.getArtifact(state.workspace.id, state.candidates[0]!.artifactId).version
    ).toBe(2);
  });

  it('rolls back a new choice with its failed receipt inside the existing Workspace transaction', async () => {
    const state = await fixture();
    const original = await createCandidateSet(state.access, {
      workspaceId: state.workspace.id,
      requestId: 'transaction-comparison',
      candidates: state.candidates,
    });
    const input = {
      workspaceId: state.workspace.id,
      candidateSetId: original.candidateSetId,
      requestId: 'transaction-choice',
      choice: state.candidates[0]!,
    };
    state.workspaceDb.sqlite.exec(`CREATE TRIGGER refuse_candidate_choice_receipt
      BEFORE INSERT ON idempotency_requests WHEN NEW.request_id = 'transaction-choice'
      BEGIN SELECT RAISE(ABORT, 'Receipt persistence failed.'); END`);
    await expect(selectCandidateSet(state.access, input)).rejects.toMatchObject({
      name: 'ControlStoreWorkerError',
      message: 'Control database writer operation failed.',
      commit: 'not-committed',
    });
    state.workspaceDb.sqlite.exec('DROP TRIGGER refuse_candidate_choice_receipt');
    expect(readCandidateSet(state.access, original.candidateSetId)).toEqual(original);
    expect((await selectCandidateSet(state.access, input)).judgements).toHaveLength(1);
  });

  it('admits every current source and omits the entire set rather than disclose private membership', async () => {
    const state = await fixture(true);
    const original = await createCandidateSet(state.access, {
      workspaceId: state.workspace.id,
      requestId: 'private-comparison',
      candidates: state.candidates,
    });
    const bobAccess = { ...state.access, actor: { kind: 'session' as const, userId: state.bob } };
    expect(() => readCandidateSet(bobAccess, original.candidateSetId)).toThrow(
      expect.objectContaining({ code: 'not_found' })
    );
    expect(listCandidateSets(bobAccess)).toEqual([]);
    await expect(
      selectCandidateSet(bobAccess, {
        workspaceId: state.workspace.id,
        candidateSetId: original.candidateSetId,
        requestId: 'private-choice',
        choice: state.candidates[0]!,
      })
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(readCandidateSet(state.access, original.candidateSetId).judgements).toEqual([]);
    state.coreDb.sqlite
      .prepare(
        "UPDATE workspace_members SET status = 'removed', removed_at = ?, updated_at = ?, revision = revision + 1 WHERE workspace_id = ? AND user_id = ?"
      )
      .run(new Date().toISOString(), new Date().toISOString(), state.workspace.id, state.bob);
    expect(() => listCandidateSets(bobAccess)).toThrow(
      expect.objectContaining({ code: 'workspace_access_denied' })
    );
  });

  it('commits and replays create and select while Main has only a readonly Workspace handle', async () => {
    const state = await fixture();
    const context = publicContext(state);
    const operations = createEvaluationOperationImplementations(dependencies(state, true));
    const create = {
      workspaceId: state.workspace.id,
      requestId: 'native-readonly-create',
      candidates: state.candidates,
    };
    const created = await operations['evaluation.candidate-set-create'](create, context);
    const raw = JSON.parse(
      (
        state.workspaceDb.sqlite
          .prepare('SELECT payload_json AS payloadJson FROM evaluation_candidate_sets')
          .get() as { payloadJson: string }
      ).payloadJson
    );
    raw.descriptiveAnnotation = { retained: true };
    state.workspaceDb.sqlite
      .prepare('UPDATE evaluation_candidate_sets SET payload_json = ?')
      .run(JSON.stringify(raw));
    const select = {
      workspaceId: state.workspace.id,
      candidateSetId: created.candidateSetId,
      requestId: 'native-readonly-select',
      choice: state.candidates[1]!,
      note: 'Exact second candidate.',
    };
    const selected = await operations['evaluation.candidate-set-select'](select, context);
    expect(selected).toMatchObject({
      candidateSetId: create.requestId,
      candidates: state.candidates,
      judgements: [{ requestId: select.requestId, choice: select.choice, note: select.note }],
    });
    expect(
      JSON.parse(
        (
          state.workspaceDb.sqlite
            .prepare('SELECT payload_json AS payloadJson FROM evaluation_candidate_sets')
            .get() as { payloadJson: string }
        ).payloadJson
      )
    ).toMatchObject({ descriptiveAnnotation: { retained: true } });
    expect(
      state.workspaceDb.sqlite
        .prepare(
          'SELECT command_name, request_id FROM idempotency_requests WHERE request_id IN (?, ?) ORDER BY request_id'
        )
        .all(create.requestId, select.requestId)
    ).toEqual([
      { command_name: 'evaluation.candidate-set-create', request_id: create.requestId },
      { command_name: 'evaluation.candidate-set-select', request_id: select.requestId },
    ]);
    expect(await operations['evaluation.candidate-set-create'](create, context)).toEqual(created);
    expect(await operations['evaluation.candidate-set-select'](select, context)).toEqual(selected);
  });

  it('rechecks current Workspace authority after native preparation and before effects', async () => {
    const state = await fixture();
    const client = getControlStoreWorkerClient();
    const open = client.open.bind(client);
    let opened = false;
    let rechecks = 0;
    vi.spyOn(client, 'open').mockImplementationOnce(async (input) => {
      await open(input);
      opened = true;
    });
    const operations = createEvaluationOperationImplementations(dependencies(state));
    const context = publicContext(
      state,
      async () => {
        expect(opened).toBe(true);
        rechecks += 1;
        const removed = state.coreDb.sqlite.transaction(() =>
          removeWorkspaceMember({
            authorization: workspaceMembershipDecisionFixture(
              state.coreDb,
              state.userId,
              state.workspace.id
            ),
            coreDb: state.coreDb,
            workspaceId: state.workspace.id,
            actorUserId: state.userId,
            memberUserId: state.bob,
            expectedRevision: 1,
          })
        )();
        expect(removed.kind).toBe('removed');
      },
      state.bob
    );
    await expect(
      operations['evaluation.candidate-set-create'](
        {
          workspaceId: state.workspace.id,
          requestId: 'revoked-after-native-open',
          candidates: state.candidates,
        },
        context
      )
    ).rejects.toMatchObject({ code: 'workspace_access_denied' });
    expect(rechecks).toBe(1);
    expect(
      state.workspaceDb.sqlite.prepare('SELECT * FROM evaluation_candidate_sets').all()
    ).toEqual([]);
    expect(
      state.workspaceDb.sqlite
        .prepare('SELECT * FROM idempotency_requests WHERE request_id = ?')
        .all('revoked-after-native-open')
    ).toEqual([]);
  });

  it('refuses a nonmember choice without changing the candidate row or receipt inventory', async () => {
    const state = await fixture();
    const original = await createCandidateSet(state.access, {
      workspaceId: state.workspace.id,
      requestId: 'native-membership-set',
      candidates: state.candidates,
    });
    const operations = createEvaluationOperationImplementations(dependencies(state, true));
    const context = publicContext(state);
    const body = 'Visible exact candidate outside this set.';
    const contentDigest = `sha256:${createHash('sha256').update(body).digest('hex')}`;
    const now = new Date().toISOString();
    const artifact = await state.store.createArtifact({
      id: allocateEntityId('ar'),
      workspaceId: state.workspace.id,
      threadId: null,
      turnId: null,
      kind: 'file',
      title: 'Nonmember candidate',
      status: 'ready',
      summary: null,
      version: 1,
      content: { format: 'text', body },
      contentDigest,
      lastMutationRequestId: 'nonmember-candidate',
      origin: {
        kind: 'imported',
        sourceKind: 'direct-import',
        sourceId: 'nonmember-candidate',
        sourceDigest: contentDigest,
        actor: { kind: 'user', id: state.userId },
        requestId: 'nonmember-candidate',
        recordedAt: now,
      },
      createdAt: now,
      updatedAt: now,
    });
    const before = state.workspaceDb.sqlite
      .prepare('SELECT payload_json FROM evaluation_candidate_sets')
      .all();
    const receipts = state.workspaceDb.sqlite
      .prepare('SELECT * FROM idempotency_requests ORDER BY request_key')
      .all();
    await expect(
      operations['evaluation.candidate-set-select'](
        {
          workspaceId: state.workspace.id,
          candidateSetId: original.candidateSetId,
          requestId: 'native-nonmember-choice',
          choice: { artifactId: artifact.id, artifactVersion: artifact.version, contentDigest },
        },
        context
      )
    ).rejects.toMatchObject({ code: 'invalid_request' });
    expect(
      state.workspaceDb.sqlite.prepare('SELECT payload_json FROM evaluation_candidate_sets').all()
    ).toEqual(before);
    expect(
      state.workspaceDb.sqlite
        .prepare('SELECT * FROM idempotency_requests ORDER BY request_key')
        .all()
    ).toEqual(receipts);
  });

  it('rolls back candidate assessment with its receipt and replays one native commit', async () => {
    const state = await fixture();
    const set = await createCandidateSet(state.access, {
      workspaceId: state.workspace.id,
      requestId: 'assessment-set',
      candidates: state.candidates,
    });
    const operations = createEvaluationJudgementOperationImplementations(dependencies(state, true));
    const context = publicContext(state);
    const input = {
      workspaceId: state.workspace.id,
      requestId: 'candidate-assessment',
      judgement: {
        kind: 'rate' as const,
        target: { kind: 'candidate-set' as const, candidateSetId: set.candidateSetId },
        choice: { value: 4, lowerBound: 1, upperBound: 5 },
        note: 'Useful retained comparison.',
        extensions: { rubric: 'manual' },
      },
    };
    const before = state.workspaceDb.sqlite
      .prepare('SELECT payload_json FROM evaluation_candidate_sets')
      .all();
    const receipts = state.workspaceDb.sqlite
      .prepare('SELECT * FROM idempotency_requests ORDER BY request_key')
      .all();
    state.workspaceDb.sqlite.exec(`CREATE TRIGGER refuse_candidate_assessment_receipt
      BEFORE INSERT ON idempotency_requests WHEN NEW.request_id = 'candidate-assessment'
      BEGIN SELECT RAISE(ABORT, 'candidate assessment receipt refused'); END`);
    await expect(operations['evaluation.judgement-add'](input, context)).rejects.toThrow();
    expect(
      state.workspaceDb.sqlite.prepare('SELECT payload_json FROM evaluation_candidate_sets').all()
    ).toEqual(before);
    expect(
      state.workspaceDb.sqlite
        .prepare('SELECT * FROM idempotency_requests ORDER BY request_key')
        .all()
    ).toEqual(receipts);
    state.workspaceDb.sqlite.exec('DROP TRIGGER refuse_candidate_assessment_receipt');
    const recorded = await operations['evaluation.judgement-add'](input, context);
    expect(recorded.judgement).toMatchObject({
      actor: context.actorRef,
      requestId: input.requestId,
      target: input.judgement.target,
      note: input.judgement.note,
      extensions: input.judgement.extensions,
    });
    expect(
      state.workspaceDb.sqlite
        .prepare(
          'SELECT command_name, response_kind, response_id FROM idempotency_requests WHERE request_id = ?'
        )
        .all(input.requestId)
    ).toEqual([
      {
        command_name: 'evaluation.judgement-add',
        response_kind: 'evaluation_judgement',
        response_id: input.requestId,
      },
    ]);
    expect(await operations['evaluation.judgement-add'](input, context)).toEqual(recorded);
  });

  it('joins ordinary native JSON operations to real Workspace admission and server attribution', async () => {
    const state = await fixture();
    const operations = createEvaluationOperationImplementations({
      coreDb: state.coreDb,
      store: state.store,
      inflightCommands: state.access.inflightCommands,
      repositoryWorkspaceDb: (workspaceId) => openWorkspaceDb(state.dataRoot, workspaceId),
    });
    const context = {
      kind: 'public' as const,
      actor: state.access.actor,
      actorRef: { kind: 'user' as const, id: state.userId },
      scope: { kind: 'workspace' as const, workspaceId: state.workspace.id },
    };
    const input = {
      workspaceId: state.workspace.id,
      requestId: 'native-family-comparison',
      candidates: state.candidates,
    };
    const created = await operations['evaluation.candidate-set-create'](input, context);
    const selected = await operations['evaluation.candidate-set-select'](
      {
        workspaceId: state.workspace.id,
        candidateSetId: created.candidateSetId,
        requestId: 'native-human-choice',
        choice: state.candidates[1]!,
      },
      context
    );
    expect(selected.judgements[0]?.actor).toEqual(context.actorRef);
    expect(
      await operations['evaluation.candidate-set-read'](
        { workspaceId: state.workspace.id, candidateSetId: created.candidateSetId },
        context
      )
    ).toEqual(selected);
    expect(
      await operations['evaluation.candidate-set-list'](
        { workspaceId: state.workspace.id },
        context
      )
    ).toEqual({ items: [selected] });
    await expect(
      operations['evaluation.candidate-set-create'](
        { ...input, requestId: 'forged-actor' },
        { ...context, actorRef: { kind: 'user' as const, id: state.bob } }
      )
    ).rejects.toMatchObject({ code: 'workspace_access_denied' });
  });

  it('refuses oversize caller input before reading a candidate-set row', async () => {
    const state = await fixture();
    const missingCandidates = Array.from({ length: 33 }, (_, index) => ({
      artifactId: allocateEntityId('ar'),
      artifactVersion: index + 1,
      contentDigest: `sha256:${'0'.repeat(64)}`,
    }));
    await expect(
      createCandidateSet(state.access, {
        workspaceId: state.workspace.id,
        requestId: 'oversize-membership',
        candidates: missingCandidates,
      })
    ).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(
      selectCandidateSet(state.access, {
        workspaceId: state.workspace.id,
        candidateSetId: 'missing-candidate-set',
        requestId: 'oversize-note',
        choice: state.candidates[0]!,
        note: `${'é'.repeat(2048)}x`,
      })
    ).rejects.toMatchObject({ code: 'invalid_request' });
    const operations = createEvaluationJudgementOperationImplementations(dependencies(state));
    await expect(
      operations['evaluation.judgement-add'](
        {
          workspaceId: state.workspace.id,
          requestId: 'oversize-extensions',
          judgement: {
            kind: 'accept',
            target: {
              kind: 'candidate-set',
              candidateSetId: 'missing-candidate-set',
            },
            choice: null,
            note: null,
            extensions: { k: 'x'.repeat(4089) },
          },
        },
        publicContext(state)
      )
    ).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('accepts exact input bounds and returns a bounded row after a small update', async () => {
    const state = await fixture();
    const created = await createCandidateSet(state.access, {
      workspaceId: state.workspace.id,
      requestId: 'bounded-create',
      candidates: state.candidates,
    });
    const boundedNote = 'é'.repeat(2048);
    const boundedExtensions = { k: 'x'.repeat(4088) };
    expect(new TextEncoder().encode(boundedNote).byteLength).toBe(4096);
    expect(new TextEncoder().encode(JSON.stringify(boundedExtensions)).byteLength).toBe(4096);
    await selectCandidateSet(state.access, {
      workspaceId: state.workspace.id,
      candidateSetId: created.candidateSetId,
      requestId: 'bounded-select-note',
      choice: state.candidates[0]!,
      note: boundedNote,
    });
    const operations = createEvaluationJudgementOperationImplementations(dependencies(state));
    const context = publicContext(state);
    await operations['evaluation.judgement-add'](
      {
        workspaceId: state.workspace.id,
        requestId: 'bounded-extension-assessment',
        judgement: {
          kind: 'accept',
          target: { kind: 'candidate-set', candidateSetId: created.candidateSetId },
          choice: null,
          note: null,
          extensions: boundedExtensions,
        },
      },
      context
    );
    await operations['evaluation.judgement-add'](
      {
        workspaceId: state.workspace.id,
        requestId: 'small-bounded-update',
        judgement: {
          kind: 'rate',
          target: { kind: 'candidate-set', candidateSetId: created.candidateSetId },
          choice: { value: 5, lowerBound: 0, upperBound: 5 },
        },
      },
      context
    );
    const record = await readCandidateSet(state.access, created.candidateSetId);
    expect(record.candidates.length).toBeLessThanOrEqual(32);
    expect(record.judgements.length).toBeLessThanOrEqual(128);
    expect(
      record.judgements.every(
        (judgement) =>
          judgement.note === null || new TextEncoder().encode(judgement.note).byteLength <= 4096
      )
    ).toBe(true);
    expect(
      record.judgements.every(
        (judgement) =>
          new TextEncoder().encode(JSON.stringify(judgement.extensions)).byteLength <= 4096
      )
    ).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(record)).byteLength).toBeLessThan(1024 * 1024);
  });

  it('refuses history past the retained count without rewriting the row or receipt', async () => {
    const state = await fixture();
    const created = await createCandidateSet(state.access, {
      workspaceId: state.workspace.id,
      requestId: 'history-cap-create',
      candidates: state.candidates,
    });
    await selectCandidateSet(state.access, {
      workspaceId: state.workspace.id,
      candidateSetId: created.candidateSetId,
      requestId: 'history-cap-first',
      choice: state.candidates[0]!,
    });
    const row = state.workspaceDb.sqlite
      .prepare(
        'SELECT payload_json AS payloadJson FROM evaluation_candidate_sets WHERE candidate_set_id = ?'
      )
      .get(created.candidateSetId) as { payloadJson: string };
    const payload = JSON.parse(row.payloadJson) as {
      judgements: Array<Record<string, unknown> & { requestId: string }>;
    };
    while (payload.judgements.length < 128) {
      payload.judgements.push({
        ...payload.judgements[0]!,
        requestId: `history-cap-seed-${payload.judgements.length}`,
      });
    }
    const beforePayload = JSON.stringify(payload);
    state.workspaceDb.sqlite
      .prepare('UPDATE evaluation_candidate_sets SET payload_json = ? WHERE candidate_set_id = ?')
      .run(beforePayload, created.candidateSetId);
    const beforeReceipts = state.workspaceDb.sqlite
      .prepare('SELECT * FROM idempotency_requests ORDER BY request_key')
      .all();
    await expect(
      selectCandidateSet(state.access, {
        workspaceId: state.workspace.id,
        candidateSetId: created.candidateSetId,
        requestId: 'history-cap-overflow',
        choice: state.candidates[1]!,
      })
    ).rejects.toMatchObject({ code: 'invalid_request' });
    const after = state.workspaceDb.sqlite
      .prepare(
        'SELECT payload_json AS payloadJson FROM evaluation_candidate_sets WHERE candidate_set_id = ?'
      )
      .get(created.candidateSetId) as { payloadJson: string };
    expect(after.payloadJson).toBe(beforePayload);
    expect(
      state.workspaceDb.sqlite
        .prepare('SELECT * FROM idempotency_requests ORDER BY request_key')
        .all()
    ).toEqual(beforeReceipts);
  });
});
