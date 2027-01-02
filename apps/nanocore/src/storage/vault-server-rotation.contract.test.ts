// openkit-test-platform: posix
import { randomBytes, randomUUID } from 'node:crypto';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { expect, it, vi } from 'vitest';
import { listServerAuditEvents } from '../audit-events.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { createLocalWorkspaceFixture } from '../test-support/workspace-fixture.js';
import { createServerMcpVaultOperationImplementations } from '../vault/server-mcp-vault-operations.js';
import {
  assertServerRotationHistory,
  endRestoredGrants,
  readServerRotationSource,
  reconcileServerRotations,
} from '../vault/vault-port.js';
import { vaultStorageOperations } from '../vault/vault-storage.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import type { StorageWriteTx } from './control-store.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { getCoreStorageClient, shutdownCoreStorageClient } from './core-write-entry.js';
import {
  createStorageOperationRegistry,
  DEFAULT_IDEMPOTENCY_TTL_MS,
  executeRegisteredStorageWrite,
  type StoredIdempotencyReceipt,
  storageIdempotencyKey,
} from './core-write-operation-table.js';
import { coreDbPath, ensureLayout } from './fs-layout.js';
import { applyNativeScopeMigrations } from './migrate.js';
import { CORE_CALLER } from './storage-caller.js';

const command = 'vault.server-mcp-secret-rotate';
const value = () => randomBytes(24).toString('hex');
const unknown = { status: 409, code: 'recovery_required' };
const conflict = { status: 409, code: 'idempotency_key_conflict' };

function view(db: Database.Database): StorageWriteTx {
  return {
    get: <T>(sql: string, ...params: unknown[]) => db.prepare(sql).get(...params) as T | undefined,
    all: <T>(sql: string, ...params: unknown[]) => db.prepare(sql).all(...params) as T[],
    run: (sql, ...params) => db.prepare(sql).run(...params),
  };
}

async function setup() {
  const home = await createLocalWorkspaceFixture();
  const userId = home.memberIds[0]!;
  const { dataRoot, workspaceId } = home;
  ensureLayout(dataRoot);
  let core = new Database(coreDbPath(dataRoot));
  const actor = { kind: 'local', userId } as const;
  const caller = { kind: 'user', userId, isDeploymentAdministrator: true } as const;
  const context: AdmittedOperationContext = {
    kind: 'public',
    modelRole: null,
    actor,
    actorRef: { kind: 'user', id: userId },
    caller,
    scope: { kind: 'workspace', workspaceId },
  };
  const masterKey = randomBytes(32);
  let state = createVaultUnlockState({ dataRoot });
  const close = vi.fn(async () => {});
  const make = (backend = state) =>
    createServerMcpVaultOperationImplementations({
      dataRoot,
      vaultUnlockState: backend,
      closeServerMcpSessions: close,
      hasServerConnectorVersion: async () => true,
    });
  const competitor = createVaultUnlockState({ dataRoot });
  let ops = make();
  await state.unlock({ masterKey });
  const create = () =>
    ops['vault.server-mcp-secret-create']({ requestId: randomUUID(), material: value() }, context);
  const rotate = (...args: Parameters<(typeof ops)[typeof command]>) => ops[command](...args);
  const restart = async () => {
    state.lock();
    // Release the inspection connection before the worker checkpoints its log.
    core.close();
    await shutdownCoreStorageClient(dataRoot);
    core = new Database(coreDbPath(dataRoot));
    state = createVaultUnlockState({ dataRoot });
    await state.unlock({ masterKey });
    ops = make();
    return core;
  };
  const effects = async () => {
    const events = await listServerAuditEvents(dataRoot, CORE_CALLER);
    return {
      audits: events.filter((e) => e.action === command && e.outcome === 'succeeded').length,
      closes: close.mock.calls.length,
      rows: core
        .prepare('SELECT material_version FROM vault_server_rotations ORDER BY material_version')
        .pluck()
        .all(),
      versions: core
        .prepare('SELECT current_version FROM vault_references ORDER BY reference_id')
        .pluck()
        .all(),
      grants: core
        .prepare('SELECT grant_id,status,ended_at,ended_reason FROM vault_grants ORDER BY grant_id')
        .all(),
    };
  };
  return {
    core,
    actor,
    caller,
    context,
    home,
    create,
    rotate,
    ops,
    restart,
    secondBackend: async () => {
      await competitor.unlock({ masterKey });
      return make(competitor);
    },
    effects,
    lock: () => state.lock(),
    dispose: async () => {
      state.lock();
      competitor.lock();
      masterKey.fill(0);
      if (core.open) core.close();
      await home.close();
    },
  };
}

async function scenario(run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const f = await setup();
  try {
    await withWorkerWorkspaceMembership(
      { dataRoot: f.home.dataRoot },
      { mode: 'all', actor: f.actor },
      () => run(f)
    );
  } finally {
    await f.dispose();
  }
}

it('decides one Server rotation across overlapping attempts and restart under current authority (A-PRT-102/105, A-VLT-6/23)', () =>
  scenario(async ({ create, core, context, caller, rotate, restart, effects, lock }) => {
    const { referenceId } = await create();
    const request = {
      referenceId,
      requestId: randomUUID(),
      expectedVersion: 1,
      material: value(),
      expiresAt: null,
    };
    const results = await Promise.all([rotate(request, context), rotate(request, context)]);
    expect(results.map((r) => r.currentVersion)).toEqual([2, 2]);
    expect(results.map((r) => r.endedConnectorGrantIds)).toEqual(
      expect.arrayContaining([[], null])
    );
    const first = await effects();
    expect(first).toMatchObject({ audits: 1, closes: 1, rows: [2], versions: [2] });
    const facts = core.prepare('SELECT * FROM vault_server_rotations').get() as Record<
      string,
      unknown
    >;
    expect(Object.keys(facts).sort()).toEqual([
      'created_at',
      'input_hash',
      'material_version',
      'reference_id',
      'request_key',
    ]);
    const receipts = core
      .prepare('SELECT * FROM idempotency_requests WHERE command_name=?')
      .all(command);
    expect(receipts).toHaveLength(1);
    expect(JSON.stringify([facts, receipts]).includes(request.material)).toBe(false);
    await restart();
    await expect(rotate(request, context)).resolves.toMatchObject({
      currentVersion: 2,
      endedConnectorGrantIds: null,
    });
    for (const changed of [
      { material: value() },
      { expectedVersion: 2 },
      { workersMayHold: true },
      { expiresAt: undefined },
    ]) {
      await expect(rotate({ ...request, ...changed }, context)).rejects.toMatchObject(conflict);
    }
    for (const material of [request.material, value()]) {
      await expect(
        rotate(
          { ...request, material },
          { ...context, caller: { ...caller, isDeploymentAdministrator: false } }
        )
      ).rejects.toMatchObject({ code: 'forbidden' });
    }
    await expect(rotate({ ...request, requestId: randomUUID() }, context)).rejects.toMatchObject({
      status: 409,
      code: 'vault_version_conflict',
      details: { currentVersion: 2, endedConnectorGrantIds: [] },
    });
    lock();
    await expect(rotate(request, context)).rejects.toMatchObject(unknown);
    expect(await effects()).toEqual(first);
  }));

