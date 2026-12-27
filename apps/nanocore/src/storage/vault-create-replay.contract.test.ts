// openkit-test-platform: posix
import './db.js';
import { randomUUID } from 'node:crypto';
import { renameSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  type Caller,
  type Core,
  disposeCores,
  type Reply,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { openOperator, placeVaultKey } from '../test-support/stored-credentials.js';
import { keepCurrentVault } from '../vault/vault-port.js';
import { makeVaultHistoryInert } from '../vault/vault-portable.js';
import { controlStoreFor } from './control-store.js';
import { coreDbPath, userDbPath, workspaceDbPath, workspaceGenerationPath } from './fs-layout.js';
import { snapshotSqliteToPortableCopy, withReadOnlyTxInWorker } from './migrate.js';

let team: Awaited<ReturnType<typeof seedTeam>>;
let core: Core;
let operator: Caller;
beforeAll(async () => {
  team = await seedTeam();
  await placeVaultKey(team.dataRoot);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  operator = await openOperator(core, team.administrator);
});
afterAll(async () => {
  await disposeCores();
});

function result(reply: Reply, key: string): string {
  expect(reply.status, reply.body?.code).toBeLessThan(300);
  const id = reply.body[key];
  expect(typeof id).toBe('string');
  return id;
}

function command(scope: 'server' | 'workspace' | 'user') {
  const operation =
    scope === 'server'
      ? 'vault.server-mcp-secret-create'
      : scope === 'workspace'
        ? 'vault.secret-create'
        : 'vault.user-secret-create';
  const caller =
    scope === 'server'
      ? operator
      : scope === 'user'
        ? team.member.session
        : team.administrator.session;
  const owner = scope === 'workspace' ? { workspaceId: team.workspaceId } : {};
  const input = {
    ...owner,
    ...(scope === 'server' ? {} : { secretKind: 'api-key' }),
    material: randomUUID(),
  };
  const requestId = randomUUID();
  return {
    operation,
    caller,
    owner,
    input,
    requestId,
    send: (change: object = {}) => core.call(operation, { ...input, ...change }, caller, requestId),
  };
}

// A-PRT-101–109, A-VLT-6/23/30: compare identities and refusal codes, never print material.
it.each(['server', 'workspace', 'user'] as const)(
  'creates one %s item for concurrent requests and refuses different content',
  async (scope) => {
    const { send } = command(scope);
    const [first, second] = await Promise.all([send(), send()]);
    const id = result(first, 'referenceId');
    expect(result(second, 'referenceId')).toBe(id);
    expect(result(await send(), 'referenceId')).toBe(id);
    expect((await send({ material: randomUUID() })).body.code).toBe('idempotency_key_conflict');
    expect((await send({ displayName: 'another name' })).body.code).toBe(
      'idempotency_key_conflict'
    );
  }
);

async function permission(scope: 'workspace' | 'user') {
  const { workspaceId, administrator } = team;
  const referenceId = result(await command(scope).send(), 'referenceId');
  const share = scope === 'user';
  const requestId = randomUUID();
  const operation = share ? 'vault.share-create' : 'vault.grant-create';
  const key = share ? 'shareId' : 'grantId';
  const send = (changed = false) =>
    core.call(
      operation,
      {
        workspaceId,
        referenceId,
        ...(share
          ? { audience: changed ? 'workspace' : 'own-work' }
          : {
              destination: changed ? 'https://second.example.test' : 'https://tool.example.test',
            }),
      },
      share ? team.member.session : administrator.session,
      requestId
    );
  return { send, key, requestId };
}

it.each(['workspace', 'user'] as const)(
  'creates one %s grant or share and rejects a changed request',
  async (scope) => {
    const { send, key } = await permission(scope);
    const [first, second] = await Promise.all([send(), send()]);
    const id = result(first, key);
    expect(result(second, key)).toBe(id);
    expect(result(await send(), key)).toBe(id);
    expect((await send(true)).body.code).toBe('idempotency_key_conflict');
  }
);

it('isolates callers and Workspaces and never reveals a conflict before current authority (A-PRT-102)', async () => {
  const { input, operation, requestId, send } = command('workspace');
  const id = result(await send(), 'referenceId');
  const other = await core.call(operation, input, team.member.session, requestId);
  expect(result(other, 'referenceId')).not.toBe(id);
  expect((await core.call(operation, input, team.outsider.session, requestId)).status).toBe(403);
  const workspaceId = result(
    await core.call('workspace.create', { name: 'Another' }, team.administrator.session),
    'id'
  );
  const separate = await core.call(
    operation,
    { ...input, workspaceId },
    team.administrator.session,
    requestId
  );
  expect(result(separate, 'referenceId')).not.toBe(id);
  expect(result(await send(), 'referenceId')).toBe(id);
});

it('checks every field privately on an identical repeat (A-VLT-6/23)', async () => {
  const requestId = randomUUID();
  const item = randomUUID();
  const last = randomUUID();
  const send = (value: string) =>
    core.call(
      'vault.secret-create',
      {
        workspaceId: team.workspaceId,
        secretKind: 'api-key',
        fields: [
          { id: 'first', value: item },
          { id: 'second', value },
        ],
      },
      team.member.session,
      requestId
    );
  const id = result(await send(last), 'referenceId');
  expect(result(await send(last), 'referenceId')).toBe(id);
  expect((await send(randomUUID())).body.code).toBe('idempotency_key_conflict');
});

it('does not replay a later version or a withdrawn item as the original (A-PRT-106)', async () => {
  const { send, caller } = command('server');
  const referenceId = result(await send(), 'referenceId');
  result(
    await core.call(
      'vault.server-mcp-secret-rotate',
      { referenceId, material: randomUUID() },
      caller
    ),
    'referenceId'
  );
  expect((await send()).body.code).toBe('recovery_required');
  expect(
    (await core.call('vault.server-mcp-secret-revoke', { referenceId }, caller)).status
  ).toBeLessThan(300);
  expect((await send()).body.code).toBe('recovery_required');
});

const routes = ['server', 'workspace', 'user', 'grant', 'share'] as const;
async function creation(route: (typeof routes)[number]) {
  if (route === 'grant' || route === 'share') {
    const scope = route === 'grant' ? 'workspace' : 'user';
    const request = await permission(scope);
    return {
      ...request,
      scope,
      table: route === 'grant' ? 'vault_grants' : 'vault_shares',
      column: `${route}_id`,
    } as const;
  }
  const request = command(route);
  return {
    scope: route,
    table: 'vault_references',
    column: 'reference_id',
    key: 'referenceId',
    requestId: request.requestId,
    send: (changed = false) => request.send(changed ? { material: randomUUID() } : {}),
  };
}

it('keeps later creations through an earlier Workspace restore without a Core outcome (A-PRT-104/106, A-VLT-30)', async () => {
  const root = team.dataRoot;
  const candidate = join(root, 'prior.sqlite');
  const portable = join(root, 'portable.sqlite');
  await core.stop();
  const source = workspaceDbPath(root, team.workspaceId);
  snapshotSqliteToPortableCopy(source, candidate);
  core = await startCore({ dataRoot: root, mode: 'server', identified: true });
  const later = [];
  for (const route of routes) {
    const request = await creation(route);
    const id = result(await request.send(), request.key);
    later.push({ route, request, id });
  }
  await core.stop();
  // Only the Workspace is replaced. The Server transaction and the User owner keep their receipts.
  const kernel = new Database(coreDbPath(root));
  try {
    for (const { route, request } of later) {
      if (route === 'workspace' || route === 'grant')
        expect(
          kernel
            .prepare('DELETE FROM audit_events WHERE request_id=? AND outcome=?')
            .run(request.requestId, 'succeeded').changes
        ).toBe(1);
    }
  } finally {
    kernel.close();
  }
  const copy = new Database(candidate);
  try {
    withReadOnlyTxInWorker(source, (live) =>
      controlStoreFor(copy).write((tx) =>
        keepCurrentVault(tx, live, { restoreId: randomUUID(), now: new Date().toISOString() })
      )
    );
    for (const { route, request, id } of later) {
      if (request.scope !== 'workspace') continue;
      const { table, column } = request;
      expect(
        copy.prepare('SELECT 1 FROM idempotency_requests WHERE request_id=?').get(request.requestId)
      ).toBeUndefined();
      expect(
        copy
          .prepare(`SELECT creation_request_json IS NOT NULL FROM ${table} WHERE ${column}=?`)
          .pluck()
          .get(id)
      ).toBe(1);
      if (route === 'grant')
        expect(
          copy
            .prepare('SELECT ended_at IS NOT NULL FROM vault_grants WHERE grant_id=?')
            .pluck()
            .get(id)
        ).toBe(1);
    }
  } finally {
    copy.close();
  }
  snapshotSqliteToPortableCopy(candidate, portable, { scrubVault: makeVaultHistoryInert });
  const scrubbed = new Database(portable, { readonly: true });
  try {
    for (const table of ['vault_references', 'vault_grants'])
      expect(
        scrubbed.prepare(`SELECT 1 FROM ${table} WHERE creation_request_json IS NOT NULL`).get()
      ).toBeUndefined();
  } finally {
    scrubbed.close();
  }
  renameSync(source, join(root, 'replaced.sqlite'));
  renameSync(candidate, source);
  core = await startCore({ dataRoot: root, mode: 'server', identified: true });
  for (const { route, request, id } of later) {
    const reply = await request.send();
    const local = request.scope === 'workspace';
    if (local) expect.soft(reply.body.code, route).toBe('recovery_required');
    else expect.soft(result(reply, request.key), route).toBe(id);
    expect
      .soft((await request.send(true)).body.code, route)
      .toBe(local ? 'recovery_required' : 'idempotency_key_conflict');
  }
});

it('keeps the owner identity through restart, expiry, pruning and incomplete evidence (A-PRT-103/106/109)', async () => {
  await core.stop();
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  const examples = [];
  for (const route of routes) {
    for (const kind of [
      'live',
      'expired',
      'pruned',
      'missing',
      'unproved',
      'contradictory',
      'double',
      'expired-unproved',
      'expired-rotated',
    ] as const) {
      if (kind === 'expired-rotated' && (route === 'grant' || route === 'share')) continue;
      const request = await creation(route);
      const id = result(await request.send(), request.key);
      if (kind === 'expired-rotated') {
        const op =
          route === 'server'
            ? 'vault.server-mcp-secret-rotate'
            : route === 'user'
              ? 'vault.user-secret-rotate'
              : 'vault.secret-rotate';
        const target = route === 'workspace' ? { workspaceId: team.workspaceId } : {};
        const actor =
          route === 'server'
            ? operator
            : route === 'user'
              ? team.member.session
              : team.administrator.session;
        expect(
          result(
            await core.call(op, { ...target, referenceId: id, material: randomUUID() }, actor),
            'referenceId'
          )
        ).toBe(id);
      }
      examples.push({ route, scope: request.scope, kind, id, request });
    }
  }
  await core.stop();
  const root = team.dataRoot;
  const db = {
    server: new Database(coreDbPath(root)),
    workspace: new Database(workspaceDbPath(root, team.workspaceId)),
    user: new Database(userDbPath(root, team.member.userId)),
  };
  const start = new Date(Date.now() - 9 * 86400000).toISOString();
  const end = new Date(Date.now() - 2 * 86400000).toISOString();
  try {
    for (const { route, scope, kind, id, request } of examples) {
      const owner = db[scope];
      const key = request.requestId;
      const receipt = owner
        .prepare('SELECT response_id,response_json FROM idempotency_requests WHERE request_id=?')
        .get(key);
      expect(receipt).toEqual({ response_id: id, response_json: null });
      const { table, column } = request;
      const proof = owner
        .prepare(`SELECT creation_request_json FROM ${table} WHERE ${column}=?`)
        .pluck()
        .get(id) as string;
      const publicFacts = owner
        .prepare(
          'SELECT request_key AS requestKey,input_hash AS inputHash FROM idempotency_requests WHERE request_id=?'
        )
        .get(key);
      expect(JSON.parse(proof)).toEqual(publicFacts);
      if (kind === 'live') continue;
      if (kind.startsWith('expired') || kind === 'pruned') {
        owner
          .prepare('UPDATE idempotency_requests SET created_at=?,expires_at=? WHERE request_id=?')
          .run(start, end, key);
        owner.prepare(`UPDATE ${table} SET created_at=? WHERE ${column}=?`).run(start, id);
      }
      if (kind === 'unproved' || kind === 'expired-unproved')
        expect(
          owner.prepare(`UPDATE ${table} SET creation_request_json=NULL WHERE ${column}=?`).run(id)
            .changes
        ).toBe(1);
      if (kind === 'double') {
        const other = examples.find((entry) => entry.route === route && entry.kind === 'unproved')!;
        expect(
          owner
            .prepare(`UPDATE ${table} SET creation_request_json=? WHERE ${column}=?`)
            .run(proof, other.id).changes
        ).toBe(1);
      }
      if (kind === 'contradictory') {
        const other = examples.find((entry) => entry.route === route && entry.kind === 'live')!;
        owner
          .prepare('UPDATE idempotency_requests SET response_id=? WHERE request_id=?')
          .run(other.id, key);
      }
      if (kind === 'pruned' || kind === 'missing')
        owner.prepare('DELETE FROM idempotency_requests WHERE request_id=?').run(key);
    }
  } finally {
    for (const handle of Object.values(db)) handle.close();
  }
  core = await startCore({ dataRoot: root, mode: 'server', identified: true });
  for (const { route, kind, id, request } of examples) {
    const known = ['live', 'expired', 'pruned'].includes(kind);
    for (const changed of [false, true]) {
      const reply = await request.send(changed);
      const outcome =
        reply.status < 300
          ? reply.body[request.key] === id
            ? 'same'
            : 'duplicate'
          : reply.body.code;
      if (kind === 'expired-rotated') {
        expect.soft(outcome, `${route}-${kind}-${changed}`).toBe('idempotency_key_conflict');
        continue;
      }
      expect
        .soft(outcome, `${route}-${kind}-${changed}`)
        .toBe(known ? (changed ? 'idempotency_key_conflict' : 'same') : 'recovery_required');
    }
  }
});

it('publishes the earlier Workspace backup without repeating later Vault effects (A-PRT-104/106, A-VLT-30)', async () => {
  await core.stop();
  team = await seedTeam();
  const { dataRoot, workspaceId, administrator, owner, member } = team;
  await placeVaultKey(dataRoot);
  const start = () => startCore({ dataRoot, mode: 'server', identified: true });
  core = await start();
  operator = await openOperator(core, administrator);
  const backupId = 'wsbak_01a29bf6-0000-7000-8000-000000000001';
  const capture = await core.call(
    'workspace.backup-capture',
    { workspaceId, backupId, purpose: 'backup' },
    administrator.session
  );
  expect(capture.body.disposition, capture.body.code).toBe('sealed');
  const later: Array<{
    route: (typeof routes)[number];
    request: Awaited<ReturnType<typeof creation>>;
    id: string;
  }> = [];
  for (const route of routes) {
    const request = await creation(route);
    const reply = await request.send();
    const id = result(reply, request.key);
    later.push({ route, request, id });
  }
  await core.stop();
  // Construct the post-commit gap in this disposable deployment. No production path deletes Audit.
  const kernel = new Database(coreDbPath(dataRoot));
  try {
    for (const { route, request } of later) {
      if (route === 'workspace' || route === 'grant')
        expect(
          kernel
            .prepare('DELETE FROM audit_events WHERE request_id=? AND outcome=?')
            .run(request.requestId, 'succeeded').changes
        ).toBe(1);
    }
  } finally {
    kernel.close();
  }
  const inventory = () => {
    // Read the child process's publication, not the parent's previous selection.
    const server = new Database(coreDbPath(dataRoot), { readonly: true });
    const generation = server
      .prepare('SELECT active_db_generation FROM workspace_registry WHERE workspace_id=?')
      .pluck()
      .get(workspaceId) as number;
    expect(Number.isSafeInteger(generation)).toBe(true);
    const selected = workspaceGenerationPath(
      join(dataRoot, 'workspaces', workspaceId),
      workspaceId,
      generation
    );
    const db = {
      server,
      workspace: new Database(selected, { readonly: true }),
      user: new Database(userDbPath(dataRoot, member.userId), { readonly: true }),
    };
    try {
      return later.map(({ route, request, id }) => {
        const { scope, table, column } = request;
        const native = db[scope];
        const ids = native
          .prepare(`SELECT ${column} FROM ${table} ORDER BY ${column}`)
          .pluck()
          .all();
        expect(ids, route).toContain(id);
        const ended =
          route === 'grant' || route === 'share'
            ? native
                .prepare(`SELECT ended_at IS NOT NULL FROM ${table} WHERE ${column}=?`)
                .pluck()
                .get(id)
            : null;
        return { route, ids, ended, generation };
      });
    } finally {
      for (const native of Object.values(db)) native.close();
    }
  };
  const first = inventory();
  expect(first.find((item) => item.route === 'grant')?.ended).toBe(0);
  core = await start();
  const archive = await core.call('workspace.archive', { workspaceId }, owner.session);
  expect(archive.body.state, archive.body.code).toBe('archived');
  const restored = await core.call(
    'workspace.backup-restore',
    { workspaceId, backupId, acknowledgeLostSafety: true },
    administrator.session
  );
  expect(restored.body.disposition, restored.body.code).toBe('restored');
  await core.stop();
  const published = inventory();
  expect(published[0]!.generation).not.toBe(first[0]!.generation);
  expect(published.map((item) => item.ids)).toEqual(first.map((item) => item.ids));
  expect(published.find((item) => item.route === 'grant')?.ended).toBe(1);
  core = await start();
  for (const { route, request, id } of later) {
    const reply = await request.send();
    const local = request.scope === 'workspace';
    if (local) expect.soft(reply.body.code, route).toBe('recovery_required');
    else expect.soft(result(reply, request.key), route).toBe(id);
    expect
      .soft((await request.send(true)).body.code, route)
      .toBe(local ? 'recovery_required' : 'idempotency_key_conflict');
    if (route === 'share') {
      const shares = await core.call('vault.share-list', {}, member.session);
      const same = shares.body.items.filter((item: { shareId: string }) => item.shareId === id);
      expect(same).toHaveLength(1);
      expect(reply.body.status).toBe(same[0].status);
    }
  }
  await core.stop();
  expect(inventory()).toEqual(published);
});
