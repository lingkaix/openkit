// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { expect, it, onTestFinished, vi } from 'vitest';
import { requireAdministratorOperation } from '../auth/operation-authorizer.js';
import {
  createLightApp,
  listLightAppSnapshots,
  rollbackLightAppSnapshot,
  updateLightAppSchema,
} from '../generative-kernel/commands.js';
import { FsStore } from '../lib/store.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import {
  createDemoStore,
  DEMO_THREAD_ID,
  DEMO_WORKSPACE_ID as workspaceId,
} from '../test-support/demo-store.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { lightAppDbPath } from './app-db.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import type { ControlSqlStatement } from './control-store-worker-protocol.js';
import type { CommandFinalAck } from './core-write-decision-word.js';
import { deadlineFromTimeoutMs } from './core-write-time.js';
import { arm, observe as outcome, within } from './core-write-witness-journal.fixture.js';
import { verifyDataRootBackupManifest, writeHotDataRootBackup } from './data-root-backup.js';
import { openCoreDb, openWorkspaceReadDb } from './db.js';
import { readDataRootLayoutMarker } from './fs-layout.js';
import type { ControlVaultMainInputMap, ControlVaultResultMap } from './vault-native-codecs.js';
import { createWorkspaceBackup, WORKSPACE_BACKUP_POLICY } from './workspace-backup.js';
import { inspectCapture } from './workspace-capture-protection.js';
import { nativeProductScope } from './workspace-file-records.js';

async function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'core-write-cut-'));
  const dataRoot = join(root, 'source');
  const store = await createDemoStore({ dataRoot, knowledge: [] });
  const coreDb = openCoreDb(dataRoot);
  let reader = openWorkspaceReadDb(dataRoot, workspaceId);
  const reopen = () => {
    reader = openWorkspaceReadDb(dataRoot, workspaceId);
  };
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
  const opening = {
    database,
    path: scope.path,
    dataRoot,
    create: false,
    initialize: 'workspace' as const,
    productOwner: scope.owner,
    contentMount: scope.contentMount,
  };
  await client.open(opening);
  const rows = () =>
    reader.sqlite
      .prepare(
        "SELECT request_id FROM idempotency_requests WHERE command_name = 'witness' ORDER BY rowid"
      )
      .pluck()
      .all();
  return {
    client,
    database,
    opening,
    ownerId,
    rows,
    coreDb,
    reader,
    reopen,
    store,
    dataRoot,
    root,
    workspaceId,
  };
}

// Database's own public statement port. Read the file through another connection, not the ACK.
function insert(id: string): ControlSqlStatement {
  return {
    mode: 'run',
    sql: "INSERT INTO idempotency_requests (request_key, command_name, request_id, scope_json, input_hash, response_kind, response_id, created_at, expires_at) VALUES (?, 'witness', ?, '{}', 'input', 'thread', 'result', 'created', 'expires')",
    parameters: [id, id],
    expectChanges: 1,
  };
}

it('X1 D1-W3 concurrent cold opens preserve the original scope and correlated SQL results', async () => {
  const f = await workspace();
  f.reader.sqlite.close();
  await f.client.close(f.database);
  const mutable = structuredClone(f.opening);
  const opening = f.client.open(mutable);
  const peer = f.client.open(f.opening);
  mutable.path = f.coreDb.sqlite.name;
  mutable.database = `core:${mutable.path}`;
  await Promise.all([opening, peer]);
  f.reopen();
  const post = (key: string) => {
    const batch: ControlSqlStatement[] = [
      insert(key),
      {
        mode: 'get',
        sql: 'SELECT request_id FROM idempotency_requests WHERE request_key = ?',
        parameters: [key],
        expectRow: 'present',
      },
    ];
    const ack = f.client.write(f.database, batch);
    batch[0] = insert('changed');
    batch.pop();
    return ack;
  };
  const keys = ['left', 'right'];
  const results = (await Promise.all(keys.map(post))).map((outcome) => outcome.results);
  expect(results).toMatchObject(
    keys.map((request_id) => [{ changes: 1 }, { row: { request_id } }])
  );
  expect(f.rows().sort()).toEqual(keys);
});