it.each([true, false])(
  'serializes competing Server writes on one base (same key %s, A-PRT-105, A-VLT-32)',
  (sameKey) =>
    scenario(async ({ create, context, rotate, effects }) => {
      const { referenceId } = await create();
      const a = { referenceId, requestId: randomUUID(), material: value(), expectedVersion: 1 };
      const b = { ...a, requestId: sameKey ? a.requestId : randomUUID(), material: value() };
      const results = await Promise.allSettled([rotate(a, context), rotate(b, context)]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const loser = results.find((r) => r.status === 'rejected');
      expect(loser?.reason).toMatchObject(
        sameKey
          ? conflict
          : {
              code: 'vault_version_conflict',
              details: { currentVersion: 2, endedConnectorGrantIds: [] },
            }
      );
      expect(await effects()).toMatchObject({ audits: 1, closes: 1, rows: [2], versions: [2] });
    })
);

it('keeps superseded keys after pruning and never compares against a later identical value (A-PRT-105/106/109)', () =>
  scenario(async ({ create, restart, context, rotate, effects }) => {
    const { referenceId } = await create();
    const material = value();
    const requests = [1, 2, 3].map((expectedVersion) => ({
      referenceId,
      expectedVersion,
      material,
      requestId: randomUUID(),
    }));
    for (const request of requests) await rotate(request, context);
    const core = await restart();
    const before = await effects();
    expect(before).toMatchObject({ audits: 3, closes: 3, rows: [2, 3, 4], versions: [4] });
    const b = requests[1]!;
    await expect(rotate(b, context)).rejects.toMatchObject(unknown);
    await expect(rotate({ ...b, expectedVersion: 4 }, context)).rejects.toMatchObject(conflict);
    core
      .prepare('UPDATE vault_server_rotations SET created_at=?')
      .run(new Date(Date.now() - DEFAULT_IDEMPOTENCY_TTL_MS - 100).toISOString());
    expect(
      core.prepare('DELETE FROM idempotency_requests WHERE command_name=?').run(command).changes
    ).toBe(3);
    for (const request of requests.slice(0, 2)) {
      await expect(rotate(request, context)).rejects.toMatchObject(conflict);
      await expect(rotate({ ...request, expectedVersion: 4 }, context)).rejects.toMatchObject(
        conflict
      );
    }
    await expect(rotate(requests[2]!, context)).resolves.toMatchObject({
      currentVersion: 4,
      endedConnectorGrantIds: null,
    });
    expect(await effects()).toEqual(before);
  }));

it.each(['only', 'first', 'middle', 'last', 'live', 'contradictory'] as const)(
  'stops on %s missing or inconsistent evidence even with changed input (A-PRT-106)',
  (kind) =>
    scenario(async ({ create, core, context, rotate, effects }) => {
      const { referenceId } = await create();
      const a = { referenceId, expectedVersion: 1, material: value(), requestId: randomUUID() };
      await rotate(a, context);
      const live = kind === 'live' || kind === 'contradictory';
      const count = kind === 'only' || live ? 1 : 3;
      for (let base = 2; base <= count; base++)
        await rotate({ ...a, requestId: randomUUID(), expectedVersion: base }, context);
      if (kind === 'contradictory')
        core.prepare('UPDATE vault_server_rotations SET input_hash=?').run('a'.repeat(64));
      else {
        core.prepare('DELETE FROM idempotency_requests WHERE command_name=?').run(command);
        if (!live) {
          core
            .prepare('UPDATE vault_server_rotations SET created_at=?')
            .run(new Date(0).toISOString());
          core
            .prepare('DELETE FROM vault_server_rotations WHERE material_version=?')
            .run(kind === 'middle' ? 3 : kind === 'last' ? 4 : 2);
        }
      }
      const before = await effects();
      for (const request of [
        a,
        { ...a, material: value(), expectedVersion: count + 1 },
        { ...a, requestId: randomUUID(), expectedVersion: count + 1 },
      ]) {
        await expect(rotate(request, context)).rejects.toMatchObject(unknown);
      }
      expect(() => assertServerRotationHistory(view(core), Date.now())).toThrow();
      expect(await effects()).toEqual(before);
    })
);

it.each([false, true])(
  'uses the transaction instant on the seventh day (pruned %s, A-PRT-105/109)',
  (pruned) =>
    scenario(async ({ core, create, rotate, context, caller }) => {
      const { referenceId } = await create();
      const request = {
        requestId: randomUUID(),
        expectedVersion: 1,
        referenceId,
        material: value(),
      };
      await rotate(request, context);
      const receipt = core
        .prepare('SELECT expires_at FROM idempotency_requests WHERE request_id=?')
        .pluck()
        .get(request.requestId) as string;
      const deadline = Date.parse(receipt);
      if (pruned)
        expect(
          core.prepare('DELETE FROM idempotency_requests WHERE request_id=?').run(request.requestId)
            .changes
        ).toBe(1);
      const registry = createStorageOperationRegistry([vaultStorageOperations]);
      const fields = JSON.parse(
        core
          .prepare('SELECT fields_json FROM vault_references WHERE reference_id=?')
          .pluck()
          .get(referenceId) as string
      );
      const input = {
        ownerScope: 'server',
        referenceId,
        requestId: request.requestId,
        caller,
        actor: context.actorRef,
        fields,
        serverReplacement: { expectedVersion: 1, confirmedAccounts: [] },
      };
      const decide = () =>
        executeRegisteredStorageWrite<{ originalVersion: number; receiptExpired: boolean }>(
          registry,
          core,
          'core',
          'core',
          1,
          vaultStorageOperations.ops.serverRotationCommand.op,
          input,
          { replayOnly: true }
        );
      try {
        vi.useFakeTimers({ toFake: ['Date'], now: deadline - 1 });
        if (pruned) expect(decide).toThrow(expect.objectContaining({ code: 'recovery_required' }));
        else
          expect(decide()).toMatchObject({
            replayed: true,
            value: { originalVersion: 2, receiptExpired: false },
          });
        vi.setSystemTime(deadline);
        expect(decide()).toMatchObject({
          replayed: true,
          value: { originalVersion: 2, receiptExpired: true },
        });
        expect(() => assertServerRotationHistory(view(core), deadline)).not.toThrow();
      } finally {
        vi.useRealTimers();
      }
    })
);

it('keeps withdrawals and ends only active grants through the stopped Vault port (A-VLT-30/32, A-FLT-98)', () =>
  scenario(async ({ ops, core, create, rotate, context, effects }) => {
    const { referenceId } = await create();
    const grant = async (destination: string) =>
      ops['vault.server-mcp-grant-create'](
        { requestId: randomUUID(), referenceId, destination },
        context
      );
    const earlier = await grant('https://one.example.test');
    const active = await grant('https://two.example.test');
    await ops['vault.server-mcp-grant-revoke'](
      { requestId: randomUUID(), grantId: earlier.grantId },
      context
    );
    const row = (id: string) => core.prepare('SELECT * FROM vault_grants WHERE grant_id=?').get(id);
    const prior = row(earlier.grantId);
    const at = new Date().toISOString();
    core.transaction(() => endRestoredGrants(view(core), randomUUID(), at))();
    expect(row(earlier.grantId)).toEqual(prior);
    expect(row(active.grantId)).toMatchObject({
      status: 'revoked',
      ended_at: at,
      ended_reason: 'restore',
    });
    const request = { requestId: randomUUID(), referenceId, expectedVersion: 1, material: value() };
    await rotate(request, context);
    await ops['vault.server-mcp-secret-revoke']({ requestId: randomUUID(), referenceId }, context);
    const before = await effects();
    await expect(rotate(request, context)).rejects.toMatchObject(unknown);
    await expect(rotate({ ...request, expectedVersion: 2 }, context)).rejects.toMatchObject(
      conflict
    );
    expect(await effects()).toEqual(before);
    expect(() => assertServerRotationHistory(view(core), Date.now())).not.toThrow();
  }));

it('compares both private histories, requires original creation and rotation receipts and rolls back incomplete transfer (A-VLT-30, A-PRT-105)', () =>
  scenario(async ({ core, home, create, rotate, ops, context }) => {
    const path = join(home.dataRoot, 'stage.sqlite');
    await core.backup(path);
    const stage = new Database(path);
    try {
      const { referenceId } = await create();
      await rotate(
        { referenceId, requestId: randomUUID(), expectedVersion: 1, material: value() },
        context
      );
      let nowMs = Date.now();
      const take = () =>
        readServerRotationSource(view(core), nowMs, (expected: StoredIdempotencyReceipt) => {
          const row = core
            .prepare('SELECT * FROM idempotency_requests WHERE request_key=?')
            .get(expected.requestKey) as Record<string, unknown>;
          expect(row).toMatchObject({
            schema_version: 1,
            response_json: null,
            acknowledged_at: null,
            created_at: expected.createdAt,
            expires_at: expected.expiresAt,
          });
          return row;
        });
      const transferred: string[] = [];
      const transferReceipt = (original: Record<string, unknown>) => {
        transferred.push(original.command_name as string);
        const names = Object.keys(original);
        stage
          .prepare(
            `INSERT INTO idempotency_requests (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`
          )
          .run(...Object.values(original));
      };
      const merge = stage.transaction(
        (source: ReturnType<typeof take>, write = transferReceipt) => {
          reconcileServerRotations(view(stage), source, { nowMs, transferReceipt: write });
        }
      );
      const first = take();
      expect(() => JSON.stringify(first)).toThrow();
      expect(() => merge(first, () => {})).toThrow();
      expect(() => merge(first)).toThrow();
      expect(stage.prepare('SELECT COUNT(*) FROM vault_references').pluck().get()).toBe(0);
      const expiredHandle = take();
      nowMs++;
      expect(() => merge(expiredHandle)).toThrow();
      merge(take());
      expect(transferred.sort()).toEqual(['vault.reference.create', command].sort());
      expect(stage.prepare('SELECT current_version FROM vault_references').pluck().get()).toBe(2);
      merge(take());
      expect(transferred).toHaveLength(2);
      const conflicting = (sql: string) => {
        stage.exec('BEGIN');
        try {
          stage.exec(sql);
          expect(() => merge(take())).toThrow();
        } finally {
          stage.exec('ROLLBACK');
        }
      };
      conflicting('UPDATE vault_material SET ciphertext=zeroblob(length(ciphertext))');
      conflicting('DELETE FROM idempotency_requests');
      conflicting('DELETE FROM vault_server_rotations');
      conflicting(
        'UPDATE vault_server_rotations SET request_key=NULL,input_hash=NULL,created_at=NULL'
      );
      conflicting('UPDATE vault_references SET creation_request_json=NULL');
      conflicting('UPDATE vault_references SET created_by_json=NULL');
      for (const field of [
        'schema_version=2',
        "response_json='{}'",
        'acknowledged_at=created_at',
      ]) {
        for (const name of [command, 'vault.reference.create']) {
          conflicting(`UPDATE idempotency_requests SET ${field} WHERE command_name='${name}'`);
        }
      }
      conflicting('UPDATE vault_server_rotations SET input_hash=lower(hex(randomblob(32)))');
      await ops['vault.server-mcp-secret-revoke'](
        { referenceId, requestId: randomUUID() },
        context
      );
      nowMs = Date.now();
      merge(take());
      expect(stage.prepare('SELECT status FROM vault_references').pluck().get()).toBe('revoked');
      expect(stage.prepare('SELECT COUNT(*) FROM vault_material').pluck().get()).toBe(0);
      core
        .prepare('DELETE FROM idempotency_requests WHERE command_name=?')
        .run('vault.reference.create');
      expect(take).toThrow();
    } finally {
      stage.close();
    }
  }));

it('admits a stopped predecessor with original version boundaries and refuses the upgraded ledger on the old journal (A-STO-35/36/42)', () =>
  scenario(async ({ core, home, create, rotate, context, ops }) => {
    await create();
    const second = await create();
    const ended = await create();
    for (const { referenceId } of [second, ended])
      await rotate(
        { requestId: randomUUID(), referenceId, material: value(), expectedVersion: 1 },
        context
      );
    await ops['vault.server-mcp-secret-revoke'](
      { requestId: randomUUID(), referenceId: ended.referenceId },
      context
    );
    const folder = join(home.dataRoot, 'predecessor');
    const shipped = fileURLToPath(new URL('../../drizzle/core/', import.meta.url));
    cpSync(shipped, folder, { recursive: true });
    const journalPath = join(folder, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8'));
    // Keep the exact predecessor even when later migrations follow the rotation step.
    const [rotation] = journal.entries.splice(12);
    expect(journal.entries.at(-1).tag).toBe('0011_vault_creation_request');
    expect(rotation.tag).toBe('0012_vault_server_rotations');
    writeFileSync(journalPath, JSON.stringify(journal));
    const old = new Database(':memory:');
    try {
      applyNativeScopeMigrations(old, 'core', folder);
      for (const table of ['vault_references', 'vault_material']) {
        const names = old
          .prepare('SELECT name FROM pragma_table_info(?) ORDER BY cid')
          .pluck()
          .all(table) as string[];
        for (const row of core.prepare(`SELECT ${names.join(',')} FROM ${table}`).all() as Record<
          string,
          unknown
        >[]) {
          old
            .prepare(
              `INSERT INTO ${table}(${names.join(',')}) VALUES(${names.map(() => '?').join(',')})`
            )
            .run(...Object.values(row));
        }
      }
      applyNativeScopeMigrations(old, 'core');
      const boundaries = old.prepare('SELECT * FROM vault_server_rotations').all();
      expect(boundaries).toHaveLength(2);
      for (const { referenceId } of [second, ended])
        expect(boundaries).toContainEqual({
          reference_id: referenceId,
          material_version: 2,
          request_key: null,
          input_hash: null,
          created_at: null,
        });
      expect(() => assertServerRotationHistory(view(old))).not.toThrow();
      expect(() => applyNativeScopeMigrations(old, 'core', folder)).toThrow();
      old
        .prepare('DELETE FROM vault_server_rotations WHERE reference_id=?')
        .run(second.referenceId);
      expect(() => assertServerRotationHistory(view(old))).toThrow();
    } finally {
      old.close();
    }
  }));

function connectorTarget(workspaceId: string) {
  return {
    slot: 'secret',
    entryId: 'orders',
    versionDigest: `sha256:${'a'.repeat(64)}`,
    audience: 'people',
    authentication: { kind: 'header', headerName: 'Authorization', scheme: 'bearer' },
    connection: {
      kind: 'http-openapi',
      connectionId: 'orders-east',
      endpoint: 'https://orders.example.test',
      accountId: 'east',
      workspaceIds: [workspaceId] as string[],
      connectionValues: {},
    },
  } as const;
}

it('returns unknown endings after a proved write and never replays its grant or session effects (A-PRT-105/106, A-VLT-32)', () =>
  scenario(async ({ ops, context, rotate, create, effects, restart, home }) => {
    const { referenceId } = await create();
    const target = connectorTarget(home.workspaceId);
    const grant = async (accountId: string) =>
      ops['vault.server-mcp-grant-create'](
        {
          requestId: randomUUID(),
          referenceId,
          connectorTarget: {
            ...target,
            expectedVersion: 1,
            connection: { ...target.connection, accountId },
          },
        },
        context
      );
    const keep = await grant('east');
    const end = await grant('west');
    const request = {
      referenceId,
      requestId: randomUUID(),
      expectedVersion: 1,
      material: value(),
      confirmedAccounts: [{ grantId: keep.grantId, connectorTarget: target }],
    };
    const client = getCoreStorageClient(home.dataRoot);
    const write = client.write.bind(client) as (...args: unknown[]) => Promise<never>;
    let commits = 0;
    const spy = vi.spyOn(client, 'write').mockImplementation(async (...args) => {
      if (
        (args[1] as { op: string }).op !== vaultStorageOperations.ops.serverRotationCommand.op ||
        commits
      )
        return write(...args);
      await write(...args);
      commits++;
      throw new ControlStoreWorkerError('commit-unknown', 'unknown');
    });
    try {
      await expect(rotate(request, context)).resolves.toMatchObject({
        currentVersion: 2,
        endedConnectorGrantIds: null,
      });
      expect(commits).toBe(1);
    } finally {
      spy.mockRestore();
    }
    const first = await effects();
    expect(first).toMatchObject({ audits: 1, closes: 1, rows: [2], versions: [2] });
    expect(first.grants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ grant_id: keep.grantId, status: 'active' }),
        expect.objectContaining({ grant_id: end.grantId, status: 'revoked' }),
      ])
    );
    const core = await restart();
    await expect(rotate(request, context)).resolves.toMatchObject({
      currentVersion: 2,
      endedConnectorGrantIds: null,
    });
    await expect(rotate({ ...request, confirmedAccounts: [] }, context)).rejects.toMatchObject(
      conflict
    );
    expect(
      core.prepare('DELETE FROM idempotency_requests WHERE command_name=?').run(command).changes
    ).toBe(1);
    await expect(
      rotate({ ...request, confirmedAccounts: [], expectedVersion: 2 }, context)
    ).rejects.toMatchObject(unknown);
    expect(await effects()).toEqual(first);
  }));

