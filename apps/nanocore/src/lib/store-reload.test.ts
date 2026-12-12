// openkit-test-platform: posix

import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import {
  allocateEntityId,
  ItemSchema,
  PROTOCOL_VERSION,
  ThreadSchema,
  TurnSchema,
  WorkspaceRecordSchema,
  writeRetainedV1,
} from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { refuseScope } from '../bootstrap/readiness.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { openCoreDb } from '../storage/db.js';
import { ensureLayout, workspaceDbPath } from '../storage/fs-layout.js';
import {
  applyMigrations,
  applyNativeScopeMigrations,
  listAppliedNativeMigrationIds,
} from '../storage/migrate.js';
import {
  discardAbandonedWorkspaceStaging,
  nativeProductScope,
  readNativeProductEntries,
} from '../storage/workspace-file-records.js';
import { verifyAndMigrateExistingScopedDatabases } from '../storage/workspace-storage-migration.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { knowledgePageFixture } from '../test-support/knowledge-page.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { notebookImportFixture } from '../test-support/notebook-import.js';
import { createPendingRequestFixture } from '../test-support/pending-request.js';
import {
  createTestServerThread,
  createTestServerWorkStore,
} from '../test-support/server-work-store.js';
import {
  createTestCoreDb,
  createTestStore,
  disposeTestStore,
  shutdownTestStoreWorker,
} from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { readTestWorkspaceNotebookSelection } from '../test-support/workspace-notebook.js';
import {
  captureWorkspaceSourceFixture,
  readWorkspaceSourceFixture,
} from '../test-support/workspace-source.js';
import { FsStore } from './store.js';

// Reopen and corruption fixtures must not race a retained worker handle.
afterEach(async () => {
  await shutdownTestStoreWorker();
});

/** Reads existing canonical SQL through a separate fixture connection; never initializes storage. */
function workspaceSql<T>(
  dataRoot: string,
  workspaceId: string,
  inspect: (db: Database.Database) => T
): T {
  const db = new Database(workspaceDbPath(dataRoot, workspaceId), {
    fileMustExist: true,
  });
  try {
    return inspect(db);
  } finally {
    db.close();
  }
}

/** Reads raw retained metadata independently of the Store's known-field projection. */
function metadata(
  dataRoot: string,
  workspaceId: string,
  table: string,
  id: string
): Record<string, unknown> {
  const row = workspaceSql(dataRoot, workspaceId, (db) =>
    db.prepare(`SELECT record_json FROM ${table} WHERE id=?`).get(id)
  ) as { record_json: string };
  return JSON.parse(row.record_json);
}

/** Changes a retained fixture only with the live native writer stopped. */
async function replaceMetadata(
  dataRoot: string,
  workspaceId: string,
  table: string,
  id: string,
  record: Record<string, unknown>
): Promise<void> {
  await shutdownControlStoreWorkerClient();
  workspaceSql(dataRoot, workspaceId, (db) =>
    db.prepare(`UPDATE ${table} SET record_json=? WHERE id=?`).run(JSON.stringify(record), id)
  );
}

/** Observes the real retained bodies referenced by ordered native entries. */
function nativeEntries(
  dataRoot: string,
  workspaceId: string,
  turnId: string,
  kind: 'item' | 'event'
) {
  return readNativeProductEntries(
    nativeProductScope(dataRoot, { kind: 'workspace', workspaceId }),
    turnId,
    kind
  ).map((row) => row.value);
}

/** Replaces bytes in a fixture's current representation with a correct digest, so the retained decoder decides refusal. */
async function replaceEntry(
  dataRoot: string,
  workspaceId: string,
  turnId: string,
  kind: 'item' | 'event',
  sequence: number,
  value: unknown
): Promise<void> {
  await shutdownControlStoreWorkerClient();
  const bytes = Buffer.from(JSON.stringify(value));
  const digest = createHash('sha256').update(bytes).digest('hex');
  const path = `sha256/${digest}`;
  const root = join(dataRoot, 'workspaces', workspaceId, 'evidence', 'backend');
  workspaceSql(dataRoot, workspaceId, (db) => {
    const row = db
      .prepare(
        'SELECT content_json FROM control_product_entries WHERE kind=? AND turn_id=? AND sequence=?'
      )
      .get(kind, turnId, sequence) as { content_json: string };
    const content = JSON.parse(row.content_json);
    content.reference.contentDigest = `sha256:${digest}`;
    if (content.reference.representation === 'inline') {
      content.reference.body = bytes.toString('utf8');
    } else {
      mkdirSync(join(root, 'sha256'), { recursive: true });
      writeFileSync(join(root, path), bytes);
      content.reference.locator.path = path;
    }
    content.byteLength = bytes.length;
    db.prepare(
      'UPDATE control_product_entries SET content_json=? WHERE kind=? AND turn_id=? AND sequence=?'
    ).run(JSON.stringify(content), kind, turnId, sequence);
  });
}