it('X1 D1-W1 refuses accessor input before copying or preparing a Turn', async () => {
  const f = await workspace();
  const getter = vi.fn(() => 'read');
  const input = Object.defineProperty({}, 'body', { enumerable: true, get: getter });
  const result = await outcome(
    f.client.runTurnPublication(f.opening, [allocateEntityId('tu')], input, () =>
      f.client.write(f.database, [insert('accessor')])
    )
  );
  expect.soft(getter).not.toHaveBeenCalled();
  expect.soft(result.ok).toBe(false);
  expect(f.rows()).toEqual([]);
});

for (const kind of ['proxy', 'function'] as const) {
  it(`X1 W1 refuses a ${kind} before invoking caller code or preparing a Turn`, async () => {
    const f = await workspace();
    const invoked = vi.fn(() => 'unexpected');
    const body = kind === 'proxy' ? new Proxy({ key: 'data' }, { get: invoked }) : invoked;
    const result = await outcome(
      f.client.runTurnPublication(f.opening, [allocateEntityId('tu')], { body }, () =>
        f.client.write(f.database, [insert(kind)])
      )
    );
    expect.soft(invoked).not.toHaveBeenCalled();
    expect.soft(result.ok).toBe(false);
    expect(f.rows()).toEqual([]);
  });
}

it('X2 D1-W3 the 64 MiB Turn byte limit refuses excess across unrelated lanes and returns capacity', async () => {
  const f = await workspace();
  const held = Promise.withResolvers<void>();
  // Each ordinary request is just over 1 MiB, with each string well under the entry cap.
  const input = { parts: Array<string>(4).fill('a'.repeat(256 * 1024)) };
  const publish = (prepare: () => Promise<void>) =>
    outcome(f.client.runTurnPublication(f.opening, [allocateEntityId('tu')], input, prepare));
  const first = Array.from({ length: 63 }, () => publish(() => held.promise));
  const submit = (id: string) =>
    publish(async () => {
      await f.client.write(f.database, [insert(id)]);
    });
  try {
    expect(await within(submit('excess'))).toMatchObject({
      ok: false,
      error: { code: 'busy', commit: 'not-committed' },
    });
    expect(f.rows()).toEqual([]);
  } finally {
    held.resolve();
    await Promise.all(first);
  }
  expect((await Promise.all(first)).every((item) => item.ok)).toBe(true);
  expect(await submit('released')).toMatchObject({ ok: true });
  expect(f.rows()).toEqual(['released']);
});

it('X2 D1-W3 a full eight-entry Turn preserves causal order while another Turn commits', async () => {
  const f = await workspace();
  const turn = allocateEntityId('tu');
  const held = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const publish = (lane: string, key: string) =>
    outcome(
      f.client.runTurnPublication(f.opening, [lane], { key }, async (owned) => {
        if (owned.key === 'hot-0') {
          entered.resolve();
          await held.promise;
        }
        return f.client.write(f.database, [insert(owned.key)]);
      })
    );
  const keys = Array.from({ length: 8 }, (_, i) => `hot-${i}`);
  const first = keys.map((key) => publish(turn, key));
  await entered.promise;
  try {
    const ninth = publish(turn, 'excess');
    const peer = publish(allocateEntityId('tu'), 'peer');
    expect(await Promise.race([ninth, delay(1000, 'quota waiter')])).toMatchObject({
      ok: false,
      error: { code: 'busy', commit: 'not-committed' },
    });
    expect(await Promise.race([peer, delay(2000, 'starved')])).toMatchObject({ ok: true });
    expect(f.rows()).toEqual(['peer']);
  } finally {
    held.resolve();
    await Promise.all(first);
  }
  expect((await Promise.all(first)).every((item) => item.ok)).toBe(true);
  expect(f.rows()).toEqual(['peer', ...keys]);
  expect(await publish(turn, 'after-drain')).toMatchObject({ ok: true });
});