it.each(['same', 'changed', 'other key'] as const)(
  'rechecks %s after a second backend wins between sealing and the deciding command (A-PRT-105/106, A-VLT-32)',
  (kind) =>
    scenario(async ({ ops, home, create, context, rotate, effects, secondBackend }) => {
      const { referenceId } = await create();
      const { grantId } = await ops['vault.server-mcp-grant-create'](
        { requestId: randomUUID(), referenceId, destination: 'https://tool.example.test' },
        context
      );
      const request = {
        requestId: randomUUID(),
        referenceId,
        material: value(),
        expectedVersion: 1,
      };
      const competitor = await secondBackend();
      const client = getCoreStorageClient(home.dataRoot);
      const write = client.write.bind(client) as (...args: unknown[]) => Promise<never>;
      let first: ReturnType<(typeof competitor)[typeof command]> | undefined;
      let reached = 0;
      let afterWinner: Awaited<ReturnType<typeof effects>> | undefined;
      let prepared = false;
      const spy = vi.spyOn(client, 'write').mockImplementation(async (...args) => {
        if (
          (args[1] as { op: string }).op === vaultStorageOperations.ops.serverRotationCommand.op
        ) {
          reached++;
          if (reached === 1) {
            prepared = Boolean((args[2] as { sealed?: unknown }).sealed);
            first = competitor[command](request, context);
            await first;
            afterWinner = await effects();
          }
        }
        return write(...args);
      });
      try {
        const later = rotate(
          {
            ...request,
            ...(kind === 'changed'
              ? { material: value() }
              : kind === 'other key'
                ? { requestId: randomUUID() }
                : {}),
          },
          context
        );
        if (kind === 'same')
          await expect(later).resolves.toMatchObject({
            currentVersion: 2,
            endedConnectorGrantIds: null,
          });
        else
          await expect(later).rejects.toMatchObject(
            kind === 'changed'
              ? conflict
              : {
                  code: 'vault_version_conflict',
                  details: { currentVersion: 2, endedConnectorGrantIds: [] },
                }
          );
        expect(prepared).toBe(true);
        expect(reached).toBe(2);
        await expect(first).resolves.toMatchObject({
          currentVersion: 2,
          endedConnectorGrantIds: [],
        });
      } finally {
        spy.mockRestore();
      }
      expect(afterWinner).toMatchObject({
        audits: 1,
        closes: 1,
        rows: [2],
        versions: [2],
        grants: [{ grant_id: grantId, status: 'active' }],
      });
      expect(await effects()).toEqual(afterWinner);
    })
);

