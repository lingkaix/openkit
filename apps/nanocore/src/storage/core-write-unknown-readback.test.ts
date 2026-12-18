import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { projectClassifiedRouteError } from '../runtime/nanohost-session-dispatch.js';
import { createDemoStore, DEMO_WORKSPACE_ID as workspaceId } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import type { ControlSqlStatement } from './control-store-worker-protocol.js';
import type { CoreWriteOriginalKey } from './core-write-original-key.js';
import { type CoreWriteEntryObservation, observeCoreWriteEntry } from './core-write-test-points.js';
import { deadlineFromTimeoutMs } from './core-write-time.js';
import { host } from './core-write-witness-host.fixture.js';
import { arm, journal, observe, within } from './core-write-witness-journal.fixture.js';
import { openCoreDb, openWorkspaceReadDb } from './db.js';
import {
  type AdmittedNanoHostTransportStorage,
  NanoHostClassifiedWriteError,
} from './nanohost-transport-owner.js';
import { nativeProductScope } from './workspace-file-records.js';

// Contract: docs/core/fault-tolerance.md (read-back by the original key, W8). A keyed write whose
// commit is possible but unproved is read back once, inside its own deadline, before any answer.

it('a keyed write through the plain entry reads back its original key before it answers unknown', async () => {
  const f = await host();
  const client = getControlStoreWorkerClient();
  const database = `core:${f.core.sqlite.name}`;
  const originalKey: CoreWriteOriginalKey = {
    kind: 'business-key',
    scope: 'vault-reference',
    key: 'unknown-readback-plain-entry',
  };
  const seen: CoreWriteEntryObservation['kind'][] = [];
  const stop = observeCoreWriteEntry((event) => {
    if (event.originalKey?.key === originalKey.key) seen.push(event.kind);
  });
  const kill = arm((seams) =>
    seams.armKillAfterCommitBeforeReply({ databaseKey: database, operation: 'vault', originalKey })
  );
  try {
    const answered = observe(
      client.vault(
        f.core,
        'reference-create',
        {
          referenceId: testEntityId('vault', 'unknown-readback-plain-entry'),
          ownerScope: 'server',
          displayName: 'Unknown readback witness',
          secretKind: 'github-token',
          backendKind: 'encrypted-file',
          backendLocator: 'synthetic-unknown-readback',
        },
        { originalKey, deadline: deadlineFromTimeoutMs(5_000) }
      )
    ).then((result) => ({ result, seen: [...seen] }));
    await within(kill.killed);
    const { result, seen: beforeAnswer } = await within(answered);
    expect(result).toMatchObject({ ok: false, error: { commit: 'unknown' } });
    expect(beforeAnswer.filter((kind) => kind === 'readback')).toHaveLength(1);
  } finally {
    stop();
    kill.disarm();
  }
});

it('the readback spends only the remaining allowance of the write it answers', async () => {
  const f = journal(await host());
  const client = getControlStoreWorkerClient();
  const id = 'unknown-readback-allowance';
  const loss = arm((seams) => seams.armDropReplyKeepWorkerAlive(f.target(id)));
  const read = vi.spyOn(client.reconciler, 'readbackByOriginalKey');
  const { input, options } = f.admission(id, undefined, 400);
  try {
    const { result } = await within(client.coreJournalClassified(f.database, input, options));
    expect(result).toMatchObject({ ok: false, outcome: { outcomeClass: 'unknown' } });
    expect(read).toHaveBeenCalledOnce();
    expect(read.mock.calls[0]![0]).toMatchObject({
      originalKey: f.target(id).originalKey,
      deadline: { deadlineMs: options.deadline.deadlineMs },
    });
  } finally {
    read.mockRestore();
    loss.deliverLateReply();
    loss.disarm();
  }
});

it('a readback that was attempted and failed is final: the route does not read the outcome again', async () => {
  const f = journal(await host());
  const client = getControlStoreWorkerClient();
  const id = 'unknown-readback-failed';
  const loss = arm((seams) => seams.armDropReplyKeepWorkerAlive(f.target(id)));
  const read = vi
    .spyOn(client.reconciler, 'readbackByOriginalKey')
    .mockRejectedValueOnce(new Error('readback rejected'));
  const { input, options } = f.admission(id, undefined, 400);
  try {
    const { result } = await within(client.coreJournalClassified(f.database, input, options));
    if (result.ok) throw new Error('A dropped reply must not answer success.');
    expect(result.outcome.outcomeClass).toBe('unknown');
    expect(read).toHaveBeenCalledOnce();
    const storage = {
      v2: { client, coreOpening: { databaseKey: f.database } },
    } as unknown as AdmittedNanoHostTransportStorage;
    const response = await projectClassifiedRouteError(
      'objects-exchange',
      new NanoHostClassifiedWriteError(result.outcome),
      undefined,
      storage
    );
    expect(response.status).toBe(409);
    expect(read).toHaveBeenCalledOnce();
  } finally {
    read.mockRestore();
    loss.deliverLateReply();
    loss.disarm();
  }
});