it('X2 D1-W3 a full 1024-entry database refuses excess production and returns its credits on drain', async () => {
  const f = await workspace();
  const held = Promise.withResolvers<void>();
  const pending = Array.from({ length: 1024 }, (_, i) =>
    outcome(
      f.client.runTurnPublication(
        f.opening,
        [allocateEntityId('tu')],
        { i },
        async () => held.promise
      )
    )
  );
  try {
    const excess = outcome(
      f.client.runTurnPublication(f.opening, [allocateEntityId('tu')], {}, () =>
        f.client.write(f.database, [insert('excess')])
      )
    );
    expect(await Promise.race([excess, delay(1000, 'quota waiter')])).toMatchObject({
      ok: false,
      error: { code: 'busy', commit: 'not-committed' },
    });
    expect(f.rows()).toEqual([]);
  } finally {
    held.resolve();
    await Promise.all(pending);
  }
  expect((await Promise.all(pending)).every((item) => item.ok)).toBe(true);
  await f.client.runTurnPublication(f.opening, [allocateEntityId('tu')], {}, () =>
    f.client.write(f.database, [insert('after-drain')])
  );
  expect(f.rows()).toEqual(['after-drain']);
});

it('X2 D1-W3 a whole-root pause drains accepted immutable file publication before manifest verification', async () => {
  const f = await workspace();
  const turn = await f.store.createTurn(workspaceId, DEMO_THREAD_ID, 'Capture this file', {
    kind: 'user',
    id: f.ownerId,
  });
  const entered = Promise.withResolvers<void>();
  const post = Worker.prototype.postMessage;
  const hook = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
    this: Worker,
    ...args
  ) {
    post.apply(this, args);
    const command = args[0];
    if (command.operation === 'item' && command.database === f.database) entered.resolve();
  });
  const publish = f.store.createItem({
    id: allocateEntityId('it'),
    owner: turn.owner,
    threadId: turn.threadId,
    turnId: turn.id,
    type: 'assistant-message',
    status: 'completed',
    text: 'File before the cut',
    createdAt: turn.startedAt!,
    completedAt: turn.startedAt!,
  });
  const result = outcome(publish);
  const accepted = await Promise.race([
    entered.promise.then(() => 'accepted'),
    result,
    delay(2000, 'no publisher'),
  ]);
  hook.mockRestore();
  expect(accepted).toBe('accepted');
  const resume = await f.client.pauseForDataRootBackup();
  const backupRoot = join(f.root, 'backup');
  try {
    expect(
      await Promise.race([result, delay(2000, 'publication waits for its own cut')])
    ).toMatchObject({ ok: true });
    const now = new Date().toISOString();
    await writeHotDataRootBackup({
      dataRoot: f.dataRoot,
      backupRoot,
      backupId: allocateEntityId('drb'),
      sourceDeploymentId: readDataRootLayoutMarker(f.dataRoot).deploymentId,
      startedAt: now,
      completedAt: now,
    });
    expect(verifyDataRootBackupManifest({ backupRoot }).manifest.consistency).toBe(
      'crash-consistent'
    );
  } finally {
    resume();
  }
  expect(
    new FsStore({ dataRoot: backupRoot }).listThreadItems(workspaceId, DEMO_THREAD_ID)
  ).toContainEqual(await publish);
}, 60000);

it('X3 D1-W4 abort after Vault tenant COMMIT cannot erase the tenant row or claim no effect', async () => {
  const f = await workspace();
  const controller = new AbortController();
  const record: ControlVaultMainInputMap['reference-create'] = {
    ownerScope: 'workspace',
    workspaceId,
    referenceId: allocateEntityId('vault'),
    displayName: 'Tenant outcome',
    secretKind: 'provider-api-key',
    backendKind: 'encrypted-file',
  };
  const row = (id: string) =>
    f.reader.sqlite
      .prepare('SELECT reference_id FROM vault_references WHERE reference_id = ?')
      .pluck()
      .get(id);
  const control = allocateEntityId('vault');
  await f.client.vault(f.coreDb, 'reference-create', { ...record, referenceId: control });
  expect(row(control)).toBe(control);
  const pause = arm((seams) =>
    seams.pauseWorkerAt('after-tenant-commit-before-outer-commit', { operation: 'vault' })
  );
  const acks: CommandFinalAck[] = [];
  const stop = arm((seams) =>
    seams.observeAck((ack) => {
      if (ack.operation === 'vault') acks.push(ack);
    })
  );
  const submit = f.client.vault.bind(f.client) as unknown as (
    db: typeof f.coreDb,
    kind: 'reference-create',
    input: typeof record,
    options: { signal: AbortSignal; deadline: ReturnType<typeof deadlineFromTimeoutMs> }
  ) => Promise<ControlVaultResultMap['reference-create']>;
  const pending = outcome(
    submit(f.coreDb, 'reference-create', record, {
      signal: controller.signal,
      deadline: deadlineFromTimeoutMs(5000),
    })
  );
  try {
    const hit = await within(pause.reached);
    expect(row(record.referenceId)).toBe(record.referenceId);
    controller.abort();
    pause.release();
    const result = await within(pending);
    if (!result.ok) expect(result.error).toMatchObject({ commit: 'unknown' });
    await vi.waitFor(() => expect(acks).toHaveLength(1));
    expect(acks[0]).toMatchObject({
      commandId: hit.commandId,
      stages: [
        { stage: 'vault-tenant-sql', disposition: 'committed' },
        { stage: 'outer-core-sql', disposition: 'proved-not-committed' },
      ],
    });
    expect(row(record.referenceId)).toBe(record.referenceId);
  } finally {
    pause.disarm();
    stop();
    await within(pending);
  }
});