it('bounds a pinned private inventory before reading payloads or modifying the stage (A-VLT-30, A-STO-42)', () =>
  scenario(async ({ create, rotate, context, core, home }) => {
    const { referenceId } = await create();
    await rotate(
      { referenceId, material: value(), requestId: randomUUID(), expectedVersion: 1 },
      context
    );
    const path = join(home.dataRoot, 'size-check.sqlite');
    await core.backup(path);
    const db = new Database(path);
    try {
      // Include additive columns, multibyte text and embedded NULs. Compute the charge independently
      // on the small fixture, before enlarging a single BLOB to the exact remaining capacity.
      db.exec('ALTER TABLE vault_references ADD COLUMN extra_bytes BLOB');
      db.exec('ALTER TABLE vault_references ADD COLUMN extra_label TEXT');
      db.prepare('UPDATE vault_references SET extra_label=?').run('Æᚠ\0🌲');
      const nowMs = Date.now();
      const charge = (row: Record<string, unknown>) =>
        Object.values(row).reduce<number>((total, v) => {
          if (v === null) return total;
          if (Buffer.isBuffer(v)) return total + v.length;
          return total + Buffer.byteLength(String(v)) * (typeof v === 'string' ? 2 : 1);
        }, 2048);
      let available = 64 * 1024 * 1024;
      for (const name of ['vault_references', 'vault_material', 'vault_server_rotations']) {
        for (const row of db.prepare(`SELECT * FROM ${name}`).all())
          available -= charge(row as Record<string, unknown>);
      }
      const originals = db
        .prepare('SELECT * FROM idempotency_requests WHERE response_id=?')
        .all(referenceId);
      expect(originals).toHaveLength(2);
      for (const row of originals) available -= 2 * charge(row as Record<string, unknown>);
      const resize = db.prepare('UPDATE vault_references SET extra_bytes=zeroblob(?)');
      const tooLarge = expect.objectContaining({
        code: 'recovery_required',
        diagnostic: expect.objectContaining({ check: 'server-rotation-transfer-size' }),
      });
      const preflight = () => {
        let inspected = 0;
        const raw = view(db);
        const checked: StorageWriteTx = {
          ...raw,
          all: <T>(sql: string, ...params: unknown[]) => {
            if (!sql.includes('pragma_table_info')) inspected++;
            return raw.all<T>(sql, ...params);
          },
          get: <T>(sql: string, ...params: unknown[]) => {
            if (!sql.includes('coalesce(sum(2048+')) inspected++;
            return raw.get<T>(sql, ...params);
          },
        };
        const read = vi.fn(() => null);
        expect(() => readServerRotationSource(checked, nowMs, read)).toThrow(tooLarge);
        expect(read).not.toHaveBeenCalled();
        expect(inspected).toBe(0);
      };
      resize.run(available + 1);
      preflight();
      const source = readServerRotationSource(view(core), nowMs, () => null);
      const transferReceipt = vi.fn();
      const changes = db.prepare('SELECT total_changes()').pluck();
      const before = changes.get();
      expect(() =>
        db.transaction(() =>
          reconcileServerRotations(view(db), source, { nowMs, transferReceipt })
        )()
      ).toThrow(tooLarge);
      expect(transferReceipt).not.toHaveBeenCalled();
      expect(changes.get()).toBe(before);
      resize.run(available);
      const read = vi.fn(() => null);
      db.transaction(() => {
        const admitted = readServerRotationSource(view(db), nowMs, read);
        expect(Object.keys(admitted)).toEqual([]);
        expect(() => JSON.stringify(admitted)).toThrow();
      })();
      expect(read).toHaveBeenCalledTimes(2);
      resize.run(0);
      db.exec(`WITH RECURSIVE short(n) AS (SELECT 3 UNION ALL SELECT n+1 FROM short WHERE n<32771)
      INSERT INTO vault_server_rotations(reference_id,material_version) SELECT 'x',n FROM short`);
      preflight();
    } finally {
      db.close();
    }
  }));

