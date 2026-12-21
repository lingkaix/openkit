import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Worker as NativeWorker } from 'node:worker_threads';
import { Worker } from 'node:worker_threads';
import type { JsonOperationId } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { expect, onTestFinished, vi } from 'vitest';
import { initializeDefaultKnowledgeBaseId } from '../../config/knowledge-base.js';
import { FsStore } from '../../lib/store.js';
import { createOperationInvocation } from '../../operation-composition.js';
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID } from '../../test-support/local-user.js';
import {
  closeTestCoreDb,
  createTestCoreDb,
  createTestWorkspaceDb,
  initializeTestCore,
} from '../../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../../test-support/workspace-membership.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../control-store-worker-client.js';
import type {
  ControlSqlStatement,
  ControlWorkerCommand,
} from '../control-store-worker-protocol.js';
import { isCoreWriteWireCommandEnvelope } from '../core-write-ports.js';
import {
  type CoreWriteEntryObservation,
  observeCoreWriteEntry,
} from '../core-write-test-points.js';
import { getCoreWriteTestSeams } from '../core-write-test-seams.js';
import type { CoreDb } from '../db.js';
import {
  ensureLayout,
  ensureUserLayout,
  ensureWorkspaceLayout,
  userDbPath,
  workspaceDbPath,
} from '../fs-layout.js';
import { nativeProductScope } from '../workspace-file-records.js';

export type ControlStoreTestClient = ReturnType<typeof getControlStoreWorkerClient>;

export interface ControlStoreWorkspaceScope {
  readonly database: string;
  readonly path: string;
  readonly create: boolean;
  readonly initialize: 'workspace';
  readonly productOwner: { readonly kind: 'workspace'; readonly workspaceId: string };
  readonly dataRoot: string;
}

/** These roots have no independently admitted file publishers outside their native fixture. */
export function pauseFixturePublishers(): Promise<() => void> {
  return Promise.resolve(() => {});
}

/** Extracts the real command from a typed Core write wire envelope. */
export function postedCommand(frame: unknown): ControlWorkerCommand | undefined {
  if (!isCoreWriteWireCommandEnvelope(frame)) return;
  if (frame.operation !== frame.command.operation) throw new Error('Inconsistent operation');
  return frame.command as ControlWorkerCommand;
}

/**
 * Maps each posted Core write command `(databaseKey, commandId)` to its live `NativeWorker` host
 * handle without mocking `node:worker_threads`, so tests can terminate the exact paused worker
 * after queueing dependent holds or waiters.
 */
export function trackPostedWorkers() {
  const byCommand = new Map<string, NativeWorker>();
  const post = Worker.prototype.postMessage;
  const spy = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
    this: NativeWorker,
    frame: unknown,
    ...rest: unknown[]
  ) {
    if (isCoreWriteWireCommandEnvelope(frame)) {
      const command = frame.command as { database?: string };
      if (typeof command.database === 'string' && typeof frame.id === 'number') {
        byCommand.set(`${command.database}\u0000${frame.id}`, this);
      }
    }
    return (post as (this: NativeWorker, value: unknown, ...args: unknown[]) => void).call(
      this,
      frame,
      ...rest
    );
  });
  onTestFinished(() => spy.mockRestore());
  return {
    workerFor(databaseKey: string, commandId: number): NativeWorker {
      const worker = byCommand.get(`${databaseKey}\u0000${commandId}`);
      if (!worker) {
        throw new Error(`No posted worker recorded for ${databaseKey}#${commandId}.`);
      }
      return worker;
    },
    restore() {
      spy.mockRestore();
    },
  };
}

/** Reads the original attempt after real worker exit, before posting any successor. */
export function observeLostWrite(databaseKey: string) {
  const posts: CoreWriteEntryObservation[] = [];
  onTestFinished(
    observeCoreWriteEntry((event) => {
      if (event.kind === 'post' && event.databaseKey === databaseKey && event.operation === 'write')
        posts.push(event);
    })
  );
  return async (_writer: ReturnType<typeof getControlStoreWorkerClient>, committed: boolean) => {
    expect(posts).toHaveLength(1);
    const { originalKey, inputDigest } = posts[0]!;
    const evidence = await getCoreWriteTestSeams().readbackByOriginalKey({
      databaseKey,
      originalKey,
      inputDigest,
    });
    expect(evidence).toMatchObject(
      committed
        ? { kind: 'committed', originalKey, inputDigest }
        : { kind: 'still-unknown', originalKey, reason: 'decided-without-receipt' }
    );
  };
}

/** Reuses the existing native journal receipt table to observe this transport's real COMMIT boundary. */
export function nativeRequest(id: string): ControlSqlStatement[] {
  return [
    {
      mode: 'run',
      sql: "INSERT INTO idempotency_requests (request_key, command_name, request_id, scope_json, input_hash, response_kind, response_id, created_at, expires_at) VALUES (?, 'fixture', ?, '{}', 'fixture', 'thread', 'fixture', 'fixture', 'fixture')",
      parameters: [id, id],
      expectChanges: 1,
    },
  ];
}