it('X3 D1-W4 abort after final App file replacement preserves the restored revision and request identity', async () => {
  const f = await workspace();
  const context = {
    ...f,
    actor: { kind: 'user' as const, id: f.ownerId },
    requestId: randomUUID(),
    inflightCommands: new WeakMap(),
  };
  const app = await createLightApp(context, {
    format: 'openkit.light-app',
    schemaVersion: 1,
    title: 'First revision',
    purpose: 'Prove rollback replacement.',
    collections: [
      {
        name: 'notes',
        type: 'base',
        description: 'Notes',
        fields: [{ name: 'text', type: 'text', required: true, description: 'Text' }],
        indexes: [],
      },
    ],
  });
  const { appId, schemaRevision: _revision, ...proposal } = app.schema!;
  await updateLightAppSchema({ ...context, requestId: randomUUID() }, appId, 1, 1, {
    ...proposal,
    title: 'Second revision',
  });
  const snapshot = listLightAppSnapshots(f.dataRoot, workspaceId, appId).snapshots.find(
    (item) => item.schemaRevision === 1
  )!;
  const path = lightAppDbPath(f.dataRoot, workspaceId, appId);
  const read = () => {
    const db = new Database(path, { readonly: true, fileMustExist: true });
    try {
      return db
        .prepare('SELECT schema_revision, last_request_id FROM app_metadata WHERE app_id = ?')
        .get(appId);
    } finally {
      db.close();
    }
  };
  expect(read()).toMatchObject({ schema_revision: 2 });
  const caller = new AbortController();
  const requestId = randomUUID();
  const pause = arm((seams) =>
    seams.pauseWorkerAt('after-file-replace-before-commit', {
      operation: 'app-kernel',
      databaseKey: `app:${path}`,
    })
  );
  const acks: CommandFinalAck[] = [];
  const stop = arm((seams) =>
    seams.observeAck((ack) => {
      if (ack.operation === 'app-kernel') acks.push(ack);
    })
  );
  const original = f.client.appKernel.bind(f.client);
  const submit: (
    database: Parameters<typeof original>[0],
    input: Parameters<typeof original>[1],
    capacity: Parameters<typeof original>[2],
    options: { signal: AbortSignal; deadline: ReturnType<typeof deadlineFromTimeoutMs> }
  ) => ReturnType<typeof original> = original;
  let promotePromise: ReturnType<typeof original> | undefined;
  const hook = vi.spyOn(f.client, 'appKernel').mockImplementation((database, input, capacity) => {
    const promise = submit(database, input, capacity, {
      signal: caller.signal,
      deadline: deadlineFromTimeoutMs(5000),
    });
    if (input.change.kind === 'rollback') {
      promotePromise = promise;
    }
    return promise;
  });
  const pending = outcome(
    rollbackLightAppSnapshot({ ...context, requestId }, appId, 2, snapshot.snapshotId)
  );
  try {
    const hit = await within(pause.reached, 5000);
    expect(read()).toEqual({ schema_revision: 1, last_request_id: requestId });
    caller.abort();
    pause.release();
    const result = await within(pending);
    if (result.ok) expect(result.value.schemaRevision).toBe(1);
    else {
      expect(promotePromise).toBeDefined();
      await expect(promotePromise!).rejects.toMatchObject({ commit: 'unknown' });
    }
    await vi.waitFor(() =>
      expect(acks.filter((ack) => ack.commandId === hit.commandId)).toHaveLength(1)
    );
    const promoteAck = acks.find((ack) => ack.commandId === hit.commandId);
    expect(promoteAck).toMatchObject({
      commandId: hit.commandId,
      stages: expect.arrayContaining([
        expect.objectContaining({ stage: 'app-candidate-commit', disposition: 'committed' }),
        expect.objectContaining({ stage: 'app-final-file-replace', disposition: 'committed' }),
      ]),
    });
    expect(read()).toEqual({ schema_revision: 1, last_request_id: requestId });
  } finally {
    hook.mockRestore();
    pause.disarm();
    stop();
    await within(pending);
  }
});