it.each([
  ['source', 'vault_references'],
  ['stage', 'vault_references'],
  ['source', 'vault_server_rotations'],
  ['stage', 'vault_server_rotations'],
] as const)(
  'rejects a live receipt past the claimed %s owner time in %s before transfer (A-PRT-106/109)',
  (side, table) =>
    scenario(async ({ core, home, create, rotate, context }) => {
      const path = join(home.dataRoot, 'empty.sqlite');
      await core.backup(path);
      const empty = new Database(path);
      try {
        const { referenceId } = await create();
        await rotate(
          { referenceId, requestId: randomUUID(), expectedVersion: 1, material: value() },
          context
        );
        const nowMs = Date.now();
        const [source, stage] = side === 'source' ? [core, empty] : [empty, core];
        expect(() => assertServerRotationHistory(view(core), nowMs)).not.toThrow();
        expect(
          core
            .prepare(`UPDATE ${table} SET created_at=? WHERE reference_id=?`)
            .run(new Date(nowMs - 8 * 86400000).toISOString(), referenceId).changes
        ).toBe(1);
        expect(
          core
            .prepare(
              'SELECT count(*) FROM idempotency_requests WHERE response_id=? AND expires_at>?'
            )
            .pluck()
            .get(referenceId, new Date(nowMs).toISOString())
        ).toBe(2);
        const changes = () => stage.prepare('SELECT total_changes()').pluck().get();
        const before = changes();
        let transfers = 0;
        const transferReceipt = () => {
          transfers++;
        };
        const carry = stage.transaction(() => {
          const input = readServerRotationSource(view(source), nowMs, (receipt) => receipt);
          reconcileServerRotations(view(stage), input, { nowMs, transferReceipt });
        });
        const recovery = expect.objectContaining({ code: 'recovery_required' });
        expect.soft(() => assertServerRotationHistory(view(core), nowMs)).toThrow(recovery);
        if (side === 'source')
          expect
            .soft(() => readServerRotationSource(view(core), nowMs, () => null))
            .toThrow(recovery);
        expect.soft(() => carry()).toThrow(recovery);
        expect.soft(transfers).toBe(0);
        expect(changes()).toBe(before);
        if (table === 'vault_references') {
          // Even if the owner now names a different expired key, the live receipt still names this item.
          core
            .prepare(
              "UPDATE vault_references SET creation_request_json=json_set(creation_request_json,'$.requestKey',?) WHERE reference_id=?"
            )
            .run('b'.repeat(64), referenceId);
          expect(() => assertServerRotationHistory(view(core), nowMs)).toThrow(recovery);
        }
      } finally {
        empty.close();
      }
    })
);

it('ignores intact and pruned creation and rotation receipts at the last expiry (A-PRT-109)', () =>
  scenario(async ({ core, create, context, rotate }) => {
    const { referenceId } = await create();
    await rotate(
      { referenceId, requestId: randomUUID(), expectedVersion: 1, material: value() },
      context
    );
    const deadline = Date.parse(
      core
        .prepare('SELECT max(expires_at) FROM idempotency_requests WHERE response_id=?')
        .pluck()
        .get(referenceId) as string
    );
    const read = vi.fn();
    const check = () => {
      assertServerRotationHistory(view(core), deadline);
      const source = readServerRotationSource(view(core), deadline, read);
      reconcileServerRotations(view(core), source, { nowMs: deadline, transferReceipt: read });
      expect(read).not.toHaveBeenCalled();
    };
    check();
    expect(
      core.prepare('DELETE FROM idempotency_requests WHERE response_id=?').run(referenceId).changes
    ).toBe(2);
    check();
  }));

it.each(['preflight', 'commit'] as const)(
  'refuses a fresh rotation at %s over a boundary with an orphan live receipt (A-PRT-104/106)',
  (at) =>
    scenario(async ({ core, home, create, context, rotate, effects }) => {
      const { referenceId } = await create();
      await rotate(
        { referenceId, requestId: randomUUID(), expectedVersion: 1, material: value() },
        context
      );
      const before = await effects();
      const orphan = () =>
        core
          .prepare(
            'UPDATE vault_server_rotations SET request_key=NULL,input_hash=NULL,created_at=NULL WHERE reference_id=?'
          )
          .run(referenceId).changes;
      const client = getCoreStorageClient(home.dataRoot);
      const write = client.write.bind(client) as (...args: unknown[]) => Promise<never>;
      let writes = 0;
      let changed = at === 'preflight' ? orphan() : 0;
      const spy = vi.spyOn(client, 'write').mockImplementation(async (...args) => {
        if (
          (args[1] as { op: string }).op === vaultStorageOperations.ops.serverRotationCommand.op
        ) {
          writes++;
          if (at === 'commit' && writes === 1) changed = orphan();
        }
        return write(...args);
      });
      try {
        const request = {
          referenceId,
          requestId: randomUUID(),
          expectedVersion: 2,
          material: value(),
        };
        const result = await Promise.resolve(rotate(request, context)).then(
          () => null,
          (error: { code: string; status: number }) => ({ code: error.code, status: error.status })
        );
        expect(changed).toBe(1);
        expect(() => assertServerRotationHistory(view(core), Date.now())).toThrow();
        expect.soft(result).toEqual(unknown);
        expect.soft(writes).toBe(at === 'commit' ? 1 : 0);
        expect(await effects()).toEqual(before);
      } finally {
        spy.mockRestore();
      }
    })
);