/** A scalar metadata insert in an already owned native table, not a new product contract. */
export function metadata(id: string): ControlSqlStatement[] {
  return [
    {
      mode: 'run',
      sql: "INSERT INTO thread_read_receipts (workspace_id, thread_id, item_id) VALUES ('fixture', ?, 'it_019a0000-0000-5000-8000-000000000099')",
      parameters: [id],
      expectChanges: 1,
    },
  ];
}

/** Opens one standalone User database through the public ControlStoreWorkerClient. */
export async function standaloneUserFixture(
  layout: 'private' | 'data-root' = 'private'
): Promise<{ client: ControlStoreTestClient; path: string; root: string }> {
  const root = mkdtempSync(join(tmpdir(), 'control-client-'));
  onTestFinished(async () => {
    if (!client.isClosed) await shutdownControlStoreWorkerClient();
    rmSync(root, { recursive: true, force: true });
  });
  if (layout === 'data-root') {
    ensureLayout(root);
    ensureUserLayout(root, FIXTURE_LOCAL_USER_ID);
  }
  const path =
    layout === 'data-root' ? userDbPath(root, FIXTURE_LOCAL_USER_ID) : join(root, 'user.sqlite');
  const client = getControlStoreWorkerClient();
  await client.open({ database: 'user', path, create: true, initialize: 'user' });
  return { client, path, root };
}

/** Opens actual Workspace scope journals through the public ControlStoreWorkerClient. */
export async function poolFixture(size = 4): Promise<{
  client: ControlStoreTestClient;
  root: string;
  scope: (index: number) => ControlStoreWorkspaceScope;
}> {
  const root = mkdtempSync(join(tmpdir(), 'control-pool-'));
  onTestFinished(async () => {
    if (!client.isClosed) await shutdownControlStoreWorkerClient();
    rmSync(root, { recursive: true, force: true });
  });
  ensureLayout(root);
  const client = getControlStoreWorkerClient();
  const scopes = new Map<
    number,
    {
      database: string;
      path: string;
      create: boolean;
      initialize: 'workspace';
      productOwner: { kind: 'workspace'; workspaceId: string };
      dataRoot: string;
    }
  >();
  const scope = (index: number) => {
    let value = scopes.get(index);
    if (value === undefined) {
      const workspaceId = allocateEntityId('ws');
      ensureWorkspaceLayout(root, workspaceId);
      const path = workspaceDbPath(root, workspaceId);
      value = {
        database: `workspace:${path}`,
        path,
        create: true,
        initialize: 'workspace',
        productOwner: { kind: 'workspace', workspaceId },
        dataRoot: root,
      };
      scopes.set(index, value);
    }
    return value;
  };
  for (let index = 0; index < size; index += 1) await client.open(scope(index));
  return { client, root, scope };
}

/** Publishes real Workspace and Material commands without assembling synthetic receipts or rows. */
export async function productPoolFixture(): Promise<{
  client: ControlStoreTestClient;
  root: string;
  workspaces: Awaited<ReturnType<FsStore['createWorkspace']>>[];
  call: <K extends JsonOperationId>(workspaceId: string, id: K, input: object) => Promise<unknown>;
  coreDb: CoreDb;
  userId: string;
  store: FsStore;
}> {
  const root = mkdtempSync(join(tmpdir(), 'control-product-pool-'));
  initializeTestCore(root);
  const coreDb = createTestCoreDb(root);
  onTestFinished(async () => {
    if (!client.isClosed) await shutdownControlStoreWorkerClient();
    closeTestCoreDb(coreDb);
    rmSync(root, { recursive: true, force: true });
  });
  const userId = ensureLocalUser(coreDb);
  initializeDefaultKnowledgeBaseId({
    dataRoot: root,
    scope: { kind: 'server' },
    knowledgeBaseId: allocateEntityId('kb'),
  });
  const store = new FsStore({ dataRoot: root });
  const workspaces: Awaited<ReturnType<typeof store.createWorkspace>>[] = [];
  const client = getControlStoreWorkerClient();
  for (let index = 0; index < 4; index += 1) {
    const workspace = await store.createWorkspace(`Pool ${index}`);
    recordWorkspaceOwnerMembership({ coreDb, workspaceId: workspace.id, ownerUserId: userId });
    const scope = nativeProductScope(root, { kind: 'workspace', workspaceId: workspace.id });
    await client.open({
      database: `workspace:${scope.path}`,
      path: scope.path,
      dataRoot: root,
      create: false,
      initialize: 'workspace',
      productOwner: scope.owner,
      contentMount: scope.contentMount,
    });
    workspaces.push(workspace);
  }
  const invoke = createOperationInvocation({
    coreDb,
    store,
    dataRoot: root,
    inflightCommands: new WeakMap(),
    repositoryWorkspaceDb: (id) => {
      if (!workspaces.some((workspace) => workspace.id === id))
        throw new Error('Fixture Workspace is not admitted.');
      return createTestWorkspaceDb(root, id);
    },
  });
  const call = <K extends JsonOperationId>(workspaceId: string, id: K, input: object) =>
    invoke(id, { workspaceId, ...input }, { kind: 'public', actor: { kind: 'session', userId } });
  return { client, root, workspaces, call, coreDb, userId, store };
}