it('X2 D1-W3 capture pin and cleanup finish inside the original pause while a late child App is excluded', async () => {
  const f = await workspace();
  await openAdmittedTestNanoHost(f.coreDb);
  const app = await createLightApp(
    {
      ...f,
      actor: { kind: 'user', id: f.ownerId },
      requestId: randomUUID(),
      inflightCommands: new WeakMap(),
    },
    {
      format: 'openkit.light-app',
      schemaVersion: 1,
      title: 'Capture notes',
      purpose: 'Capture a cold child App.',
      collections: [
        {
          name: 'notes',
          type: 'base',
          description: 'Notes',
          fields: [{ name: 'text', type: 'text', required: true, description: 'Text' }],
          indexes: [],
        },
      ],
    }
  );
  await f.client.close(`app:${lightAppDbPath(f.dataRoot, workspaceId, app.appId)}`);
  const backupId = allocateEntityId('wsbak');
  const stagingParent = join(f.root, 'staging');
  mkdirSync(stagingParent);
  const actor = { kind: 'local' as const, userId: f.ownerId };
  const pin = f.client.pinWorkspaceCapture.bind(f.client);
  const paused = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const hook = vi.spyOn(f.client, 'pinWorkspaceCapture').mockImplementation(async (...args) => {
    const owner = await pin(...args);
    paused.resolve();
    await release.promise;
    return owner;
  });
  const capture = outcome(
    createWorkspaceBackup({
      ...WORKSPACE_BACKUP_POLICY,
      stagingParent,
      admission: new FileStorageAdmission(f.root, () => 0n),
      expectedRelease: { version: '0.1.0-witness', buildId: 'capture' },
      workspaceId,
      backupId,
      purpose: 'backup',
      expectedSourceDeploymentId: readDataRootLayoutMarker(f.dataRoot).deploymentId,
      bundleRoot: join(f.dataRoot, 'server/backups/workspaces', workspaceId, backupId),
      source: {
        kind: 'live-workspace',
        dataRoot: f.dataRoot,
        coreDb: f.coreDb,
        store: f.store,
        actor,
        currentAuthority: () => {
          requireAdministratorOperation(f.coreDb, actor, 'api.call');
        },
      },
    })
  );
  let late: ReturnType<typeof outcome<void>> | undefined;
  try {
    expect(
      await Promise.race([
        paused.promise.then(() => 'pinned'),
        capture,
        delay(8000, 'pin waits for its own cut'),
      ])
    ).toBe('pinned');
    expect(inspectCapture(f.reader, workspaceId, backupId)).toMatchObject({ state: 'active' });
    late = outcome(f.client.openExistingAppForRead(f.dataRoot, workspaceId, app.appId));
    const attempt = await Promise.race([late, delay(100, 'blocked' as const)]);
    if (attempt !== 'blocked')
      expect(attempt).toMatchObject({ ok: false, error: { code: 'workspace_frozen' } });
  } finally {
    release.resolve();
    hook.mockRestore();
    await capture;
  }
  expect(await capture).toMatchObject({ ok: true, value: { disposition: 'sealed' } });
  expect(inspectCapture(f.reader, workspaceId, backupId)).toMatchObject({ state: 'finished' });
  const settled = await late;
  if (!settled?.ok) expect(settled).toMatchObject({ error: { code: 'workspace_frozen' } });
  await f.client.openExistingAppForRead(f.dataRoot, workspaceId, app.appId);
}, 60000);