it('admits a reviewed successor after the predecessor migration with no rotation receipt (A-PRT-104)', () =>
  scenario(async ({ core, create, context, rotate, restart }) => {
    const { referenceId } = await create();
    await rotate(
      { referenceId, requestId: randomUUID(), expectedVersion: 1, material: value() },
      context
    );
    // Reconstruct the pre-0012 fixture and run the real cutover SQL over its version-two item.
    expect(
      core.prepare('DELETE FROM idempotency_requests WHERE command_name=?').run(command).changes
    ).toBe(1);
    core.exec('DROP TABLE vault_server_rotations');
    core.exec(
      readFileSync(
        new URL('../../drizzle/core/0012_vault_server_rotations.sql', import.meta.url),
        'utf8'
      )
    );
    const db = await restart();
    assertServerRotationHistory(view(db), Date.now());
    await expect(
      rotate(
        { referenceId, requestId: randomUUID(), expectedVersion: 2, material: value() },
        context
      )
    ).resolves.toMatchObject({ currentVersion: 3, endedConnectorGrantIds: [] });
    expect(
      db
        .prepare(
          'SELECT material_version,request_key IS NULL AS boundary FROM vault_server_rotations ORDER BY material_version'
        )
        .all()
    ).toEqual([
      { material_version: 2, boundary: 1 },
      { material_version: 3, boundary: 0 },
    ]);
  }));

it('checks expiry at grant commit and does not apply new item expiry to an authorized replay (A-PRT-103/105, A-VLT-32)', () =>
  scenario(async ({ core, ops, home, create, context, caller, rotate, effects }) => {
    const { referenceId, currentVersion } = await create();
    const id = randomUUID();
    const issue = (
      expectedVersion: number,
      requestId: string,
      admission: AdmittedOperationContext = context
    ) =>
      ops['vault.server-mcp-grant-create'](
        {
          referenceId,
          requestId,
          connectorTarget: { ...connectorTarget(home.workspaceId), expectedVersion },
        },
        admission
      );
    const first = await issue(currentVersion, id);
    const next = await rotate(
      { referenceId, requestId: randomUUID(), expectedVersion: currentVersion, material: value() },
      context
    );
    expect(next.endedConnectorGrantIds).toEqual([first.grantId]);
    const before = await effects();
    let updates = 0;
    const expire = async () => {
      if (!updates)
        updates = core
          .prepare('UPDATE vault_references SET expires_at=? WHERE reference_id=?')
          .run(new Date(0).toISOString(), referenceId).changes;
    };
    await expect(
      issue(next.currentVersion, randomUUID(), { ...context, recheckAdmission: expire })
    ).rejects.toMatchObject({ code: 'vault_reference_inactive' });
    expect(updates).toBe(1);
    await expect(issue(next.currentVersion, randomUUID())).rejects.toMatchObject({
      status: 409,
      code: 'vault_reference_not_active',
    });
    const denied = { ...context, caller: { ...caller, isDeploymentAdministrator: false } };
    const recheckAdmission = vi.fn(async () => {
      throw new OperationError('forbidden', 'Authority withdrawn.', 403);
    });
    for (const expectedVersion of [currentVersion, next.currentVersion]) {
      await expect
        .soft(issue(expectedVersion, id, denied))
        .rejects.toMatchObject({ code: 'forbidden' });
      await expect(
        issue(expectedVersion, id, { ...context, recheckAdmission })
      ).rejects.toMatchObject({
        code: 'forbidden',
        status: 403,
      });
    }
    expect(recheckAdmission).toHaveBeenCalledTimes(2);
    await expect
      .soft(issue(currentVersion, id))
      .resolves.toMatchObject({ grantId: first.grantId, status: 'revoked' });
    await expect.soft(issue(next.currentVersion, id)).rejects.toMatchObject(conflict);
    await expect.soft(issue(currentVersion, randomUUID())).rejects.toMatchObject({
      code: 'vault_version_conflict',
      status: 409,
      details: { currentVersion: next.currentVersion, endedConnectorGrantIds: [] },
    });
    expect(await effects()).toEqual(before);
  }));

it.each(['source', 'stage'] as const)(
  'rejects an orphan live Server creation receipt on the %s even after withdrawal (A-PRT-105/106/109, A-STO-42)',
  (side) =>
    scenario(async ({ core, home, create, context, ops }) => {
      const path = join(home.dataRoot, 'before-create.sqlite');
      await core.backup(path);
      const empty = new Database(path);
      try {
        const { referenceId } = await create();
        await ops['vault.server-mcp-secret-revoke'](
          { referenceId, requestId: randomUUID() },
          context
        );
        const pair = core
          .prepare(`SELECT i.expires_at AS expiry FROM idempotency_requests i
        JOIN vault_references r ON r.reference_id=i.response_id
        WHERE r.reference_id=? AND r.status='revoked' AND r.current_version=1
          AND r.owner_scope='server' AND r.secret_kind='mcp-credential'
          AND i.command_name='vault.reference.create' AND i.response_kind='vault-reference'
          AND json_extract(i.scope_json,'$.commandName')='vault.server-mcp-secret-create'
          AND json_extract(i.scope_json,'$.owner')='core'
          AND i.request_key=json_extract(r.creation_request_json,'$.requestKey')
          AND i.input_hash=json_extract(r.creation_request_json,'$.inputHash') AND i.created_at=r.created_at
          AND NOT EXISTS (SELECT 1 FROM vault_material WHERE reference_id=r.reference_id)
          AND NOT EXISTS (SELECT 1 FROM vault_server_rotations WHERE reference_id=r.reference_id)`)
          .get(referenceId) as { expiry: string };
        const expiry = Date.parse(pair.expiry);
        const nowMs = expiry - 1;
        expect(nowMs).toBeGreaterThan(Date.now());
        assertServerRotationHistory(view(core), nowMs);
        let reads = 0;
        const take = (db: Database.Database, at: number) =>
          readServerRotationSource(view(db), at, (receipt) => {
            reads++;
            return receipt;
          });
        const intact = take(core, nowMs);
        expect(reads).toBe(1);
        reads = 0;
        reconcileServerRotations(view(core), intact, {
          nowMs,
          transferReceipt: () => {
            throw new Error('Unexpected transfer');
          },
        });
        expect(
          core.prepare('DELETE FROM vault_references WHERE reference_id=?').run(referenceId).changes
        ).toBe(1);
        expect(
          core
            .prepare(
              "SELECT expires_at FROM idempotency_requests WHERE command_name='vault.reference.create' AND response_id=?"
            )
            .pluck()
            .get(referenceId)
        ).toBe(pair.expiry);
        const [source, stage] = side === 'source' ? [core, empty] : [empty, core];
        const changes = () => stage.prepare('SELECT total_changes()').pluck().get();
        const before = changes();
        let transfers = 0;
        const carry = stage.transaction((at: number) => {
          reconcileServerRotations(view(stage), take(source, at), {
            nowMs: at,
            transferReceipt: () => {
              transfers++;
            },
          });
        });
        const recovery = expect.objectContaining({ code: 'recovery_required' });
        expect.soft(() => assertServerRotationHistory(view(core), nowMs)).toThrow(recovery);
        if (side === 'source') expect.soft(() => take(core, nowMs)).toThrow(recovery);
        expect.soft(() => carry(nowMs)).toThrow(recovery);
        expect(reads).toBe(0);
        expect(transfers).toBe(0);
        expect(changes()).toBe(before);
        for (const pruned of [false, true]) {
          if (pruned)
            expect(
              core.prepare('DELETE FROM idempotency_requests WHERE response_id=?').run(referenceId)
                .changes
            ).toBe(1);
          const beforeExpiryCheck = changes();
          assertServerRotationHistory(view(core), expiry);
          carry(expiry);
          expect(changes()).toBe(beforeExpiryCheck);
        }
        expect(reads).toBe(0);
        expect(transfers).toBe(0);
      } finally {
        empty.close();
      }
    })
);