async function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'core-write-readback-sql-'));
  const dataRoot = join(root, 'source');
  await createDemoStore({ dataRoot, knowledge: [] });
  const coreDb = openCoreDb(dataRoot);
  const reader = openWorkspaceReadDb(dataRoot, workspaceId);
  onTestFinished(async () => {
    if (reader.sqlite.open) reader.sqlite.close();
    await shutdownControlStoreWorkerClient();
    coreDb.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  });
  const ownerId = ensureLocalUser(coreDb);
  recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: ownerId });
  const client = getControlStoreWorkerClient();
  const scope = nativeProductScope(dataRoot, { kind: 'workspace', workspaceId });
  const database = `workspace:${scope.path}`;
  await client.open({
    database,
    path: scope.path,
    dataRoot,
    create: false,
    initialize: 'workspace',
    productOwner: scope.owner,
    contentMount: scope.contentMount,
  });
  const rows = () =>
    reader.sqlite
      .prepare(
        "SELECT request_id FROM idempotency_requests WHERE command_name = 'witness' ORDER BY rowid"
      )
      .pluck()
      .all();
  return { client, database, rows };
}

function insert(id: string, expectChanges = 1): ControlSqlStatement {
  return {
    mode: 'run',
    sql: "INSERT INTO idempotency_requests (request_key, command_name, request_id, scope_json, input_hash, response_kind, response_id, created_at, expires_at) VALUES (?, 'witness', ?, '{}', 'input', 'thread', 'result', 'created', 'expires')",
    parameters: [id, id],
    expectChanges,
  };
}

it('a keyed SQL write that raises a constraint error classified unknown reads back once inside its deadline and keeps rollback evidence', async () => {
  const f = await workspace();
  await within(
    f.client.write(f.database, [insert('dup')], undefined, {
      originalKey: { kind: 'business-key', scope: 'sql-write', key: 'unknown-readback-sql-seed' },
      deadline: deadlineFromTimeoutMs(5_000),
    })
  );
  const originalKey: CoreWriteOriginalKey = {
    kind: 'business-key',
    scope: 'sql-write',
    key: 'unknown-readback-sql-constraint',
  };
  const deadline = deadlineFromTimeoutMs(5_000);
  const seen: CoreWriteEntryObservation['kind'][] = [];
  const stop = observeCoreWriteEntry((event) => {
    if (event.originalKey?.key === originalKey.key) seen.push(event.kind);
  });
  const read = vi.spyOn(f.client.reconciler, 'readbackByOriginalKey');
  try {
    const result = await within(
      observe(
        f.client.write(f.database, [insert('dup')], undefined, {
          originalKey,
          deadline,
        })
      )
    );
    const beforeAnswer = [...seen];
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'constraint',
        commit: 'not-committed',
        ack: {
          decisionState: 'NOT_COMMITTED',
          productWritten: false,
          auditWritten: false,
        },
        classified: {
          outcomeClass: 'unknown',
          reason: 'unclassified-driver-error',
          productWritten: false,
          auditWritten: false,
          readback: 'proved-not-committed',
        },
      },
    });
    expect(beforeAnswer.filter((kind) => kind === 'readback')).toHaveLength(1);
    expect(read).toHaveBeenCalledOnce();
    expect(read.mock.calls[0]![0]).toMatchObject({
      originalKey,
      deadline: { deadlineMs: deadline.deadlineMs },
    });
    expect(f.rows()).toEqual(['dup']);
  } finally {
    read.mockRestore();
    stop();
  }
});

it('a keyed SQL write that raises a precondition error classified unknown reads back once inside its deadline and keeps rollback evidence', async () => {
  const f = await workspace();
  const originalKey: CoreWriteOriginalKey = {
    kind: 'business-key',
    scope: 'sql-write',
    key: 'unknown-readback-sql-precondition',
  };
  const deadline = deadlineFromTimeoutMs(5_000);
  const seen: CoreWriteEntryObservation['kind'][] = [];
  const stop = observeCoreWriteEntry((event) => {
    if (event.originalKey?.key === originalKey.key) seen.push(event.kind);
  });
  const read = vi.spyOn(f.client.reconciler, 'readbackByOriginalKey');
  try {
    const result = await within(
      observe(
        f.client.write(f.database, [insert('expect-two', 2)], undefined, {
          originalKey,
          deadline,
        })
      )
    );
    const beforeAnswer = [...seen];
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'precondition',
        commit: 'not-committed',
        ack: {
          decisionState: 'NOT_COMMITTED',
          productWritten: false,
          auditWritten: false,
        },
        classified: {
          outcomeClass: 'unknown',
          reason: 'unclassified-driver-error',
          productWritten: false,
          auditWritten: false,
          readback: 'proved-not-committed',
        },
      },
    });
    expect(beforeAnswer.filter((kind) => kind === 'readback')).toHaveLength(1);
    expect(read).toHaveBeenCalledOnce();
    expect(read.mock.calls[0]![0]).toMatchObject({
      originalKey,
      deadline: { deadlineMs: deadline.deadlineMs },
    });
    expect(f.rows()).toEqual([]);
  } finally {
    read.mockRestore();
    stop();
  }
});