const timestamp = '2026-07-06T00:00:00.000Z';
const localActor = { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' } as const;
const workspaceIndexMigration = '0001_agent_session_current_thread';

/**
 * Computes the canonical S16 digest for exact UTF-8 Artifact content.
 *
 * @param content Exact Artifact body.
 * @returns Lowercase SHA-256 digest with the required prefix.
 */
function artifactDigest(content: string): string {
  return `sha256:${createHash('sha256').update(content, 'utf8').digest('hex')}`;
}

/**
 * Builds the matching current-version proof for a work-produced Artifact fixture.
 *
 * @param threadId Producing Thread id.
 * @param turnId Producing Turn id.
 * @param requestId Artifact creation request id.
 * @param content Exact Artifact body.
 * @returns S16 content, mutation, and immutable-origin proof.
 */
function turnOutputArtifactProof(
  threadId: string,
  turnId: string,
  requestId: string,
  content: string
) {
  return {
    contentDigest: artifactDigest(content),
    lastMutationRequestId: requestId,
    origin: {
      kind: 'turn-output' as const,
      threadId,
      turnId,
      requestId,
    },
  };
}

/** Publishes an interrupted session with native resume proof and an Artifact linked by its Turn. */
async function interruptedSessionWorkspace() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-interrupted-session-'));
  onTestFinished(() => disposeTestStore(dataRoot));
  const store = createTestStore({ dataRoot });
  const { id: workspaceId } = await store.createWorkspace('Interrupted session Workspace');
  const { id: threadId } = await store.createThread(workspaceId, 'Interrupted session Thread');
  const input = {
    agentId: 'agent_codex_host',
    workspaceId,
    threadId,
    status: 'created' as const,
    message: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const session = await store.createAgentSession({
    ...input,
    id: allocateEntityId('as'),
    status: 'busy',
  });
  const turn = await store.createTurn(
    workspaceId,
    threadId,
    'Publish before interrupt',
    localActor
  );
  await store.updateTurn(turn.id, { agentSessionId: session.id });
  const artifactBody = 'Artifact retained across AgentSession interruption.';
  const artifact = await store.createArtifact({
    id: allocateEntityId('ar'),
    workspaceId,
    threadId,
    turnId: turn.id,
    kind: 'summary',
    title: 'Interrupted session Artifact',
    status: 'ready',
    summary: null,
    version: 1,
    content: { format: 'text', body: artifactBody },
    ...turnOutputArtifactProof(threadId, turn.id, 'interrupted-session-artifact', artifactBody),
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  const interrupted = await store.updateAgentSession(session.id, {
    status: 'interrupted',
    message: 'The user interrupted this session.',
    nativeHandleDigest: 'a'.repeat(64),
    retainedStorage: {
      storageRef: 'wst_00000000-0000-7ac8-9f6c-13552db6aa87',
      workSlotRef: 'interrupted-session',
      attachmentGeneration: 1,
    },
  });
  return { dataRoot, store, input, turn, artifact, interrupted };
}

/** Stages a real append-only index correction using a private journal and a stopped Workspace. */
async function stageWorkspaceIndexMigration(dataRoot: string, workspaceId: string) {
  await shutdownControlStoreWorkerClient();
  const shipped = new URL('../../drizzle/workspace/', import.meta.url);
  const metadata = JSON.parse(readFileSync(new URL('meta/_journal.json', shipped), 'utf8'));
  const baseline = metadata.entries[0];
  const baselineSql = readFileSync(new URL('0000_baseline.sql', shipped), 'utf8');
  const currentIndex = baselineSql
    .split('--> statement-breakpoint')
    .find((statement) =>
      statement.includes('CREATE UNIQUE INDEX `control_agent_sessions_current_thread_idx`')
    )!;
  const journalRoot = join(dataRoot, 'test-workspace-journal');
  const folder = join(journalRoot, 'drizzle', 'workspace');
  mkdirSync(join(folder, 'meta'), { recursive: true });
  writeFileSync(join(folder, '0000_baseline.sql'), baselineSql);
  writeFileSync(
    join(folder, `${workspaceIndexMigration}.sql`),
    `DROP INDEX control_agent_sessions_current_thread_idx;
--> statement-breakpoint
${currentIndex}`
  );
  writeFileSync(
    join(folder, 'meta', '_journal.json'),
    JSON.stringify({
      ...metadata,
      entries: [
        baseline,
        { ...baseline, idx: 1, tag: workspaceIndexMigration, when: baseline.when + 1 },
      ],
    })
  );
  workspaceSql(dataRoot, workspaceId, (db) => {
    db.exec(`
      DROP INDEX control_agent_sessions_current_thread_idx;
      CREATE UNIQUE INDEX control_agent_sessions_current_thread_idx
        ON control_agent_sessions (thread_id)
        WHERE thread_id IS NOT NULL AND status NOT IN ('closed', 'failed');
    `);
  });
  return { journalRoot, folder, baseline };
}

/**
 * Builds a minimal workspace import payload for FsStore tests.
 *
 * @param workspaceId Imported workspace id.
 * @param threadId Imported thread id.
 * @param itemId Imported item id.
 * @returns Import payload accepted by FsStore.
 */
function workspaceImportPayload(
  workspaceId: string,
  threadId: string = 'th_00000000-0000-7b57-9450-529f9b9cd0a5',
  itemId: string = 'it_00000000-0000-7feb-a72e-1f8887e7b56c'
): Parameters<FsStore['importWorkspaceSnapshot']>[0] {
  const item = ItemSchema.parse({
    id: itemId,
    owner: { kind: 'workspace', workspaceId: workspaceId },
    threadId,
    turnId: testEntityId('tu', `turn_${workspaceId}`),
    type: 'user-message',
    actor: localActor,
    status: 'completed',
    text: 'Imported message',
    createdAt: timestamp,
    completedAt: timestamp,
  });
  const knowledge = [
    knowledgePageFixture(
      {
        id: `kn_${workspaceId}`,
        title: 'Imported context',
        content: 'This page belongs to the imported workspace.',
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      { kind: 'workspace', workspaceId }
    ),
  ];

  return {
    ...notebookImportFixture({ workspaceId, knowledge, userId: localActor.id }),
    workspace: WorkspaceRecordSchema.parse({
      id: workspaceId,
      name: 'Imported workspace',
      kind: 'general',
      status: 'active',
      counts: {
        threadCount: 0,
        artifactCount: 0,
        knowledgeEntryCount: 0,
      },
      createdAt: timestamp,
      updatedAt: timestamp,
    }),
    threads: [
      ThreadSchema.parse({
        id: threadId,
        owner: { kind: 'workspace', workspaceId: workspaceId },
        name: 'Imported thread',
        preview: 'Imported thread',
        status: 'active',
        entryPath: 'conversation',
        visibility: 'workspace',
        createdAt: timestamp,
        updatedAt: timestamp,
      }),
    ],
    knowledge,
    turns: [
      TurnSchema.parse({
        id: item.turnId,
        owner: { kind: 'workspace', workspaceId: workspaceId },
        threadId,
        triggerActor: localActor,
        items: [item],
        status: 'completed',
        error: null,
        configVersion: null,
        startedAt: timestamp,
        completedAt: timestamp,
        durationMs: 0,
      }),
    ],
    itemRevisions: [item],
    artifacts: [],
    agentSessions: [],
    turnEvents: [],
  };
}

/** Preserves canonical SQL values and all other bytes; only its regular WAL/SHM are bookkeeping. */
function retainedTree(dataRoot: string, root: string): Record<string, Buffer | string> {
  const entries: Record<string, Buffer | string> = {};
  const isCanonicalDatabase = (path: string): boolean => {
    const parts = relative(dataRoot, path).split(sep);
    if (parts.length === 3)
      return parts[0] === 'server' && parts[1] === 'db' && parts[2] === 'core.sqlite';
    const prefix = `ws_${parts[1]}.gen_`;
    return (
      parts.length === 4 &&
      parts[1] !== '.staging' &&
      parts[2] === 'db' &&
      ((parts[0] === 'users' && parts[3] === 'user.sqlite') ||
        (parts[0] === 'workspaces' &&
          parts[3]?.startsWith(prefix) &&
          /^[1-9]\d*\.sqlite$/.test(parts[3].slice(prefix.length))))
    );
  };
  const visit = (directory: string, prefix = '') => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const key = join(prefix, entry.name);
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        entries[key] = `symlink:${readlinkSync(path)}`;
      } else if (entry.isDirectory()) {
        entries[key] = 'directory';
        visit(path, key);
      } else if (entry.isFile()) {
        if (isCanonicalDatabase(path)) {
          const sqlite = new Database(path, { readonly: true, fileMustExist: true });
          try {
            entries[key] = sqlite.transaction(() => {
              const schema = sqlite
                .prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name')
                .raw(true)
                .all();
              const tables = sqlite
                .prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")
                .all() as { name: string }[];
              const rows = tables.map(({ name }) => [
                name,
                sqlite
                  .prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`)
                  .raw(true)
                  .safeIntegers(true)
                  .all()
                  .map((row) =>
                    JSON.stringify(row, (_key, value) =>
                      typeof value === 'bigint' ? { integer: value.toString() } : value
                    )
                  )
                  .sort(),
              ]);
              return Buffer.from(JSON.stringify({ schema, rows }));
            })();
          } finally {
            sqlite.close();
          }
        } else if (
          !(
            (path.endsWith('-wal') || path.endsWith('-shm')) &&
            isCanonicalDatabase(path.slice(0, -4)) &&
            lstatSync(path.slice(0, -4), { throwIfNoEntry: false })?.isFile()
          )
        ) {
          entries[key] = readFileSync(path);
        }
      } else {
        throw new Error('Retained snapshot requires a directory, regular file or symbolic link.');
      }
    }
  };
  visit(root);
  return entries;
}

/**
 * Reopens each damaged variant under a fresh root so process-local quarantine cannot mask the next fault.
 * A separately published healthy Workspace proves that refusal does not hide all records or stop writes.
 */
async function expectScopedReloadRefusal(dataRoot: string, workspaceIds: string[]): Promise<void> {
  const restartRoot = mkdtempSync(join(tmpdir(), 'openkit-scoped-reload-'));
  const healthyRoot = mkdtempSync(join(tmpdir(), 'openkit-reload-control-'));
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
    rmSync(restartRoot, { recursive: true, force: true });
    rmSync(healthyRoot, { recursive: true, force: true });
  });
  await shutdownControlStoreWorkerClient();
  cpSync(dataRoot, restartRoot, { recursive: true, verbatimSymlinks: true });
  const control = createTestStore({ dataRoot: healthyRoot });
  const healthy = await control.createWorkspace('Healthy reload sibling');
  const thread = await control.createThread(healthy.id, 'Retained sibling history');
  await shutdownControlStoreWorkerClient();
  cpSync(join(healthyRoot, 'workspaces', healthy.id), join(restartRoot, 'workspaces', healthy.id), {
    recursive: true,
  });
  const before = retainedTree(restartRoot, join(restartRoot, 'workspaces'));
  const restarted = new FsStore({ dataRoot: restartRoot });
  for (const workspaceId of workspaceIds) {
    const refusal = expect.objectContaining({ code: 'recovery_required' });
    expect(() => restarted.getWorkspace(workspaceId)).toThrow(refusal);
    expect(() => restarted.listThreads(workspaceId)).toThrow(refusal);
    await expect(restarted.createThread(workspaceId, 'Must not publish')).rejects.toThrow(refusal);
    expect(restarted.listWorkspaces().map(({ id }) => id)).not.toContain(workspaceId);
  }
  expect(restarted.getWorkspace(healthy.id)).toEqual(control.getWorkspace(healthy.id));
  expect(restarted.getThread(healthy.id, thread.id)).toEqual(thread);
  expect(retainedTree(restartRoot, join(restartRoot, 'workspaces'))).toEqual(before);
  const added = await restarted.createThread(healthy.id, 'New sibling history');
  expect(new FsStore({ dataRoot: restartRoot }).getThread(healthy.id, added.id)).toEqual(added);
  for (const workspaceId of workspaceIds) {
    expect(retainedTree(restartRoot, join(restartRoot, 'workspaces', workspaceId))).toEqual(
      retainedTree(dataRoot, join(dataRoot, 'workspaces', workspaceId))
    );
  }
}

/** Reads disposable projections only: target public reads must remain quarantined during re-admission. */
function recoveredProjection(store: FsStore, family: string, id: string): unknown {
  return (Reflect.get(store, family) as ReadonlyMap<string, unknown>).get(id);
}

describe('FsStore canonical reload', () => {
  it('reloads only the frozen recovered target and keeps its public admission closed', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-scoped-recovery-'));
    const serverCore = createTestCoreDb(dataRoot);
    onTestFinished(() => serverCore.sqlite.close());
    ensureLocalUser(serverCore);
    let store = await createTestServerWorkStore(serverCore);
    const workspace = await store.createWorkspace('Recovered target');
    const thread = await store.createThread(workspace.id, 'Recovered history');
    const turn = await store.createTurn(workspace.id, thread.id, 'Original input', localActor);
    const item = await store.createItem({
      id: testEntityId('it', `recovered_${turn.id}`),
      owner: turn.owner,
      threadId: thread.id,
      turnId: turn.id,
      type: 'assistant-message',
      status: 'completed',
      text: 'Predecessor',
      createdAt: timestamp,
      completedAt: timestamp,
    });
    const sibling = await store.createWorkspace('Healthy sibling');
    const siblingThread = await store.createThread(sibling.id, 'Sibling history');
    const siblingTurn = await store.createTurn(sibling.id, siblingThread.id, 'Sibling', localActor);
    const serverThread = await createTestServerThread(store, serverCore, 'Server history');
    const serverTurn = await store.createServerTurn(serverThread.id, 'Server', localActor);
    store = await createTestServerWorkStore(serverCore);
    const notifications: unknown[] = [];
    const stop = store.addTurnListener(siblingTurn.id, (event) => notifications.push(event));
    const stopServer = store.addServerTurnListener(serverTurn.id, () => {});
    const preserved = [
      ['workspaces', sibling.id],
      ['threads', siblingThread.id],
      ['turns', siblingTurn.id],
      ['streams', siblingTurn.id],
      ['serverThreads', serverThread.id],
      ['serverTurns', serverTurn.id],
      ['serverStreams', serverTurn.id],
    ].map(([family, id]) => [family!, id!, recoveredProjection(store, family!, id!)] as const);
    for (const [, , previous] of preserved) expect(previous).toBeDefined();
    expect(recoveredProjection(store, 'workspaces', workspace.id)).toMatchObject({
      id: workspace.id,
    });
    expect(recoveredProjection(store, 'items', item.id)).toEqual(item);
    const replacement = new FsStore({ dataRoot });
    const updated = await replacement.updateItem(item.id, { text: 'Recovered canonical revision' });
    const artifact = await replacement.createArtifact({
      id: testEntityId('ar', `recovered_${turn.id}`),
      workspaceId: workspace.id,
      threadId: thread.id,
      turnId: turn.id,
      kind: 'summary',
      title: 'Recovered Artifact',
      status: 'ready',
      summary: null,
      version: 1,
      content: { format: 'text', body: 'Recovered body' },
      ...turnOutputArtifactProof(thread.id, turn.id, 'recovered-artifact', 'Recovered body'),
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    const event = await replacement.persistTurnEvent(turn.id, {
      event: 'item.created',
      workspaceId: workspace.id,
      threadId: thread.id,
      turnId: turn.id,
      data: { type: 'item-created', item: updated },
    });
    const coreDb = openCoreDb(dataRoot);
    ensureLocalUser(coreDb);
    const pending = createPendingRequestFixture({
      coreDb,
      store: replacement,
      workspaceId: workspace.id,
    });
    const requestId = `ap_recovered_${turn.id}`;
    const requestItemId = testEntityId('it', requestId);
    await pending.raise({
      requestId,
      requestItemId,
      workspaceId: workspace.id,
      threadId: thread.id,
      raisingTurnId: turn.id,
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: localActor.id,
      governedIntent: { operation: 'fixture' },
      approval: {
        kind: 'permission',
        title: 'Recovered decision',
        description: 'Current canonical Pending authority.',
      },
      now: timestamp,
    });
    const canonical = new FsStore({ dataRoot });
    const expectedApproval = canonical.getApproval(requestId);
    const expectedVersions = recoveredProjection(canonical, 'artifactVersions', artifact.id);
    const expectedEvents = canonical.getTurnEvents(turn.id);
    expect(expectedEvents).toContainEqual(event);
    expect(nativeEntries(dataRoot, workspace.id, turn.id, 'item')).toContainEqual(
      writeRetainedV1(updated)
    );
    expect(pending.read(requestId)).toMatchObject({ requestId, resolution: null });
    pending.close();
    coreDb.sqlite.close();
    const freeze = getControlStoreWorkerClient().tryFreezeWorkspace(
      dataRoot,
      workspace.id,
      () => []
    );
    if (freeze.status !== 'frozen') throw new Error('Fixture freeze was refused.');
    onTestFinished(async () => {
      stop();
      stopServer();
      freeze.release();
      await shutdownTestStoreWorker();
      rmSync(dataRoot, { recursive: true, force: true });
    });
    refuseScope(dataRoot, { scope: 'workspace', id: workspace.id, check: 'recovery' });
    store.reloadRecoveredWorkspace(workspace.id, freeze);
    expect(recoveredProjection(store, 'items', item.id)).toEqual(updated);
    expect(recoveredProjection(store, 'artifacts', artifact.id)).toEqual(artifact);
    expect(recoveredProjection(store, 'artifactVersions', artifact.id)).toEqual(expectedVersions);
    expect(recoveredProjection(store, 'approvals', requestId)).toEqual(expectedApproval);
    expect(recoveredProjection(store, 'streams', turn.id)).toMatchObject({
      events: expectedEvents,
    });
    for (const [family, id, previous] of preserved)
      expect(recoveredProjection(store, family, id)).toBe(previous);
    expect(getControlStoreWorkerClient().ownsWorkspaceFreeze(dataRoot, workspace.id, freeze)).toBe(
      true
    );
    expect(() => store.getWorkspace(workspace.id)).toThrow(
      expect.objectContaining({ code: 'recovery_required' })
    );
    expect(() => store.getTurn(workspace.id, thread.id, turn.id)).toThrow(
      expect.objectContaining({ code: 'recovery_required' })
    );
    const next = await store.persistTurnEvent(siblingTurn.id, {
      event: 'turn.updated',
      workspaceId: sibling.id,
      threadId: siblingThread.id,
      turnId: siblingTurn.id,
      data: { type: 'turn-updated', turn: siblingTurn },
    });
    store.emitTurnEvent(siblingTurn.id, next);
    expect(notifications).toEqual([next]);
    expect(store.getServerTurn(serverThread.id, serverTurn.id)).toEqual(serverTurn);
    expect(await store.createThread(sibling.id, 'Sibling remains writable')).toMatchObject({
      owner: { workspaceId: sibling.id },
    });
  });

  it('refuses stale or foreign freezes and keeps prior projections when the target is malformed', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-recovery-refusal-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      rmSync(dataRoot, { recursive: true, force: true });
    });
    let store = createTestStore({ dataRoot });
    const target = await store.createWorkspace('Invalid target');
    const thread = await store.createThread(target.id, 'Prior projection');
    const sibling = await store.createWorkspace('Healthy sibling');
    store = new FsStore({ dataRoot });
    expect(recoveredProjection(store, 'threads', thread.id)).toEqual(thread);
    expect(recoveredProjection(store, 'workspaces', target.id)).toMatchObject({ id: target.id });
    expect(recoveredProjection(store, 'workspaces', sibling.id)).toBeDefined();
    const stale = getControlStoreWorkerClient().tryFreezeWorkspace(dataRoot, target.id, () => []);
    const foreign = getControlStoreWorkerClient().tryFreezeWorkspace(
      join(dataRoot, 'foreign-native-scope'),
      target.id,
      () => []
    );
    const wrongTarget = getControlStoreWorkerClient().tryFreezeWorkspace(
      dataRoot,
      sibling.id,
      () => []
    );
    if (stale.status !== 'frozen' || foreign.status !== 'frozen' || wrongTarget.status !== 'frozen')
      throw new Error('Fixture freeze was refused.');
    stale.release();
    for (const freeze of [stale, foreign, wrongTarget])
      expect(() => store.reloadRecoveredWorkspace(target.id, freeze)).toThrow();
    foreign.release();
    wrongTarget.release();
    await replaceMetadata(dataRoot, target.id, 'control_threads', thread.id, { id: thread.id });
    const freeze = getControlStoreWorkerClient().tryFreezeWorkspace(dataRoot, target.id, () => []);
    if (freeze.status !== 'frozen') throw new Error('Fixture freeze was refused.');
    onTestFinished(() => freeze.release());
    refuseScope(dataRoot, { scope: 'workspace', id: target.id, check: 'recovery' });
    expect(() => store.reloadRecoveredWorkspace(target.id, freeze)).toThrow();
    expect(recoveredProjection(store, 'workspaces', target.id)).toMatchObject({ id: target.id });
    expect(recoveredProjection(store, 'threads', thread.id)).toEqual(thread);
    expect(getControlStoreWorkerClient().ownsWorkspaceFreeze(dataRoot, target.id, freeze)).toBe(
      true
    );
    expect(() => store.getWorkspace(target.id)).toThrow(
      expect.objectContaining({ code: 'recovery_required' })
    );
    expect(await store.createThread(sibling.id, 'Healthy write after refusal')).toMatchObject({
      owner: { workspaceId: sibling.id },
    });
  });

  it('rebuilds every workspace from canonical records and resolves the latest item revision', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-canonical-reload-'));
    const store = createTestStore({ dataRoot });
    const firstWorkspace = await store.createWorkspace('First canonical workspace');
    const firstThread = await store.createThread(firstWorkspace.id, 'First canonical thread');
    const firstTurn = await store.createTurn(
      firstWorkspace.id,
      firstThread.id,
      'Persist the first canonical turn',
      localActor
    );
    const firstItem = await store.createItem({
      id: testEntityId('it', `it_${firstTurn.id}`),
      owner: { kind: 'workspace', workspaceId: firstWorkspace.id },
      threadId: firstThread.id,
      turnId: firstTurn.id,
      type: 'assistant-message',
      status: 'completed',
      text: 'Initial canonical item text.',
      createdAt: firstTurn.startedAt ?? timestamp,
      completedAt: firstTurn.startedAt ?? timestamp,
    });
    const updatedFirstItem = await store.updateItem(firstItem.id, {
      text: 'Latest canonical item text.',
    });
    const secondWorkspace = await store.createWorkspace('Second canonical workspace');
    const secondThread = await store.createThread(secondWorkspace.id, 'Second canonical thread');
    const secondTurn = await store.createTurn(
      secondWorkspace.id,
      secondThread.id,
      'Persist the second canonical turn',
      localActor
    );
    const secondItem = await store.createItem({
      id: testEntityId('it', `it_${secondTurn.id}`),
      owner: { kind: 'workspace', workspaceId: secondWorkspace.id },
      threadId: secondThread.id,
      turnId: secondTurn.id,
      type: 'user-message',
      actor: localActor,
      status: 'completed',
      text: 'Second workspace item.',
      createdAt: secondTurn.startedAt ?? timestamp,
      completedAt: secondTurn.startedAt ?? timestamp,
    });
    const firstWorkspaceRoot = join(dataRoot, 'workspaces', firstWorkspace.id);
    const firstItemsPath = join(
      firstWorkspaceRoot,
      'threads',
      firstThread.id,
      'turns',
      firstTurn.id,
      'items.jsonl'
    );
    mkdirSync(dirname(firstItemsPath), { recursive: true });
    writeFileSync(firstItemsPath, `${JSON.stringify(writeRetainedV1(firstItem))}\n`);
    expect(nativeEntries(dataRoot, firstWorkspace.id, firstTurn.id, 'item')).toEqual([
      writeRetainedV1(firstItem),
      writeRetainedV1(updatedFirstItem),
    ]);
    const restarted = new FsStore({ dataRoot });

    expect(restarted.getWorkspace(firstWorkspace.id)).toEqual(
      store.getWorkspace(firstWorkspace.id)
    );
    expect(restarted.getThread(firstWorkspace.id, firstThread.id)).toEqual(
      store.getThread(firstWorkspace.id, firstThread.id)
    );
    expect(restarted.getTurn(firstWorkspace.id, firstThread.id, firstTurn.id)).toEqual(
      store.getTurn(firstWorkspace.id, firstThread.id, firstTurn.id)
    );
    expect(restarted.listThreadItems(firstWorkspace.id, firstThread.id)).toEqual([
      updatedFirstItem,
    ]);
    expect(restarted.getWorkspace(secondWorkspace.id)).toEqual(
      store.getWorkspace(secondWorkspace.id)
    );
    expect(restarted.getThread(secondWorkspace.id, secondThread.id)).toEqual(
      store.getThread(secondWorkspace.id, secondThread.id)
    );
    expect(restarted.getTurn(secondWorkspace.id, secondThread.id, secondTurn.id)).toEqual(
      store.getTurn(secondWorkspace.id, secondThread.id, secondTurn.id)
    );
    expect(restarted.listThreadItems(secondWorkspace.id, secondThread.id)).toEqual([secondItem]);
  });

  it('does not create workspace-wide store snapshots during normal persistence', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-canonical-persist-'));
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace('Canonical persistence workspace');
    const thread = await store.createThread(workspace.id, 'Canonical persistence thread');
    const turn = await store.createTurn(
      workspace.id,
      thread.id,
      'Persist canonical records only',
      localActor
    );

    await store.createItem({
      id: testEntityId('it', `it_${turn.id}`),
      owner: { kind: 'workspace', workspaceId: workspace.id },
      threadId: thread.id,
      turnId: turn.id,
      type: 'user-message',
      actor: localActor,
      status: 'completed',
      text: 'Canonical persistence only.',
      createdAt: turn.startedAt ?? timestamp,
      completedAt: turn.startedAt ?? timestamp,
    });

    expect(
      store
        .listWorkspaces()
        .some((persistedWorkspace) =>
          existsSync(join(dataRoot, 'workspaces', persistedWorkspace.id, 'store.json'))
        )
    ).toBe(false);
  });

  it('appends immutable item revisions in native canonical order', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-item-log-'));
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace('Append-only item workspace');
    const thread = await store.createThread(workspace.id, 'Append-only item thread');
    const turn = await store.createTurn(
      workspace.id,
      thread.id,
      'Append item revisions',
      localActor
    );
    const item = await store.createItem({
      id: testEntityId('it', `it_${turn.id}`),
      owner: { kind: 'workspace', workspaceId: workspace.id },
      threadId: thread.id,
      turnId: turn.id,
      type: 'assistant-message',
      status: 'in_progress',
      text: 'Initial item revision.',
      createdAt: turn.startedAt ?? timestamp,
      completedAt: null,
    });
    const initialRows = workspaceSql(dataRoot, workspace.id, (db) =>
      db
        .prepare(
          "SELECT * FROM control_product_entries WHERE kind='item' AND turn_id=? ORDER BY sequence"
        )
        .all(turn.id)
    );
    const updatedItem = await store.updateItem(item.id, {
      status: 'completed',
      text: 'Completed item revision.',
      completedAt: item.createdAt,
    });
    const appendedRows = workspaceSql(dataRoot, workspace.id, (db) =>
      db
        .prepare(
          "SELECT * FROM control_product_entries WHERE kind='item' AND turn_id=? ORDER BY sequence"
        )
        .all(turn.id)
    );
    expect(initialRows.map((row) => (row as Record<string, unknown>).is_current)).toEqual([1]);
    expect(appendedRows.slice(0, initialRows.length)).toEqual(
      initialRows.map((row) => ({ ...(row as Record<string, unknown>), is_current: 0 }))
    );
    expect((appendedRows.at(-1) as Record<string, unknown>).is_current).toBe(1);
    expect(appendedRows).toHaveLength(initialRows.length + 1);
    expect(nativeEntries(dataRoot, workspace.id, turn.id, 'item')).toEqual([
      writeRetainedV1(item),
      writeRetainedV1(updatedItem),
    ]);
    const turnRecord = metadata(dataRoot, workspace.id, 'control_turns', turn.id);
    expect(turnRecord.items).toEqual([]);
    expect(JSON.stringify(turnRecord)).not.toContain(updatedItem.text);
    expect(new FsStore({ dataRoot }).listThreadItems(workspace.id, thread.id)).toEqual([
      updatedItem,
    ]);
  });

  it('reloads canonical workspace records and event logs without store.json', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-reload-'));
    const workspaceTimestamp = new Date().toISOString();
    const workspace = WorkspaceRecordSchema.parse({
      id: allocateEntityId('ws'),
      name: 'Reload Workspace',
      kind: 'general',
      status: 'active',
      counts: { threadCount: 0, artifactCount: 0, knowledgeEntryCount: 0 },
      createdAt: workspaceTimestamp,
      updatedAt: workspaceTimestamp,
    });
    const knowledge = knowledgePageFixture(
      {
        id: 'reload-context',
        title: 'Reload context',
        content: 'Snapshot reload should preserve this canonical page.',
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      { kind: 'workspace', workspaceId: workspace.id }
    );
    const store = createTestStore({ dataRoot });
    await store.importWorkspaceSnapshot({
      workspace,
      knowledge: [knowledge],
      threads: [],
      turns: [],
      itemRevisions: [],
      artifacts: [],
      agentSessions: [],
      turnEvents: [],
      ...notebookImportFixture({ workspaceId: workspace.id, knowledge: [knowledge] }),
    });
    const thread = await store.createThread(workspace.id, 'Reload thread');
    const turn = await store.createTurn(
      workspace.id,
      thread.id,
      'Persist the whole turn',
      localActor
    );
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    onTestFinished(() => coreDb.sqlite.close());
    recordWorkspaceOwnerMembership({
      coreDb,
      workspaceId: workspace.id,
      ownerUserId: localActor.id,
    });
    const knowledgeSourceContent = 'Reload source material.';
    const knowledgeSource = await captureWorkspaceSourceFixture({
      dataRoot,
      store,
      coreDb,
      userId: localActor.id,
      source: {
        id: testEntityId('ks', `ks_${turn.id}`),
        workspaceId: workspace.id,
        kind: 'upload',
        title: 'Reload source',
        uri: null,
        contentDigest: artifactDigest(knowledgeSourceContent),
        originatingThreadId: thread.id,
        originatingTurnId: turn.id,
        originatingFileId: `file_${turn.id}`,
        capturedAt: turn.startedAt ?? new Date().toISOString(),
        createdAt: turn.startedAt ?? new Date().toISOString(),
        updatedAt: turn.startedAt ?? new Date().toISOString(),
      },
      content: knowledgeSourceContent,
    });
    const userItem = await store.createItem({
      id: testEntityId('it', `it_user_${turn.id}`),
      owner: { kind: 'workspace', workspaceId: workspace.id },
      threadId: thread.id,
      turnId: turn.id,
      type: 'user-message',
      actor: localActor,
      status: 'completed',
      text: 'Persist the whole turn',
      createdAt: turn.startedAt ?? new Date().toISOString(),
      completedAt: turn.startedAt ?? new Date().toISOString(),
    });
    await store.createItem({
      id: testEntityId('it', `it_assistant_${turn.id}`),
      owner: { kind: 'workspace', workspaceId: workspace.id },
      threadId: thread.id,
      turnId: turn.id,
      type: 'assistant-message',
      status: 'completed',
      text: 'The turn was persisted.',
      createdAt: userItem.createdAt,
      completedAt: userItem.completedAt,
    });
    const approval = store.createApproval({
      id: `ap_${turn.id}`,
      workspaceId: workspace.id,
      threadId: thread.id,
      turnId: turn.id,
      kind: 'permission',
      status: 'pending',
      title: 'Approve reload',
      description: 'Approval survives canonical reload.',
      createdAt: userItem.createdAt,
      resolvedAt: null,
    });
    const approvalRequestItem = await store.createItem({
      id: testEntityId('it', `it_approval_request_${turn.id}`),
      owner: { kind: 'workspace', workspaceId: workspace.id },
      threadId: thread.id,
      turnId: turn.id,
      type: 'approval-request',
      status: 'completed',
      approvalRequestId: approval.id,
      title: approval.title,
      description: approval.description,
      kind: approval.kind,
      createdAt: userItem.createdAt,
      completedAt: userItem.completedAt,
    });
    const approvalDecisionItem = await store.createItem({
      id: testEntityId('it', `it_approval_decision_${turn.id}`),
      owner: { kind: 'workspace', workspaceId: workspace.id },
      threadId: thread.id,
      turnId: turn.id,
      type: 'approval-decision',
      actor: localActor,
      causationId: approvalRequestItem.id,
      status: 'completed',
      approvalRequestId: approval.id,
      decision: 'granted',
      decidedAt: userItem.createdAt,
      createdAt: userItem.createdAt,
      completedAt: userItem.completedAt,
    });
    store.updateApproval(approval.id, {
      status: 'granted',
      resolvedAt: approvalDecisionItem.completedAt,
    });
    const agentSession = await store.createAgentSession({
      id: testEntityId('as', `session_${thread.id}`),
      agentId: 'agent_codex_host',
      workspaceId: workspace.id,
      threadId: thread.id,
      status: 'busy',
      message: null,
      createdAt: userItem.createdAt,
      updatedAt: userItem.createdAt,
    });
    const artifactBody = '# Canonical artifact body\n\nOnly the content file owns these bytes.';
    const artifact = await store.createArtifact({
      id: testEntityId('ar', `ar_${turn.id}`),
      workspaceId: workspace.id,
      threadId: thread.id,
      turnId: turn.id,
      kind: 'summary',
      title: 'Reload artifact',
      status: 'ready',
      summary: 'Artifact survives canonical reload.',
      version: 1,
      content: { format: 'markdown', body: artifactBody },
      ...turnOutputArtifactProof(
        thread.id,
        turn.id,
        'artifact-create-canonical-reload',
        artifactBody
      ),
      createdAt: userItem.createdAt,
      updatedAt: userItem.createdAt,
    });
    const workspaceRoot = join(dataRoot, 'workspaces', workspace.id);
    const artifactMetadataPath = join(workspaceRoot, 'artifacts', artifact.id, 'artifact.json');
    const artifactContentPath = join(
      workspaceRoot,
      'artifacts',
      artifact.id,
      'files',
      'content.md'
    );
    const agentSessionEvent = store.emitTurnEvent(
      turn.id,
      await store.persistTurnEvent(turn.id, {
        event: 'agent.session.updated',
        workspaceId: workspace.id,
        threadId: thread.id,
        turnId: turn.id,
        data: { type: 'agent-session-updated', agentSession },
      })
    );
    const initialEventLog = nativeEntries(dataRoot, workspace.id, turn.id, 'event');
    const artifactEvent = store.emitTurnEvent(
      turn.id,
      await store.persistTurnEvent(turn.id, {
        event: 'artifact.created',
        workspaceId: workspace.id,
        threadId: thread.id,
        turnId: turn.id,
        data: { type: 'artifact-created', artifact },
      })
    );
    const completedTurn = await store.updateTurn(turn.id, {
      status: 'completed',
      completedAt: userItem.completedAt,
    });
    const persistedThread = store.getThread(workspace.id, thread.id);
    const forbiddenLegacyStorePaths = store
      .listWorkspaces()
      .map((persistedWorkspace) =>
        join(dataRoot, 'workspaces', persistedWorkspace.id, 'store.json')
      );
    const artifactMetadata = JSON.parse(readFileSync(artifactMetadataPath, 'utf8')) as Record<
      string,
      unknown
    >;
    const finalEventLog = nativeEntries(dataRoot, workspace.id, turn.id, 'event');

    expect.soft(artifactMetadata).toEqual(
      writeRetainedV1({
        ...artifact,
        content: { format: artifact.content.format },
      })
    );
    expect.soft(JSON.stringify(artifactMetadata)).not.toContain(artifact.content.body);
    expect.soft(readFileSync(artifactContentPath, 'utf8')).toBe(artifact.content.body);
    expect.soft(initialEventLog).toEqual([writeRetainedV1(agentSessionEvent)]);
    expect.soft(finalEventLog).toEqual([
      ...initialEventLog,
      writeRetainedV1(artifactEvent),
      expect.objectContaining({
        event: 'turn.completed',
        turnId: turn.id,
        data: expect.objectContaining({ type: 'turn-completed' }),
      }),
    ]);

    expect(forbiddenLegacyStorePaths.some((path) => existsSync(path))).toBe(false);

    const restarted = new FsStore({ dataRoot });

    expect(restarted.getWorkspace(workspace.id)).toEqual(store.getWorkspace(workspace.id));
    expect(restarted.getWorkspaceResources(workspace.id).knowledge).toContainEqual(knowledge);
    expect(restarted.getKnowledgeSource(workspace.id, knowledgeSource.id)).toEqual(knowledgeSource);
    expect(
      await readWorkspaceSourceFixture({
        dataRoot,
        coreDb,
        store: restarted,
        userId: localActor.id,
        workspaceId: workspace.id,
        sourceId: knowledgeSource.id,
      })
    ).toEqual({ status: 'ok', value: knowledgeSourceContent });
    expect(restarted.getThread(workspace.id, thread.id)).toEqual(persistedThread);
    expect(restarted.getTurn(workspace.id, thread.id, turn.id)).toEqual(completedTurn);
    expect(restarted.listThreadItems(workspace.id, thread.id)).toEqual(completedTurn.items);
    expect(() => restarted.getApproval(approval.id)).toThrow(
      `Approval request not found: ${approval.id}`
    );
    expect(restarted.getAgentSession(agentSession.id)).toEqual(agentSession);
    expect(restarted.getArtifact(workspace.id, artifact.id)).toEqual(artifact);
    expect(restarted.getTurnEvents(turn.id).map((event) => writeRetainedV1(event))).toEqual(
      finalEventLog
    );
  });

  it('reloads only the last one hundred appended turn events', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-event-window-'));
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace('Event window workspace');
    const thread = await store.createThread(workspace.id, 'Event window thread');
    const turn = await store.createTurn(
      workspace.id,
      thread.id,
      'Append bounded replay events',
      localActor
    );

    for (let index = 0; index < 105; index += 1) {
      store.emitTurnEvent(
        turn.id,
        await store.persistTurnEvent(turn.id, {
          event: 'turn.started',
          workspaceId: workspace.id,
          threadId: thread.id,
          turnId: turn.id,
          data: { type: 'turn-started', turnId: turn.id, status: 'running' },
        })
      );
    }

    const restarted = new FsStore({ dataRoot });
    const events = restarted.getTurnEvents(turn.id);

    expect(events).toHaveLength(100);
    expect(events[0]?.sequence).toBe(6);
    expect(events.at(-1)?.sequence).toBe(105);
  });

  it('exposes no retired direct Knowledge writers and preserves the published notebook', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-knowledge-writer-'));
    const store = createTestStore({ dataRoot });
    const input = workspaceImportPayload(testEntityId('ws', 'knowledge-writer-boundary'));
    const workspace = await store.importWorkspaceSnapshot(input);
    const notebook = readTestWorkspaceNotebookSelection(dataRoot, workspace.id).notebook;
    const revision = readTestWorkspaceNotebookSelection(dataRoot, workspace.id).head.notebookCommit;
    const retained = notebook.readRevision(revision);
    expect(store).not.toHaveProperty('createKnowledgePage');
    expect(store).not.toHaveProperty('updateKnowledgeEntry');
    expect(store).not.toHaveProperty('deleteKnowledgeEntry');
    expect(readTestWorkspaceNotebookSelection(dataRoot, workspace.id).head.notebookCommit).toBe(
      revision
    );
    expect(notebook.readRevision(revision)).toEqual(retained);
    expect(new FsStore({ dataRoot }).getWorkspaceResources(workspace.id).knowledge).toEqual(
      input.knowledge
    );
  });

  it('preserves a workspace-authored knowledge schema during unrelated persistence', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-custom-schema-'));
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace('Custom schema workspace');
    const schemaPath = join(
      dataRoot,
      'workspaces',
      workspace.id,
      'knowledge',
      'schema',
      'workspace-schema.yaml'
    );
    const customSchema = 'schema_version: "custom-test"\nallowed_types: ["KnowledgePage"]\n';

    writeFileSync(schemaPath, customSchema);
    await store.createThread(workspace.id, 'Unrelated persistence');

    expect(readFileSync(schemaPath, 'utf8')).toBe(customSchema);
  });

  it('rejects path-bearing canonical record ids before they escape their family root', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-path-id-'));
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace('Safe path workspace');
    const thread = await store.createThread(workspace.id, 'Safe path thread');
    const turn = await store.createTurn(
      workspace.id,
      thread.id,
      'Reject unsafe artifact id',
      localActor
    );
    const artifactBody = 'Must not escape.';
    const escapedPath = join(dataRoot, 'workspaces', workspace.id, 'escaped_artifact');
    const beforeItems = structuredClone(store.listThreadItems(workspace.id, thread.id));

    expect(() =>
      store.createArtifact({
        id: '../../escaped_artifact',
        workspaceId: workspace.id,
        threadId: thread.id,
        turnId: turn.id,
        kind: 'summary',
        title: 'Unsafe artifact',
        status: 'ready',
        summary: null,
        version: 1,
        content: { format: 'text', body: artifactBody },
        ...turnOutputArtifactProof(
          thread.id,
          turn.id,
          'artifact-create-unsafe-path-fixture',
          artifactBody
        ),
        createdAt: turn.startedAt ?? timestamp,
        updatedAt: turn.startedAt ?? timestamp,
      })
    ).toThrowError(
      expect.objectContaining({
        name: 'ArtifactAuthorityError',
        code: 'invalid_request',
        status: 400,
      })
    );
    expect(existsSync(escapedPath)).toBe(false);
    expect(store.listArtifacts(workspace.id)).toEqual([]);
    expect(store.listThreadItems(workspace.id, thread.id)).toEqual(beforeItems);
  });

  it('rejects symbolic links for canonical artifact bodies and source originals', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-canonical-symlink-'));
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace('Canonical symlink workspace');
    const thread = await store.createThread(workspace.id, 'Canonical symlink thread');
    const turn = await store.createTurn(
      workspace.id,
      thread.id,
      'Reject canonical symlinks',
      localActor
    );
    const artifactBody = 'Canonical artifact body.';
    const artifact = await store.createArtifact({
      id: testEntityId('ar', `ar_${turn.id}`),
      workspaceId: workspace.id,
      threadId: thread.id,
      turnId: turn.id,
      kind: 'summary',
      title: 'Canonical artifact',
      status: 'ready',
      summary: null,
      version: 1,
      content: { format: 'text', body: artifactBody },
      ...turnOutputArtifactProof(
        thread.id,
        turn.id,
        'artifact-create-before-symlink-corruption',
        artifactBody
      ),
      createdAt: turn.startedAt ?? timestamp,
      updatedAt: turn.startedAt ?? timestamp,
    });
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    onTestFinished(() => coreDb.sqlite.close());
    recordWorkspaceOwnerMembership({
      coreDb,
      workspaceId: workspace.id,
      ownerUserId: localActor.id,
    });
    const source = await captureWorkspaceSourceFixture({
      dataRoot,
      store,
      coreDb,
      userId: localActor.id,
      source: {
        id: testEntityId('ks', `ks_${turn.id}`),
        workspaceId: workspace.id,
        kind: 'upload',
        title: 'Canonical source',
        uri: null,
        contentDigest: artifactDigest('Canonical source material.'),
        originatingThreadId: thread.id,
        originatingTurnId: turn.id,
        originatingFileId: null,
        capturedAt: turn.startedAt ?? timestamp,
        createdAt: turn.startedAt ?? timestamp,
        updatedAt: turn.startedAt ?? timestamp,
      },
      content: 'Canonical source material.',
    });
    const workspaceRoot = join(dataRoot, 'workspaces', workspace.id);
    const outsidePath = join(dataRoot, 'outside-canonical-content.txt');
    const artifactBodyPath = join(workspaceRoot, 'artifacts', artifact.id, 'files', 'content.txt');
    const sourceMaterialPath = join(
      workspaceRoot,
      'knowledge',
      'raw',
      'sources',
      source.id,
      'original'
    );

    writeFileSync(outsidePath, 'Outside canonical content.');
    rmSync(artifactBodyPath);
    symlinkSync(outsidePath, artifactBodyPath);
    expect(() => ensureLayout(dataRoot)).toThrow(/symbolic link|regular file/);
    await expectScopedReloadRefusal(dataRoot, [workspace.id]);
    expect(readlinkSync(artifactBodyPath)).toBe(outsidePath);
    expect(readFileSync(outsidePath, 'utf8')).toBe('Outside canonical content.');

    rmSync(artifactBodyPath);
    writeFileSync(artifactBodyPath, artifact.content.body);
    rmSync(sourceMaterialPath);
    symlinkSync(outsidePath, sourceMaterialPath);
    const refused = await readWorkspaceSourceFixture({
      dataRoot,
      coreDb,
      store,
      userId: localActor.id,
      workspaceId: workspace.id,
      sourceId: source.id,
    });
    expect(refused.status).not.toBe('ok');
    expect(JSON.stringify(refused)).not.toContain('Outside canonical content.');
    expect(readFileSync(outsidePath, 'utf8')).toBe('Outside canonical content.');
  });

  it('repairs a pending approval gate from its canonical request item', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-approval-request-recovery-'));
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace('Approval request recovery workspace');
    const thread = await store.createThread(workspace.id, 'Approval request recovery thread');
    const turn = await store.createTurn(
      workspace.id,
      thread.id,
      'Recover the pending approval gate',
      localActor
    );
    const approval = store.createApproval({
      id: `ap_${turn.id}`,
      workspaceId: workspace.id,
      threadId: thread.id,
      turnId: turn.id,
      kind: 'permission',
      status: 'pending',
      title: 'Recover approval request',
      description: 'The request item must recover its turn projection.',
      createdAt: turn.startedAt ?? timestamp,
      resolvedAt: null,
    });
    const requestItem = await store.createItem({
      id: testEntityId('it', `it_approval_request_${turn.id}`),
      owner: { kind: 'workspace', workspaceId: workspace.id },
      threadId: thread.id,
      turnId: turn.id,
      type: 'approval-request',
      status: 'in_progress',
      approvalRequestId: approval.id,
      title: approval.title,
      description: approval.description,
      kind: approval.kind,
      createdAt: approval.createdAt,
      completedAt: null,
    });

    const restarted = new FsStore({ dataRoot });
    const recoveredTurn = restarted.getTurn(workspace.id, thread.id, turn.id);

    expect(() => restarted.getApproval(approval.id)).toThrow(
      `Approval request not found: ${approval.id}`
    );
    expect(recoveredTurn.status).toBe('running');
    expect(recoveredTurn.items.map((item) => item.id)).toContain(requestItem.id);
    expect(metadata(dataRoot, workspace.id, 'control_turns', turn.id)).toMatchObject({
      status: 'running',
    });
  });

  it('clears a stale approval gate from its canonical decision item', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-approval-decision-recovery-'));
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace('Approval decision recovery workspace');
    const thread = await store.createThread(workspace.id, 'Approval decision recovery thread');
    const turn = await store.createTurn(
      workspace.id,
      thread.id,
      'Recover the approval decision',
      localActor
    );
    const approval = store.createApproval({
      id: `ap_${turn.id}`,
      workspaceId: workspace.id,
      threadId: thread.id,
      turnId: turn.id,
      kind: 'permission',
      status: 'pending',
      title: 'Recover approval decision',
      description: 'The decision item must clear its stale turn gate.',
      createdAt: turn.startedAt ?? timestamp,
      resolvedAt: null,
    });
    const requestItem = await store.createItem({
      id: testEntityId('it', `it_approval_request_${turn.id}`),
      owner: { kind: 'workspace', workspaceId: workspace.id },
      threadId: thread.id,
      turnId: turn.id,
      type: 'approval-request',
      status: 'completed',
      approvalRequestId: approval.id,
      title: approval.title,
      description: approval.description,
      kind: approval.kind,
      createdAt: approval.createdAt,
      completedAt: approval.createdAt,
    });

    await store.createItem({
      id: testEntityId('it', `it_approval_decision_${turn.id}`),
      owner: { kind: 'workspace', workspaceId: workspace.id },
      threadId: thread.id,
      turnId: turn.id,
      type: 'approval-decision',
      actor: localActor,
      causationId: requestItem.id,
      status: 'completed',
      approvalRequestId: approval.id,
      decision: 'granted',
      decidedAt: approval.createdAt,
      createdAt: approval.createdAt,
      completedAt: approval.createdAt,
    });

    const restarted = new FsStore({ dataRoot });

    expect(() => restarted.getApproval(approval.id)).toThrow(
      `Approval request not found: ${approval.id}`
    );
    expect(restarted.getTurn(workspace.id, thread.id, turn.id)).toMatchObject({
      status: 'running',
    });
  });

  it('rejects an approval gate without a canonical request item', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-orphan-approval-gate-'));
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace('Orphan approval gate workspace');
    const thread = await store.createThread(workspace.id, 'Orphan approval gate thread');
    const turn = await store.createTurn(
      workspace.id,
      thread.id,
      'Reject an orphan approval gate',
      localActor
    );

    const restarted = new FsStore({ dataRoot });

    expect(restarted.getTurn(workspace.id, thread.id, turn.id).status).toBe('running');
    expect(() => restarted.getApproval(`ap_${turn.id}`)).toThrow(
      `Approval request not found: ap_${turn.id}`
    );
  });

  it.each(['failed', 'interrupted', 'completed'] as const)(
    'durably denies a pending approval on a %s turn at boot',
    async (terminalStatus) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-terminal-approval-request-'));
      const store = createTestStore({ dataRoot });
      const workspace = await store.createWorkspace('Terminal approval request workspace');
      const thread = await store.createThread(workspace.id, 'Terminal approval request thread');
      const turn = await store.createTurn(
        workspace.id,
        thread.id,
        'Close terminal approval recovery',
        localActor
      );
      const approvalId = `ap_${turn.id}`;

      await store.createItem({
        id: testEntityId('it', `it_approval_request_${turn.id}`),
        owner: { kind: 'workspace', workspaceId: workspace.id },
        threadId: thread.id,
        turnId: turn.id,
        type: 'approval-request',
        status: 'in_progress',
        approvalRequestId: approvalId,
        title: 'Unresolved terminal approval',
        description: 'A terminal turn must not be reopened.',
        kind: 'permission',
        createdAt: turn.startedAt ?? timestamp,
        completedAt: null,
      });
      await store.updateTurn(turn.id, {
        status: terminalStatus,
        completedAt: turn.startedAt ?? timestamp,
        error:
          terminalStatus === 'failed'
            ? { code: 'interrupted', message: 'The turn failed before recovery.' }
            : null,
      });

      const restarted = new FsStore({ dataRoot });
      const recovered = restarted.getTurn(workspace.id, thread.id, turn.id);
      const decision = recovered.items.find((item) => item.type === 'approval-decision');
      expect(recovered.status).toBe(terminalStatus);
      expect(decision).toBeUndefined();
      expect(() => restarted.getApproval(approvalId)).toThrow(
        `Approval request not found: ${approvalId}`
      );
      const canonicalDenials = () =>
        (
          nativeEntries(dataRoot, workspace.id, turn.id, 'item') as Array<Record<string, unknown>>
        ).filter(
          (item) => item.type === 'approval-decision' && item.approvalRequestId === approvalId
        );
      expect(canonicalDenials()).toEqual([]);
      expect(new FsStore({ dataRoot }).getTurn(workspace.id, thread.id, turn.id).items).toEqual(
        recovered.items
      );
      expect(canonicalDenials()).toEqual([]);
    }
  );

  it('ignores partial disposable item logs but refuses malformed native canonical records', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-truncated-item-log-'));
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace('Truncated item log workspace');
    const thread = await store.createThread(workspace.id, 'Truncated item log thread');
    const turn = await store.createTurn(
      workspace.id,
      thread.id,
      'Repair the final item fragment',
      localActor
    );
    const item = await store.createItem({
      id: testEntityId('it', `it_${turn.id}`),
      owner: { kind: 'workspace', workspaceId: workspace.id },
      threadId: thread.id,
      turnId: turn.id,
      type: 'assistant-message',
      status: 'in_progress',
      text: 'Valid item revision.',
      createdAt: turn.startedAt ?? timestamp,
      completedAt: null,
    });
    const itemsPath = join(
      dataRoot,
      'workspaces',
      workspace.id,
      'threads',
      thread.id,
      'turns',
      turn.id,
      'items.jsonl'
    );
    mkdirSync(dirname(itemsPath), { recursive: true });
    for (const projection of ['{"id":"truncated', '{"id":"broken"\n', 'not-json']) {
      writeFileSync(itemsPath, projection);
      expect(new FsStore({ dataRoot }).listThreadItems(workspace.id, thread.id)).toEqual([item]);
      expect(readFileSync(itemsPath, 'utf8')).toBe(projection);
      expect(nativeEntries(dataRoot, workspace.id, turn.id, 'item')).toEqual([
        writeRetainedV1(item),
      ]);
    }
    await replaceEntry(dataRoot, workspace.id, turn.id, 'item', 1, { id: item.id });
    await expectScopedReloadRefusal(dataRoot, [workspace.id]);
  });

  it('appends native revisions independently of a stale final JSONL projection', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-item-log-newline-'));
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace('Item log newline workspace');
    const thread = await store.createThread(workspace.id, 'Item log newline thread');
    const turn = await store.createTurn(
      workspace.id,
      thread.id,
      'Normalize the final item row',
      localActor
    );
    const item = await store.createItem({
      id: testEntityId('it', `it_${turn.id}`),
      owner: { kind: 'workspace', workspaceId: workspace.id },
      threadId: thread.id,
      turnId: turn.id,
      type: 'assistant-message',
      status: 'in_progress',
      text: 'Valid item revision.',
      createdAt: turn.startedAt ?? timestamp,
      completedAt: null,
    });
    const itemsPath = join(
      dataRoot,
      'workspaces',
      workspace.id,
      'threads',
      thread.id,
      'turns',
      turn.id,
      'items.jsonl'
    );

    mkdirSync(dirname(itemsPath), { recursive: true });
    const staleProjection = JSON.stringify(writeRetainedV1(item));
    writeFileSync(itemsPath, staleProjection);
    const restarted = new FsStore({ dataRoot });
    const updated = await restarted.updateItem(item.id, {
      status: 'completed',
      completedAt: item.createdAt,
    });
    expect(readFileSync(itemsPath, 'utf8')).toBe(staleProjection);
    expect(nativeEntries(dataRoot, workspace.id, turn.id, 'item')).toEqual([
      writeRetainedV1(item),
      writeRetainedV1(updated),
    ]);
    expect(new FsStore({ dataRoot }).listThreadItems(workspace.id, thread.id)).toEqual([updated]);
  });

  it('replays complete native events independently of an incomplete disposable event log', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-truncated-event-log-'));
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace('Truncated event log workspace');
    const thread = await store.createThread(workspace.id, 'Truncated event log thread');
    const turn = await store.createTurn(
      workspace.id,
      thread.id,
      'Repair the final event fragment',
      localActor
    );
    const event = store.emitTurnEvent(
      turn.id,
      await store.persistTurnEvent(turn.id, {
        event: 'turn.started',
        workspaceId: workspace.id,
        threadId: thread.id,
        turnId: turn.id,
        data: { type: 'turn-started', turnId: turn.id, status: 'running' },
      })
    );
    const eventPath = join(
      dataRoot,
      'workspaces',
      workspace.id,
      'threads',
      thread.id,
      'turns',
      turn.id,
      'runtime',
      'events.jsonl'
    );
    mkdirSync(dirname(eventPath), { recursive: true });
    const partial = '{"event":"truncated';
    writeFileSync(eventPath, partial);
    const restarted = new FsStore({ dataRoot });
    expect(restarted.getTurnEvents(turn.id)).toEqual([event]);
    expect(readFileSync(eventPath, 'utf8')).toBe(partial);
    expect(nativeEntries(dataRoot, workspace.id, turn.id, 'event')).toEqual([
      writeRetainedV1(event),
    ]);
  });

  it('rejects canonical writes through an artifact directory link', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-artifact-parent-link-'));
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace('Artifact parent link workspace');
    const thread = await store.createThread(workspace.id, 'Artifact parent link thread');
    const turn = await store.createTurn(
      workspace.id,
      thread.id,
      'Reject the linked artifact root',
      localActor
    );
    const artifactId = testEntityId('ar', `ar_linked_${turn.id}`);
    const artifactBody = 'Must not escape through the linked parent.';
    const outsideRoot = join(dataRoot, 'outside-artifact-root');
    const linkedRoot = join(dataRoot, 'workspaces', workspace.id, 'artifacts', artifactId);

    mkdirSync(outsideRoot);
    symlinkSync(outsideRoot, linkedRoot);
    const artifactRoot = dirname(linkedRoot);
    const before = readdirSync(artifactRoot, { recursive: true }).sort();
    const accept = vi.spyOn(store, 'createItem');
    onTestFinished(() => {
      accept.mockRestore();
    });

    await expect(
      store.createArtifact({
        id: artifactId,
        workspaceId: workspace.id,
        threadId: thread.id,
        turnId: turn.id,
        kind: 'summary',
        title: 'Linked artifact',
        status: 'ready',
        summary: null,
        version: 1,
        content: { format: 'text', body: artifactBody },
        ...turnOutputArtifactProof(
          thread.id,
          turn.id,
          'artifact-create-linked-parent-fixture',
          artifactBody
        ),
        createdAt: turn.startedAt ?? timestamp,
        updatedAt: turn.startedAt ?? timestamp,
      })
    ).rejects.toThrow(/symbolic link/);
    expect(accept).not.toHaveBeenCalled();
    expect(existsSync(join(outsideRoot, 'artifact.json'))).toBe(false);
    expect(existsSync(join(outsideRoot, 'files'))).toBe(false);
    expect(readdirSync(outsideRoot)).toEqual([]);
    expect(readdirSync(artifactRoot, { recursive: true }).sort()).toEqual(before);
    expect(readlinkSync(linkedRoot)).toBe(outsideRoot);
  });

  it('rejects immutable item revision changes on write and reload', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-item-identity-'));
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace('Immutable item workspace');
    const thread = await store.createThread(workspace.id, 'Immutable item thread');
    const turn = await store.createTurn(
      workspace.id,
      thread.id,
      'Protect immutable item identity',
      localActor
    );
    const item = await store.createItem({
      id: testEntityId('it', `it_${turn.id}`),
      owner: { kind: 'workspace', workspaceId: workspace.id },
      threadId: thread.id,
      turnId: turn.id,
      type: 'assistant-message',
      status: 'completed',
      text: 'Immutable item revision.',
      createdAt: turn.startedAt ?? timestamp,
      completedAt: turn.startedAt ?? timestamp,
    });

    await expect(
      store.updateItem(item.id, { createdAt: '2026-07-07T00:00:00.000Z' })
    ).rejects.toThrow(/immutable identity/);
    const updated = await store.updateItem(item.id, { text: 'Second item revision.' });
    await replaceEntry(
      dataRoot,
      workspace.id,
      turn.id,
      'item',
      2,
      writeRetainedV1({ ...updated, type: 'user-message', actor: localActor })
    );
    await expectScopedReloadRefusal(dataRoot, [workspace.id]);
  });

  it('rejects embedded canonical bodies that duplicate append logs or artifact files', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-embedded-canonical-body-'));
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace('Embedded canonical body workspace');
    const thread = await store.createThread(workspace.id, 'Embedded canonical body thread');
    const turn = await store.createTurn(
      workspace.id,
      thread.id,
      'Reject embedded canonical bodies',
      localActor
    );
    const item = await store.createItem({
      id: testEntityId('it', `it_${turn.id}`),
      owner: { kind: 'workspace', workspaceId: workspace.id },
      threadId: thread.id,
      turnId: turn.id,
      type: 'user-message',
      actor: localActor,
      status: 'completed',
      text: 'Canonical item body.',
      createdAt: turn.startedAt ?? timestamp,
      completedAt: turn.startedAt ?? timestamp,
    });
    const artifactBody = 'Canonical artifact body.';
    const artifact = await store.createArtifact({
      id: testEntityId('ar', `ar_${turn.id}`),
      workspaceId: workspace.id,
      threadId: thread.id,
      turnId: turn.id,
      kind: 'summary',
      title: 'Canonical artifact body',
      status: 'ready',
      summary: null,
      version: 1,
      content: { format: 'text', body: artifactBody },
      ...turnOutputArtifactProof(
        thread.id,
        turn.id,
        'artifact-create-before-embedded-body-corruption',
        artifactBody
      ),
      createdAt: turn.startedAt ?? timestamp,
      updatedAt: turn.startedAt ?? timestamp,
    });
    const workspaceRoot = join(dataRoot, 'workspaces', workspace.id);
    const artifactPath = join(workspaceRoot, 'artifacts', artifact.id, 'artifact.json');
    const turnMetadata = metadata(dataRoot, workspace.id, 'control_turns', turn.id);
    const artifactMetadata = JSON.parse(readFileSync(artifactPath, 'utf8')) as Record<
      string,
      unknown
    >;

    await replaceMetadata(dataRoot, workspace.id, 'control_turns', turn.id, {
      ...turnMetadata,
      items: [item],
    });
    await expectScopedReloadRefusal(dataRoot, [workspace.id]);

    await replaceMetadata(dataRoot, workspace.id, 'control_turns', turn.id, turnMetadata);
    writeFileSync(
      artifactPath,
      `${JSON.stringify(
        { ...artifactMetadata, content: { format: 'text', body: 'Duplicated body.' } },
        null,
        2
      )}\n`
    );
    await expectScopedReloadRefusal(dataRoot, [workspace.id]);
  });

  it('rejects turn events whose nested payload crosses canonical lineage', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-event-payload-lineage-'));
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace('Event payload lineage workspace');
    const thread = await store.createThread(workspace.id, 'Event payload lineage thread');
    const turn = await store.createTurn(
      workspace.id,
      thread.id,
      'Reject nested event lineage',
      localActor
    );
    const event = store.emitTurnEvent(
      turn.id,
      await store.persistTurnEvent(turn.id, {
        event: 'turn.started',
        workspaceId: workspace.id,
        threadId: thread.id,
        turnId: turn.id,
        data: { type: 'turn-started', turnId: turn.id, status: 'running' },
      })
    );

    await replaceEntry(
      dataRoot,
      workspace.id,
      turn.id,
      'event',
      1,
      writeRetainedV1({
        ...event,
        data: { ...event.data, turnId: 'tu_00000000-0000-7bf1-990f-799cdaa2a481' },
      })
    );
    await expectScopedReloadRefusal(dataRoot, [workspace.id]);
  });

  it('rejects global ids claimed by records in three workspaces', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-global-collision-'));
    let store = createTestStore({ dataRoot });
    const firstWorkspace = await store.createWorkspace('First collision workspace');
    const firstThread = await store.createThread(firstWorkspace.id, 'First collision thread');
    const secondWorkspace = await store.createWorkspace('Second collision workspace');
    const secondThread = await store.createThread(secondWorkspace.id, 'Second collision thread');
    const thirdWorkspace = await store.createWorkspace('Third collision workspace');
    const thirdThread = await store.createThread(thirdWorkspace.id, 'Third collision thread');
    const workspaces = [firstWorkspace, secondWorkspace, thirdWorkspace];
    store = new FsStore({ dataRoot });
    for (const thread of [firstThread, secondThread, thirdThread])
      expect(recoveredProjection(store, 'threads', thread.id)).toEqual(thread);
    for (const workspace of workspaces)
      expect(recoveredProjection(store, 'workspaces', workspace.id)).toMatchObject({
        id: workspace.id,
      });
    await shutdownControlStoreWorkerClient();
    const source = workspaceSql(dataRoot, firstWorkspace.id, (db) =>
      db.prepare('SELECT * FROM control_threads WHERE id=?').get(firstThread.id)
    ) as Record<string, unknown>;
    for (const workspace of [secondWorkspace, thirdWorkspace]) {
      const duplicateThread = {
        ...JSON.parse(source.record_json as string),
        owner: { kind: 'workspace', workspaceId: workspace.id },
      };
      workspaceSql(dataRoot, workspace.id, (db) =>
        db
          .prepare(
            'INSERT INTO control_threads (id,workspace_id,status,schema_version,revision,record_json) VALUES (?,?,?,?,?,?)'
          )
          .run(
            firstThread.id,
            workspace.id,
            source.status,
            source.schema_version,
            source.revision,
            JSON.stringify(duplicateThread)
          )
      );
    }
    const freeze = getControlStoreWorkerClient().tryFreezeWorkspace(
      dataRoot,
      secondWorkspace.id,
      () => []
    );
    if (freeze.status !== 'frozen') throw new Error('Fixture freeze was refused.');
    onTestFinished(() => freeze.release());
    refuseScope(dataRoot, { scope: 'workspace', id: secondWorkspace.id, check: 'recovery' });
    expect(() => store.reloadRecoveredWorkspace(secondWorkspace.id, freeze)).toThrow();
    for (const workspace of workspaces) {
      expect(() => store.getWorkspace(workspace.id)).toThrow(
        expect.objectContaining({ code: 'recovery_required' })
      );
      expect(recoveredProjection(store, 'workspaces', workspace.id)).toMatchObject({
        id: workspace.id,
      });
    }
    for (const thread of [firstThread, secondThread, thirdThread])
      expect(recoveredProjection(store, 'threads', thread.id)).toEqual(thread);
    await expectScopedReloadRefusal(
      dataRoot,
      workspaces.map(({ id }) => id)
    );
  });

  it('rejects duplicate-current AgentSessions during canonical reload', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-duplicate-current-session-'));
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace('Duplicate current AgentSession workspace');
    const thread = await store.createThread(workspace.id, 'Duplicate current AgentSession thread');
    const current = await store.createAgentSession({
      id: 'as_00000000-0000-73d1-9376-f1617050293b',
      agentId: 'agent_codex_host',
      workspaceId: workspace.id,
      threadId: thread.id,
      status: 'idle',
      message: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    const duplicate = {
      ...current,
      id: 'as_00000000-0000-750a-a946-095b79c29d9c',
      status: 'ready' as const,
    };
    await shutdownControlStoreWorkerClient();
    workspaceSql(dataRoot, workspace.id, (db) => {
      db.exec('DROP INDEX control_agent_sessions_current_thread_idx');
      db.prepare(
        'INSERT INTO control_agent_sessions (id,workspace_id,thread_id,status,schema_version,revision,record_json) VALUES (?,?,?,?,1,1,?)'
      ).run(
        duplicate.id,
        workspace.id,
        thread.id,
        duplicate.status,
        JSON.stringify(writeRetainedV1(duplicate))
      );
    });
    await expectScopedReloadRefusal(dataRoot, [workspace.id]);
  });

  it.each(['fresh', 'after an appended index migration'])(
    'opens a successor after interruption in the Workspace %s',
    async (origin) => {
      const fixture = await interruptedSessionWorkspace();
      const { dataRoot, input, interrupted, turn, artifact } = fixture;
      const { workspaceId, threadId } = input;
      const readSessionRow = () =>
        workspaceSql(dataRoot, workspaceId, (db) =>
          db.prepare('SELECT * FROM control_agent_sessions WHERE id=?').get(interrupted.id)
        );
      const originalRow = readSessionRow();
      const originalArtifact = fixture.store.getArtifactVersion(workspaceId, artifact.id, 1);
      const migration =
        origin === 'fresh' ? undefined : await stageWorkspaceIndexMigration(dataRoot, workspaceId);
      const originalCwd = process.cwd();
      try {
        if (migration) {
          process.chdir(migration.journalRoot);
          await verifyAndMigrateExistingScopedDatabases(dataRoot);
        }
        const store = migration ? createTestStore({ dataRoot }) : fixture.store;
        const successor = await store.createAgentSession({ ...input, id: allocateEntityId('as') });
        expect(store.listThreadAgentSessions(workspaceId, threadId)).toHaveLength(2);
        expect(store.getAgentSession(successor.id)).toEqual(successor);
        expect(store.getAgentSession(interrupted.id)).toEqual(interrupted);
        expect(readSessionRow()).toEqual(originalRow);
        expect(store.getTurn(workspaceId, threadId, turn.id).agentSessionId).toBe(interrupted.id);
        expect(store.getArtifactVersion(workspaceId, artifact.id, 1)).toEqual(originalArtifact);

        if (migration) {
          const oldJournal = join(dataRoot, 'baseline-only-journal');
          mkdirSync(join(oldJournal, 'meta'), { recursive: true });
          writeFileSync(
            join(oldJournal, 'meta', '_journal.json'),
            JSON.stringify({ entries: [migration.baseline] })
          );
          workspaceSql(dataRoot, workspaceId, (db) => {
            expect(listAppliedNativeMigrationIds(db, 'workspace')).toEqual([
              'workspace_0000_baseline',
              `workspace_${workspaceIndexMigration}`,
            ]);
            const upgraded = db.serialize();
            expect(() => applyNativeScopeMigrations(db, 'workspace', oldJournal)).toThrow(
              expect.objectContaining({ code: 'migration_unsupported_workspace' })
            );
            expect(db.serialize()).toEqual(upgraded);
          });
        }
      } finally {
        process.chdir(originalCwd);
      }
    }
  );

  it.each(['before either commit', 'after the first commit'])(
    'admits one concurrent current AgentSession when the second request starts %s',
    async (timing) => {
      const { store, input, interrupted } = await interruptedSessionWorkspace();
      const client = getControlStoreWorkerClient();
      const write = client.products.bind(client);
      const committed = Promise.withResolvers<void>();
      const acknowledge = Promise.withResolvers<void>();
      const holdAcknowledgement =
        timing === 'after the first commit'
          ? vi.spyOn(client, 'products').mockImplementationOnce(async (...args) => {
              await write(...args);
              committed.resolve();
              await acknowledge.promise;
            })
          : undefined;
      const firstId = allocateEntityId('as');
      let firstSettled = false;
      const first = store.createAgentSession({ ...input, id: firstId }).finally(() => {
        firstSettled = true;
      });
      try {
        if (holdAcknowledgement) {
          await Promise.race([committed.promise, first]);
          expect(store.getAgentSession(firstId).status).toBe('created');
          expect(firstSettled).toBe(false);
        }
        const second = store.createAgentSession({
          ...input,
          id: allocateEntityId('as'),
          status: 'ready',
        });
        const both = Promise.allSettled([first, second]);
        acknowledge.resolve();
        const results = await both;
        const winners = results.filter((result) => result.status === 'fulfilled');
        const losers = results.filter((result) => result.status === 'rejected');
        expect(winners).toHaveLength(1);
        expect(losers).toHaveLength(1);
        expect(losers[0]?.reason).toBeInstanceOf(ControlStoreWorkerError);
        expect(losers[0]?.reason).toMatchObject({ code: 'constraint', commit: 'not-committed' });
        const sessions = store.listThreadAgentSessions(input.workspaceId, input.threadId);
        expect(sessions).toHaveLength(2);
        expect(sessions).toEqual(expect.arrayContaining([interrupted, winners[0]!.value]));
      } finally {
        acknowledge.resolve();
        await first.catch(() => undefined);
        holdAcknowledgement?.mockRestore();
      }
    }
  );

  it('rolls back the AgentSession index drop when the appended migration fails', async () => {
    const { dataRoot, input } = await interruptedSessionWorkspace();
    const { folder } = await stageWorkspaceIndexMigration(dataRoot, input.workspaceId);
    workspaceSql(dataRoot, input.workspaceId, (db) => {
      const readIndex = () =>
        db
          .prepare(
            "SELECT sql FROM sqlite_schema WHERE name='control_agent_sessions_current_thread_idx'"
          )
          .get();
      const readSessions = () => db.prepare('SELECT * FROM control_agent_sessions').all();
      const readLedger = () => db.prepare('SELECT * FROM __drizzle_migrations ORDER BY id').all();
      const originalIndex = readIndex();
      const originalSessions = readSessions();
      const originalLedger = readLedger();
      const prepare = db.prepare.bind(db);
      let droppedInsideTransaction = false;
      const fault = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
        if (/^CREATE UNIQUE INDEX `control_agent_sessions_current_thread_idx`/.test(sql.trim())) {
          droppedInsideTransaction = db.inTransaction && readIndex() === undefined;
          throw new Database.SqliteError('Injected index replacement failure.', 'SQLITE_IOERR');
        }
        return prepare(sql);
      });
      try {
        expect(() => applyNativeScopeMigrations(db, 'workspace', folder)).toThrow(
          expect.objectContaining({
            code: 'migration_failed',
            message: expect.stringContaining(
              'migration=workspace_0001_agent_session_current_thread; statement_index=2'
            ),
          })
        );
      } finally {
        fault.mockRestore();
      }

      expect(droppedInsideTransaction).toBe(true);
      expect(db.inTransaction).toBe(false);
      expect(readIndex()).toEqual(originalIndex);
      expect(readSessions()).toEqual(originalSessions);
      expect(readLedger()).toEqual(originalLedger);
    });
  });

  it.each(['Workspace', 'Thread', 'Turn', 'Items', 'Artifact', 'AgentSession'] as const)(
    'rejects canonical stores missing required records (%s)',
    async (missingRecord) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-missing-identity-'));
      const store = createTestStore({ dataRoot });
      const workspace = await store.createWorkspace('Missing identity workspace');
      const thread = await store.createThread(workspace.id, 'Missing identity thread');
      const turn = await store.createTurn(
        workspace.id,
        thread.id,
        'Missing identity turn',
        localActor
      );
      const artifactBody = 'Artifact body.';
      const artifact = await store.createArtifact({
        id: testEntityId('ar', `ar_${turn.id}`),
        workspaceId: workspace.id,
        threadId: thread.id,
        turnId: turn.id,
        kind: 'summary',
        title: 'Missing identity artifact',
        status: 'ready',
        summary: null,
        version: 1,
        content: { format: 'text', body: artifactBody },
        ...turnOutputArtifactProof(
          thread.id,
          turn.id,
          'artifact-create-before-missing-record-corruption',
          artifactBody
        ),
        createdAt: turn.startedAt ?? timestamp,
        updatedAt: turn.startedAt ?? timestamp,
      });
      const session = await store.createAgentSession({
        id: testEntityId('as', `as_${turn.id}`),
        agentId: 'agent_codex_host',
        workspaceId: workspace.id,
        threadId: thread.id,
        status: 'busy',
        message: null,
        createdAt: turn.startedAt ?? timestamp,
        updatedAt: turn.startedAt ?? timestamp,
      });
      await store.updateTurn(turn.id, { agentSessionId: session.id });
      const workspaceRoot = join(dataRoot, 'workspaces', workspace.id);
      await shutdownControlStoreWorkerClient();
      if (missingRecord === 'Artifact') {
        const path = join(workspaceRoot, 'artifacts', artifact.id, 'artifact.json');
        rmSync(path);
        await expectScopedReloadRefusal(dataRoot, [workspace.id]);
        expect(existsSync(path)).toBe(false);
      } else {
        const table = {
          Workspace: 'control_workspaces',
          Thread: 'control_threads',
          Turn: 'control_turns',
          Items: 'control_product_entries',
          AgentSession: 'control_agent_sessions',
        }[missingRecord];
        const id = {
          Workspace: workspace.id,
          Thread: thread.id,
          Turn: turn.id,
          Items: turn.id,
          AgentSession: session.id,
        }[missingRecord];
        const key = missingRecord === 'Items' ? 'turn_id' : 'id';
        workspaceSql(dataRoot, workspace.id, (db) => {
          // Only this stopped corruption fixture bypasses FKs to model missing retained authority.
          const referencedRecord = missingRecord !== 'Items';
          try {
            if (referencedRecord) db.pragma('foreign_keys = OFF');
            db.prepare(`DELETE FROM ${table} WHERE ${key}=?`).run(id);
          } finally {
            if (referencedRecord) db.pragma('foreign_keys = ON');
          }
        });
        await expectScopedReloadRefusal(dataRoot, [workspace.id]);
        expect(
          workspaceSql(dataRoot, workspace.id, (db) =>
            db.prepare(`SELECT count(*) AS count FROM ${table} WHERE ${key}=?`).get(id)
          )
        ).toEqual({ count: 0 });
      }
    }
  );

  it.each([
    ['missing Turn.triggerActor', 'turn', null, 'triggerActor', undefined],
    [
      'invalid Turn.triggerActor',
      'turn',
      null,
      'triggerActor',
      { kind: 'automation', id: 'auto_00000000-0000-754b-a729-32f4e11f10ad' },
    ],
    ['missing user-message actor', 'item', 'user-message', 'actor', undefined],
    [
      'invalid user-message actor',
      'item',
      'user-message',
      'actor',
      { kind: 'automation', id: 'auto_00000000-0000-754b-a729-32f4e11f10ad' },
    ],
    ['missing approval-decision actor', 'item', 'approval-decision', 'actor', undefined],
    [
      'invalid approval-decision actor',
      'item',
      'approval-decision',
      'actor',
      {
        kind: 'automation',
        id: 'auto_00000000-0000-754b-a729-32f4e11f10ad',
        responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
      },
    ],
    [
      'missing user-input-request responsible user',
      'item',
      'user-input-request',
      'responsibleUserId',
      undefined,
    ],
    [
      'mismatched user-input-request responsible user',
      'item',
      'user-input-request',
      'responsibleUserId',
      'usr_00000000-0000-73d4-904a-d4c4b905df7c',
    ],
    ['missing user-input-response actor', 'item', 'user-input-response', 'actor', undefined],
    [
      'invalid user-input-response actor',
      'item',
      'user-input-response',
      'actor',
      {
        kind: 'automation',
        id: 'auto_00000000-0000-754b-a729-32f4e11f10ad',
        responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
      },
    ],
  ] as const)(
    'rejects a canonical Workspace with %s',
    async (_name, recordKind, itemType, field, invalidValue) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-invalid-attribution-'));
      const store = createTestStore({ dataRoot });
      const workspaceId = testEntityId('ws', `ws_attribution_${itemType ?? 'turn'}`);
      const input = workspaceImportPayload(
        workspaceId,
        'th_00000000-0000-7b11-b339-beca8166a3ac',
        'it_00000000-0000-7f81-af06-68845b8e697b'
      );
      await store.importWorkspaceSnapshot(input);
      const turn = input.turns[0]!;

      const record =
        recordKind === 'turn'
          ? metadata(dataRoot, workspaceId, 'control_turns', turn.id)
          : (nativeEntries(dataRoot, workspaceId, turn.id, 'item')[0] as Record<string, unknown>);
      if (recordKind === 'item') {
        record.type = itemType;
        if (itemType === 'approval-decision') {
          Object.assign(record, {
            actor: localActor,
            causationId: 'it_00000000-0000-7f99-9fbd-01c9b2a9c1bf',
            approvalRequestId: 'apr_attribution',
            decision: 'granted',
          });
        } else if (itemType === 'user-input-request') {
          Object.assign(record, {
            responsibleUserId: localActor.id,
            userInputRequestId: 'uir_attribution',
            prompt: 'Provide attributable input.',
            questions: [
              {
                id: 'question_attribution',
                header: 'Attribution',
                question: 'Continue?',
                options: null,
                isOther: true,
                isSecret: false,
              },
            ],
          });
        } else if (itemType === 'user-input-response') {
          Object.assign(record, {
            actor: localActor,
            causationId: 'it_00000000-0000-792e-85bf-b1de19e1a97f',
            userInputRequestId: 'uir_attribution',
            answers: { question_attribution: ['Yes'] },
          });
        }
        if (invalidValue === undefined) {
          delete record[field];
        } else {
          record[field] = invalidValue;
        }
      } else if (invalidValue === undefined) delete record[field];
      else record[field] = invalidValue;
      if (recordKind === 'turn')
        await replaceMetadata(dataRoot, workspaceId, 'control_turns', turn.id, record);
      else await replaceEntry(dataRoot, workspaceId, turn.id, 'item', 1, record);

      await expectScopedReloadRefusal(dataRoot, [workspaceId]);
    }
  );

  it.each([
    ['stale turn items', /Turn items/],
    ['non-contiguous events', /Turn event .* invalid lineage/],
    ['batch duplicate thread', /Duplicate .*thread/i],
    ['null-thread AgentSession', /AgentSession .* invalid lineage/],
    ['orphan turn-bound artifact', /artifact-reference/i],
  ] as const)('rejects imported workspace history with %s', async (violation, expectedError) => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-invalid-import-history-'));
    const store = createTestStore({ dataRoot });
    const workspaceId = testEntityId('ws', `ws_${violation.replaceAll(' ', '_')}`);
    const input = workspaceImportPayload(
      workspaceId,
      testEntityId('th', `th_${violation.replaceAll(' ', '_')}`),
      testEntityId('it', `it_${violation.replaceAll(' ', '_')}`)
    );
    const turn = input.turns[0]!;

    switch (violation) {
      case 'stale turn items':
        input.turns = [{ ...turn, items: [] }];
        break;
      case 'non-contiguous events':
        input.turnEvents = [
          [
            turn.id,
            [
              {
                protocolVersion: PROTOCOL_VERSION,
                event: 'turn.started',
                sequence: 2,
                requestId: null,
                timestamp,
                workspaceId,
                threadId: turn.threadId,
                turnId: turn.id,
                data: { type: 'turn-started', turnId: turn.id, status: 'running' },
              },
            ],
          ],
        ];
        break;
      case 'batch duplicate thread':
        input.threads = [...input.threads, input.threads[0]!];
        break;
      case 'null-thread AgentSession':
        input.agentSessions = [
          {
            id: 'as_00000000-0000-7184-84d7-24a9f8287d62',
            agentId: 'agent_codex_host',
            workspaceId,
            threadId: null,
            status: 'idle',
            message: null,
            sandboxSummary: null,
            configVersion: null,
            environmentPackageSnapshotId: null,
            policySnapshotId: null,
            sessionCompatibilityKey: null,
            stale: false,
            workspaceRoots: [],
            createdAt: timestamp,
            updatedAt: timestamp,
          },
        ];
        break;
      case 'orphan turn-bound artifact': {
        const artifactBody = 'This Artifact has no Item lineage.';
        input.artifacts = [
          {
            id: 'ar_00000000-0000-7de4-82e1-7ffade16c8e2',
            workspaceId,
            threadId: turn.threadId,
            turnId: turn.id,
            kind: 'summary',
            title: 'Orphan imported artifact',
            status: 'ready',
            summary: null,
            version: 1,
            content: { format: 'text', body: artifactBody },
            ...turnOutputArtifactProof(
              turn.threadId,
              turn.id,
              'artifact-create-orphan-import-fixture',
              artifactBody
            ),
            createdAt: timestamp,
            updatedAt: timestamp,
          },
        ];
        break;
      }
    }

    const expected =
      violation === 'null-thread AgentSession'
        ? JSON.stringify(
            [
              {
                expected: 'string',
                code: 'invalid_type',
                path: ['threadId'],
                message: 'Invalid input: expected string, received null',
              },
            ],
            null,
            2
          )
        : expectedError;
    await expect(store.importWorkspaceSnapshot(input)).rejects.toThrow(expected);
  });

  it('preserves imported capture bindings without observations across live reads, restart and eviction', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-import-capture-'));
    const store = createTestStore({ dataRoot });
    const input = workspaceImportPayload('ws_00000000-0000-7bc7-b442-e31e007633c2');
    const turnId = input.turns[0]!.id;
    const binding = { scope: 'task', value: 'on' } as const;
    const turnCaptureCoverage = new Map([[turnId, binding]]);
    await expect(
      store.importWorkspaceSnapshot({
        ...input,
        turnCaptureCoverage: new Map([['missing_turn', binding]]),
      })
    ).rejects.toThrow('Capture coverage references missing imported Turn');
    await expect(
      store.importWorkspaceSnapshot({
        ...input,
        turnCaptureCoverage,
        stageWorkspace: () => {
          throw new Error('staging failed');
        },
      })
    ).rejects.toThrow('staging failed');
    expect(store.getTurnCaptureCoverage(turnId)).toBeNull();
    await store.importWorkspaceSnapshot({ ...input, turnCaptureCoverage });
    expect(store.getTurnCaptureCoverage(turnId)).toEqual(binding);
    expect(new FsStore({ dataRoot }).getTurnCaptureCoverage(turnId)).toEqual(binding);
    store.rollbackImportedWorkspace(input.workspace.id);
    expect(store.getTurnCaptureCoverage(turnId)).toBeNull();
  });

  it('rolls back imported records when persistence fails', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-import-rollback-'));
    const store = createTestStore({ dataRoot });
    const workspaceId = 'ws_00000000-0000-78b7-97e1-b6c5b0981867';
    const threadId = 'th_00000000-0000-7b57-9450-529f9b9cd0a5';
    const workspacePath = join(dataRoot, 'workspaces', workspaceId);

    mkdirSync(join(dataRoot, 'workspaces'), { recursive: true });
    writeFileSync(workspacePath, 'not a directory');

    await expect(
      store.importWorkspaceSnapshot(workspaceImportPayload(workspaceId))
    ).rejects.toThrow();

    expect(() => store.getWorkspace(workspaceId)).toThrow(`Workspace not found: ${workspaceId}`);
    expect(() => store.getWorkspaceResources(workspaceId)).toThrow(
      `Workspace not found: ${workspaceId}`
    );
    expect(() => store.getThread(workspaceId, threadId)).toThrow(`Thread not found: ${threadId}`);
    expect(() => store.listThreadItems(workspaceId, threadId)).toThrow(
      `Thread not found: ${threadId}`
    );
  });

  it('stages imported workspace files before publishing the final workspace root', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-import-staging-'));
    const store = createTestStore({ dataRoot });
    const workspaceId = 'ws_00000000-0000-70fa-aca1-3c0855aeb3ab';
    const stagingPath = join(dataRoot, 'workspaces', '.staging');

    writeFileSync(stagingPath, 'not a directory');

    await expect(
      store.importWorkspaceSnapshot(
        workspaceImportPayload(
          workspaceId,
          'th_00000000-0000-753a-b4e7-471c451bf422',
          'it_00000000-0000-7491-bbe4-7331e38976e9'
        )
      )
    ).rejects.toThrow();

    expect(existsSync(join(dataRoot, 'workspaces', workspaceId))).toBe(false);
    expect(() => store.getWorkspace(workspaceId)).toThrow(`Workspace not found: ${workspaceId}`);
  });

  it('runs imported workspace side effects inside the staging root', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-import-staged-effects-'));
    const store = createTestStore({ dataRoot });
    const workspaceId = 'ws_00000000-0000-7cac-857f-51e7edd615f0';
    const finalRoot = join(dataRoot, 'workspaces', workspaceId);
    let finalRootExistedDuringCallback = true;

    await store.importWorkspaceSnapshot({
      ...workspaceImportPayload(
        workspaceId,
        'th_00000000-0000-74f7-8476-f112f3aace3b',
        'it_00000000-0000-733b-af1a-fd5eb911fda4'
      ),
      stageWorkspace: ({ workspaceRoot }) => {
        finalRootExistedDuringCallback = existsSync(finalRoot);
        writeFileSync(join(workspaceRoot, 'db', 'staged-side-effect.txt'), 'published');
      },
    });

    expect(finalRootExistedDuringCallback).toBe(false);
    expect(readFileSync(join(finalRoot, 'db', 'staged-side-effect.txt'), 'utf8')).toBe('published');
  });

  it('derives approval state immediately after importing canonical history', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-import-approval-state-'));
    const store = createTestStore({ dataRoot });
    const input = workspaceImportPayload(
      'ws_00000000-0000-7082-b8f4-3b87a7a96dac',
      'th_00000000-0000-7a02-86a7-43518e932293',
      'it_00000000-0000-70c4-826e-f85941f17654'
    );
    const turn = input.turns[0]!;
    const approvalItem = ItemSchema.parse({
      id: 'it_00000000-0000-7111-b184-6426d094dd88',
      owner: { kind: 'workspace', workspaceId: input.workspace.id },
      threadId: turn.threadId,
      turnId: turn.id,
      type: 'approval-request',
      status: 'in_progress',
      approvalRequestId: 'apr_imported',
      title: 'Approve imported work',
      description: 'Confirm the imported canonical history.',
      kind: 'permission',
      createdAt: timestamp,
      completedAt: null,
    });

    await store.importWorkspaceSnapshot({
      ...input,
      turns: [
        TurnSchema.parse({
          ...turn,
          items: [...turn.items, approvalItem],
        }),
      ],
      itemRevisions: [...input.itemRevisions, approvalItem],
    });

    expect(store.getTurn(input.workspace.id, turn.threadId, turn.id).status).toBe(turn.status);
    expect(
      store
        .getTurn(input.workspace.id, turn.threadId, turn.id)
        .items.some((item) => item.id === approvalItem.id)
    ).toBe(true);
    expect(() => store.getApproval(approvalItem.approvalRequestId)).toThrow(
      `Approval request not found: ${approvalItem.approvalRequestId}`
    );
  });

  it('discards staged workspace side effects when import staging fails', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-import-staged-effects-fail-'));
    const store = createTestStore({ dataRoot });
    const workspaceId = 'ws_00000000-0000-78b3-a616-54d4ff20d1af';

    await expect(
      store.importWorkspaceSnapshot({
        ...workspaceImportPayload(
          workspaceId,
          'th_00000000-0000-7b04-8425-dda262fc84d5',
          'it_00000000-0000-78ae-a2dc-3edab64ca782'
        ),
        stageWorkspace: ({ workspaceRoot }) => {
          writeFileSync(join(workspaceRoot, 'db', 'staged-side-effect.txt'), 'discarded');
          throw new Error('staged effect failed');
        },
      })
    ).rejects.toThrow('staged effect failed');

    expect(existsSync(join(dataRoot, 'workspaces', workspaceId))).toBe(false);
    expect(() => store.getWorkspace(workspaceId)).toThrow(`Workspace not found: ${workspaceId}`);
  });

  it('cleans orphaned import staging roots during exclusive startup recovery', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-import-staging-cleanup-'));
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace('Staging cleanup workspace');
    const stagingRoot = join(
      dataRoot,
      'workspaces',
      '.staging',
      'ws_00000000-0000-7abd-b275-f889620b6f13'
    );

    mkdirSync(stagingRoot, { recursive: true });
    writeFileSync(join(stagingRoot, 'orphaned-import'), 'discarded');

    const offlineReader = new FsStore({ dataRoot });
    expect(offlineReader.getWorkspace(workspace.id)).toEqual(workspace);
    expect(existsSync(stagingRoot)).toBe(true);

    await shutdownControlStoreWorkerClient();
    discardAbandonedWorkspaceStaging(dataRoot);
    const restarted = new FsStore({ dataRoot });

    expect(restarted.getWorkspace(workspace.id)).toEqual(workspace);
    expect(existsSync(stagingRoot)).toBe(false);
  });

  it('rejects canonical replay events missing protocol versions', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-store-removed-event-version-'));
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace('Removed event protocol version');
    const thread = await store.createThread(workspace.id, 'Replay event thread');
    const turn = await store.createTurn(workspace.id, thread.id, 'Replay event turn', localActor);

    store.emitTurnEvent(
      turn.id,
      await store.persistTurnEvent(turn.id, {
        event: 'turn.started',
        workspaceId: workspace.id,
        threadId: thread.id,
        turnId: turn.id,
        data: { type: 'turn-started', turnId: turn.id, status: 'running' },
      })
    );

    const event = nativeEntries(dataRoot, workspace.id, turn.id, 'event')[0] as Record<
      string,
      unknown
    >;
    delete event.protocolVersion;
    await replaceEntry(dataRoot, workspace.id, turn.id, 'event', 1, event);

    await expectScopedReloadRefusal(dataRoot, [workspace.id]);
  });
});