it('accepts a pre-creation migration withdrawal and ignores unrelated receipt commands and scopes (A-PRT-102/109, A-VLT-30)', () =>
  scenario(async ({ core, home, create, ops, context }) => {
    const { referenceId } = await create();
    await ops['vault.server-mcp-secret-revoke']({ referenceId, requestId: randomUUID() }, context);
    const folder = join(home.dataRoot, 'before-creation-proof');
    cpSync(fileURLToPath(new URL('../../drizzle/core/', import.meta.url)), folder, {
      recursive: true,
    });
    const journalPath = join(folder, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8'));
    const [creation, rotation] = journal.entries.splice(11);
    expect(journal.entries.at(-1).tag).toBe('0010_rename_last_used_entry');
    expect([creation.tag, rotation.tag]).toEqual([
      '0011_vault_creation_request',
      '0012_vault_server_rotations',
    ]);
    writeFileSync(journalPath, JSON.stringify(journal));
    const old = new Database(':memory:');
    try {
      applyNativeScopeMigrations(old, 'core', folder);
      const names = old
        .prepare("SELECT name FROM pragma_table_info('vault_references')")
        .pluck()
        .all() as string[];
      const row = core
        .prepare(`SELECT ${names.join(',')} FROM vault_references WHERE reference_id=?`)
        .raw()
        .get(referenceId) as unknown[];
      old
        .prepare(`INSERT INTO vault_references VALUES(${names.map(() => '?').join(',')})`)
        .run(...row);
      applyNativeScopeMigrations(old, 'core');
      expect(
        old.prepare('SELECT status,creation_request_json FROM vault_references').get()
      ).toEqual({ status: 'revoked', creation_request_json: null });
      const nowMs = Date.now();
      const check = () => {
        assertServerRotationHistory(view(old), nowMs);
        const source = readServerRotationSource(view(old), nowMs, () => {
          throw new Error('Unrelated receipt');
        });
        reconcileServerRotations(view(old), source, {
          nowMs,
          transferReceipt: () => {
            throw new Error('Unexpected transfer');
          },
        });
      };
      check();
      const receipt = core
        .prepare(
          "SELECT * FROM idempotency_requests WHERE command_name='vault.reference.create' AND response_id=?"
        )
        .get(referenceId) as { scope_json: string; request_id: string };
      for (const [commandName, operation, owner] of [
        ['vault.reference.create', 'vault.secret-create', `workspace:${home.workspaceId}`],
        ['vault.reference.create', 'vault.user-secret-create', `user:${home.memberIds[0]}`],
        ['vault.grant.create', 'vault.server-mcp-grant-create', 'core'],
      ] as const) {
        const scope = { ...JSON.parse(receipt.scope_json), commandName: operation, owner };
        const other = {
          ...receipt,
          command_name: commandName,
          scope_json: JSON.stringify(scope),
          request_key: storageIdempotencyKey(commandName, receipt.request_id, scope),
          response_id: allocateEntityId(commandName === 'vault.grant.create' ? 'grant' : 'vault'),
          response_kind: commandName === 'vault.grant.create' ? 'vault-grant' : 'vault-reference',
        };
        const columns = Object.keys(other);
        old
          .prepare(
            `INSERT INTO idempotency_requests (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`
          )
          .run(...Object.values(other));
        check();
      }
    } finally {
      old.close();
    }
  }));

const receiptFaults = [
  ['creation', 'zero interval'],
  ['creation', 'offset'],
  ['creation', 'numeric scope'],
  ['creation', 'other scope with original key'],
  ['rotation', 'zero interval'],
  ['rotation', 'offset'],
] as const;

for (const side of ['source', 'stage'] as const) {
  it.each(receiptFaults)(
    `checks %s identity and lifetime before excluding an orphan on the ${side} (%s, A-PRT-102/106/109)`,
    (kind, fault) =>
      scenario(async ({ core, home, create, context, ops, rotate, caller, effects }) => {
        const path = join(home.dataRoot, 'counterpart.sqlite');
        const creation = kind === 'creation';
        if (creation) await core.backup(path);
        const { referenceId } = await create();
        const ledger = creation ? 'vault.reference.create' : command;
        if (creation) {
          await ops['vault.server-mcp-secret-revoke'](
            { referenceId, requestId: randomUUID() },
            context
          );
        } else {
          await rotate(
            { referenceId, requestId: randomUUID(), expectedVersion: 1, material: value() },
            context
          );
        }
        const receipt = core
          .prepare(
            `SELECT created_at AS start,expires_at AS expiry,scope_json AS scope,request_key AS key,request_id AS id FROM idempotency_requests WHERE response_id=? AND command_name=?`
          )
          .get(referenceId, ledger) as {
          start: string;
          expiry: string;
          scope: string;
          key: string;
          id: string;
        };
        const scope = JSON.parse(receipt.scope);
        expect(storageIdempotencyKey(ledger, receipt.id, scope)).toBe(receipt.key);
        const expiry = Date.parse(receipt.expiry);
        expect(expiry - Date.parse(receipt.start)).toBe(DEFAULT_IDEMPOTENCY_TTL_MS);
        const nowMs = expiry - 1;
        assertServerRotationHistory(view(core), nowMs);
        if (creation) {
          expect(
            core
              .prepare(
                "DELETE FROM vault_references WHERE reference_id=? AND current_version=1 AND status='revoked'"
              )
              .run(referenceId).changes
          ).toBe(1);
        } else {
          expect(
            core
              .prepare(
                'UPDATE vault_server_rotations SET request_key=NULL,input_hash=NULL,created_at=NULL WHERE reference_id=? AND material_version=2'
              )
              .run(referenceId).changes
          ).toBe(1);
          await core.backup(path);
        }
        const other = new Database(path);
        try {
          if (!creation)
            expect(
              other.prepare('DELETE FROM idempotency_requests WHERE request_key=?').run(receipt.key)
                .changes
            ).toBe(1);
          assertServerRotationHistory(view(other), nowMs);
          if (fault === 'offset' || fault === 'zero interval') {
            const offset = new Date(expiry - 3600000).toISOString().replace('Z', '-01:00');
            expect(Date.parse(offset)).toBe(expiry);
            expect(offset < new Date(nowMs).toISOString()).toBe(true);
            expect(
              core
                .prepare('UPDATE idempotency_requests SET expires_at=? WHERE request_key=?')
                .run(fault === 'offset' ? offset : receipt.start, receipt.key).changes
            ).toBe(1);
          } else {
            const changed =
              fault === 'numeric scope'
                ? { ...scope, owner: 0, commandName: 0 }
                : {
                    ...scope,
                    owner: `workspace:${home.workspaceId}`,
                    commandName: 'vault.secret-create',
                  };
            expect(storageIdempotencyKey(ledger, receipt.id, changed)).not.toBe(receipt.key);
            expect(
              core
                .prepare('UPDATE idempotency_requests SET scope_json=? WHERE request_key=?')
                .run(JSON.stringify(changed), receipt.key).changes
            ).toBe(1);
          }
          const [source, stage] = side === 'source' ? [core, other] : [other, core];
          const changes = () => stage.prepare('SELECT total_changes()').pluck().get();
          const recovery = expect.objectContaining({ code: 'recovery_required' });
          let reads = 0;
          let transfers = 0;
          const take = (at: number) =>
            readServerRotationSource(view(source), at, (receipt) => {
              if (source === core) reads++;
              return receipt;
            });
          const carry = stage.transaction((at: number) =>
            reconcileServerRotations(view(stage), take(at), {
              nowMs: at,
              transferReceipt: () => {
                transfers++;
              },
            })
          );
          const before = changes();
          expect.soft(() => assertServerRotationHistory(view(core), nowMs)).toThrow(recovery);
          if (side === 'source') expect.soft(() => take(nowMs)).toThrow(recovery);
          expect.soft(() => carry(nowMs)).toThrow(recovery);
          expect.soft(reads).toBe(0);
          expect(transfers).toBe(0);
          expect(changes()).toBe(before);
          if (fault === 'offset') {
            const beforeExpiry = changes();
            assertServerRotationHistory(view(core), expiry);
            carry(expiry);
            expect(transfers).toBe(0);
            expect(changes()).toBe(beforeExpiry);
          }
          if (!creation && side === 'source') {
            const registry = createStorageOperationRegistry([vaultStorageOperations]);
            const fields = JSON.parse(
              core
                .prepare('SELECT fields_json FROM vault_references WHERE reference_id=?')
                .pluck()
                .get(referenceId) as string
            );
            const input = {
              ownerScope: 'server',
              referenceId,
              requestId: randomUUID(),
              caller,
              actor: context.actorRef,
              fields,
              serverReplacement: { expectedVersion: 2, confirmedAccounts: [] },
            };
            const previous = await effects();
            try {
              vi.useFakeTimers({ toFake: ['Date'], now: nowMs });
              expect
                .soft(() =>
                  executeRegisteredStorageWrite(
                    registry,
                    core,
                    'core',
                    'core',
                    1,
                    vaultStorageOperations.ops.serverRotationCommand.op,
                    input,
                    { replayOnly: true }
                  )
                )
                .toThrow(recovery);
            } finally {
              vi.useRealTimers();
            }
            expect(await effects()).toEqual(previous);
          }
        } finally {
          other.close();
        }
      })
  );
}

it('checks the scoped rotation even when only its result names a different reference (A-PRT-102/106/109)', () =>
  scenario(async ({ core, create, context, caller, rotate, effects }) => {
    const target = await create();
    const independent = await create();
    const other = await create();
    const requestId = randomUUID();
    for (const item of [target, independent]) {
      await rotate(
        {
          referenceId: item.referenceId,
          requestId: item === target ? requestId : randomUUID(),
          expectedVersion: 1,
          material: value(),
        },
        context
      );
    }
    const receipt = () =>
      core
        .prepare(
          'SELECT request_key AS key, scope_json AS scope, response_id AS result, expires_at AS expiry FROM idempotency_requests WHERE command_name=? AND request_id=?'
        )
        .get(command, requestId) as { key: string; scope: string; result: string; expiry: string };
    const original = receipt();
    expect(original.result).toBe(target.referenceId);
    const scope = JSON.parse(original.scope);
    expect(scope.referenceId).toBe(target.referenceId);
    expect(storageIdempotencyKey(command, requestId, scope)).toBe(original.key);
    const expiry = Date.parse(original.expiry);
    const registry = createStorageOperationRegistry([vaultStorageOperations]);
    const fresh = randomUUID();
    const lookup = (
      referenceId: string,
      authority: AdmittedOperationContext['caller'] = caller
    ) => {
      const fields = JSON.parse(
        core
          .prepare('SELECT fields_json FROM vault_references WHERE reference_id=?')
          .pluck()
          .get(referenceId) as string
      );
      return executeRegisteredStorageWrite(
        registry,
        core,
        'core',
        'core',
        1,
        vaultStorageOperations.ops.serverRotationCommand.op,
        {
          ownerScope: 'server',
          referenceId,
          requestId: fresh,
          caller: authority,
          actor: context.actorRef,
          fields,
          serverReplacement: { expectedVersion: 2, confirmedAccounts: [] },
        },
        { replayOnly: true }
      );
    };
    const before = await effects();
    try {
      vi.useFakeTimers({ toFake: ['Date'], now: expiry - 1 });
      expect(lookup(target.referenceId).replayed).toBe(false);
      expect(lookup(independent.referenceId).replayed).toBe(false);
      expect(
        core
          .prepare(
            'UPDATE vault_server_rotations SET request_key=NULL,input_hash=NULL,created_at=NULL WHERE request_key=?'
          )
          .run(original.key).changes
      ).toBe(1);
      const recovery = expect.objectContaining({ code: 'recovery_required' });
      expect(() => lookup(target.referenceId)).toThrow(recovery);
      vi.setSystemTime(expiry);
      expect(lookup(target.referenceId).replayed).toBe(false);
      vi.setSystemTime(expiry - 1);
      const inspection = new Database(core.name);
      try {
        expect(
          inspection
            .prepare('UPDATE idempotency_requests SET response_id=? WHERE request_key=?')
            .run(other.referenceId, original.key).changes
        ).toBe(1);
      } finally {
        inspection.close();
      }
      expect(receipt()).toEqual({ ...original, result: other.referenceId });
      expect(() =>
        lookup(target.referenceId, { ...caller, isDeploymentAdministrator: false })
      ).toThrow(expect.objectContaining({ code: 'forbidden' }));
      expect.soft(() => lookup(target.referenceId)).toThrow(recovery);
      expect(lookup(independent.referenceId).replayed).toBe(false);
    } finally {
      vi.useRealTimers();
    }
    expect(await effects()).toEqual(before);
  }));
