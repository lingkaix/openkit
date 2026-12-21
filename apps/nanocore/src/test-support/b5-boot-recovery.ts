import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { connect as connectHttp2 } from 'node:http2';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OperationId } from '@openkit/app-api-schemas';
import { expect } from 'vitest';
import type { FsStore } from '../lib/store.js';
import { mcpToolArgumentsContentDigest } from '../runtime/mcp-tool-schema-snapshots.js';
import { pendingRequestItemId } from '../runtime/pending-requests.js';
import {
  type CoreDb,
  openAdmittedWorkspaceReadDb,
  readDataRootDeploymentId,
  workspaceDbPath,
} from '../storage/db.js';
import { rebuildInvalidExistingWorkspaceDerivedIndexes } from '../storage/index-rebuild.js';
import { createTestAgentSetup, recordTestAgentEnvironmentPackage } from './agent-environment.js';
import {
  raiseSeedPendingRequest,
  readPendingRow,
  type WorkspaceEvidence,
  withSeedWorkspaceDb,
  workspaceEvidence,
  writePendingDisposition,
} from './boot-walk-evidence.js';
import { finishCapabilityCall, startCapabilityCall } from './capability-ledger.js';
import { testEntityId } from './entity-ids.js';
import { ensureLocalUser } from './local-user.js';
import { createApp } from './nanocore-app.js';
import { operationRequest } from './operation-request.js';
import { QUICK_CHAT_AGENT_ID } from './quick-chat.js';
import {
  closeTestCoreDb,
  closeWorkspaceProductReadHandles,
  createTestCoreDb,
  createTestStore,
  shutdownControlStoreWorkerClient,
} from './store.js';
import { recordWorkspaceOwnerMembership } from './workspace-membership.js';

const appRoot = fileURLToPath(new URL('../..', import.meta.url));
const faultPreload = fileURLToPath(new URL('../test-support/boot-walk-fault.cjs', import.meta.url));
const BOOT_DEADLINE_MS = 150_000;
/** Probe-then-bind can hand the same port to two parallel files. Retry only a taken listener. */
const LISTENER_BIND_ATTEMPTS = 8;
export const CASE_TIMEOUT_MS = 600_000;
export const COMPLETED_AT = '2026-09-22T00:00:00.000Z';
/** One Item body above the inline limit, so its retained bytes are a file-backed digest. */
export const LARGE_BODY = 'B5 file-backed body. '.repeat(4_000);
const children: ChildProcess[] = [];
const roots: string[] = [];

/** Real-Boot fault fixture: one Workspace read refused in Main, keyed by its own SQL and stack. */
export interface BootWalkFault {
  readonly workspaceId?: string;
  /** Exact database file the fault scopes to when no workspaceId is given (for example the Core database). */
  readonly database?: string;
  readonly fail?: string;
  readonly within?: string | readonly string[];
  readonly outside?: string | readonly string[];
  readonly after?: number;
  readonly times?: number;
  readonly miss?: boolean;
  readonly writer?: 'missing-head' | 'busy';
  readonly writerSql?: string;
  /** Substring form of writerSql: matches any statement whose text contains it, reads and writes. */
  readonly writerSqlIncludes?: string;
  readonly writerWithin?: string;
  readonly writerAfter?: number;
  readonly writerWatch?: boolean;
  readonly writerGoal?: string;
  readonly arm?: string;
  readonly live?: string | readonly string[];
  readonly shared?: boolean;
  readonly census?: 'walk' | 'lost';
  readonly label: string;
}

/** Statement text that the Assistant walk's active-Turn navigation read issues. */
export const ACTIVE_TURN_SQL = "status IN ('Queued', 'Running', 'Waiting', 'Cancelling') LIMIT 1";
/** Statement text of one Turn's Item or event page read, such as its transcript. */
export const TURN_ENTRIES_SQL =
  'FROM control_product_entries WHERE kind=? AND turn_id=? AND sequence>?';
/** Statement text of the Turn timeline page read. */
export const TURN_TIMELINE_SQL = 'WHERE thread_id=? AND admission_order>?';
/** Statement text that only the Pending Boot walk issues on a Workspace database. */
export const PENDING_WALK_SQL = 'SELECT request_id FROM pending_requests WHERE workspace_id=?';
/** Statement text of the Pending walk's association check, its first read of each Workspace. */
export const PENDING_ASSOCIATION_SQL =
  'SELECT request_id FROM pending_requests WHERE workspace_id = ?';
/** Statement text that only the MCP Boot walk issues on a Workspace database. */
export const MCP_WALK_SQL = "WHERE family = 'mcp'";
/** Statement text of a Workspace's own record read. */
export const WORKSPACE_RECORD_SQL = 'SELECT * FROM control_workspaces WHERE id=?';
/** Statement text of owner discovery's Turn selector, which scans every admitted Workspace. */
export const TURN_SELECTOR_SQL = 'SELECT schema_version,thread_id FROM control_turns WHERE id=?';
/** Statement text of owner discovery's Item selector, which scans every admitted Workspace. */
export const ITEM_SELECTOR_SQL =
  "SELECT schema_version,turn_id,identity_json FROM control_product_entries WHERE kind='item' AND id=? LIMIT 1";
/** Statement text of a Workspace's own Turn record read. */
export const TURN_RECORD_SQL = 'SELECT * FROM control_turns WHERE id=?';
/** Statement text of one Thread's Pending page read. */
export const PENDING_PAGE_SQL = 'WHERE workspace_id = ? AND thread_id = ?';
/** Statement text of the writer's own Thread read while it validates a Turn publication. */
export const WRITER_THREAD_SQL = 'SELECT * FROM control_threads WHERE id=?';
/**
 * Each Pending group the Boot tail decides in a Workspace writer's one grouped decision, with the
 * number of that writer's Thread reads that precede it: admission reads the Thread three times
 * (Thread CAS and graph validation), the close once, and the closed batch's successor then admits.
 */
export const PENDING_BOOT_POSTS = [
  { write: 'closeout', seed: 'agent-removed', writerAfter: 0 },
  { write: 'invalidation', seed: 'invalidated', writerAfter: 0 },
  { write: 'outcome admission', seed: 'outcome', writerAfter: 0 },
  { write: 'outcome close', seed: 'outcome', writerAfter: 3 },
  { write: 'outcome wake', seed: 'outcomes', writerAfter: 4 },
] as const;
/** Outcome Items 17 closed-out Worker denials publish on their one closeout Turn, two each. */
export const CLOSED_OUT_ITEMS = 34;
/** A user-input answer over the 64 KiB inline Item bound: its outcome Item is file-backed. */
export const LARGE_ANSWER_BYTES = 96 * 1024;
/** Retained Pending rows of the long-history gate: past one writer frame of census sources. */
export const HISTORY_SOURCES = 12_000;
/** A census longer than the reads one indexed history needs, so a scan per source shows. */
export const INDEXED_SOURCES = 64;
/** Agent named by seeded Worker approvals; no Boot configuration declares it. */
export const WORKER_AGENT_ID = 'agent_b5_worker';

/**
 * ARCH-REVIEW B5, docs/core/fault-tolerance.md "Attribute Boot recovery to its Workspace".
 * Each case boots the real NanoCore entry with both listeners configured. Workspace A fails
 * inside one Boot walk; the healthy Workspaces scanned before and after A are served.
 */

interface SeededRoot {
  readonly dataRoot: string;
  readonly workspaceIds: readonly string[];
  readonly ownerUserId: string;
  readonly actor: { readonly kind: 'user'; readonly id: string };
  appPort: number;
  nanoHostPort: number;
}

/** Creates Workspaces, returns them in Boot walk order and configures both listeners. */
export async function seedRoot(names: readonly string[]): Promise<SeededRoot> {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-b5-boot-'));
  roots.push(dataRoot);
  const store = createTestStore({ dataRoot });
  const coreDb = createTestCoreDb(dataRoot);
  try {
    const ownerUserId = ensureLocalUser(coreDb);
    const workspaceIds: string[] = [];
    for (const name of names) {
      const workspace = await store.createWorkspace(name);
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId: workspace.id });
      workspaceIds.push(workspace.id);
    }
    // Roles follow the sorted directory census, which is the Boot walk order.
    workspaceIds.sort();
    const seeded: SeededRoot = {
      dataRoot,
      workspaceIds,
      ownerUserId,
      actor: { kind: 'user', id: ownerUserId },
      appPort: 0,
      nanoHostPort: 0,
    };
    await assignListenerPorts(seeded);
    return seeded;
  } finally {
    closeTestCoreDb(coreDb);
    await shutdownControlStoreWorkerClient();
  }
}

/** Runs seeding or observation against a stopped root and releases every handle afterwards. */
export async function withSeedStore<T>(
  root: SeededRoot,
  use: (store: FsStore, coreDb: CoreDb) => Promise<T> | T
): Promise<T> {
  const store = createTestStore({ dataRoot: root.dataRoot });
  const coreDb = createTestCoreDb(root.dataRoot);
  let result: T;
  try {
    result = await use(store, coreDb);
  } finally {
    closeTestCoreDb(coreDb);
    await shutdownControlStoreWorkerClient();
    closeWorkspaceProductReadHandles(root.dataRoot);
  }
  // Boot's derived-index owner fills missing indexes before any walk; settle them so the
  // inventory isolates walk effects and still covers the index files.
  rebuildInvalidExistingWorkspaceDerivedIndexes(root.dataRoot);
  return result;
}

/** Leaves one command-owned Assistant Turn running, as a Core restart leaves it. */
export async function seedOrphanAssistantTurn(
  store: FsStore,
  root: SeededRoot,
  workspaceId: string
) {
  const thread = await store.createThread(workspaceId, 'Assistant conversation');
  const turn = await store.createTurn(workspaceId, thread.id, 'Hello', root.actor, null, {
    agentId: QUICK_CHAT_AGENT_ID,
    status: 'running',
  });
  return { threadId: thread.id, turnId: turn.id };
}

/** Leaves one claimed governed-intent grant unfinished, as a restart leaves its executor. */
export async function seedClaimedPending(store: FsStore, root: SeededRoot, workspaceId: string) {
  const coreDb = createTestCoreDb(root.dataRoot);
  try {
    return await withSeedWorkspaceDb(root.dataRoot, workspaceId, async (db) => {
      const app = createApp({ coreDb, store, dataRoot: root.dataRoot });
      const now = new Date().toISOString();
      const thread = await store.createThread(workspaceId, 'Pending approval');
      const turn = await store.createTurn(
        workspaceId,
        thread.id,
        'Needs approval',
        root.actor,
        null
      );
      const requestId = `ap_b5_${randomUUID().replaceAll('-', '')}`;
      const requestItemId = pendingRequestItemId(requestId, 'request');
      const approval = { title: 'Exact command', description: 'One command.' };
      await store.createItem({
        id: requestItemId,
        owner: { kind: 'workspace', workspaceId },
        threadId: thread.id,
        turnId: turn.id,
        type: 'approval-request',
        status: 'completed',
        approvalRequestId: requestId,
        ...approval,
        kind: 'permission',
        createdAt: now,
        completedAt: now,
      });
      await raiseSeedPendingRequest(store, db, {
        requestId,
        requestItemId,
        workspaceId,
        threadId: thread.id,
        raisingTurnId: turn.id,
        kind: 'approval',
        requesterKind: 'person',
        responsibleUserId: root.ownerUserId,
        approval: { kind: 'permission', ...approval },
        governedIntent: { operation: 'b5-fixture' },
        now,
      });
      const response = await app.request(
        ...operationRequest(
          'approval.respond',
          { approvalRequestId: requestId },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              workspaceId,
              threadId: thread.id,
              turnId: turn.id,
              requestId: randomUUID(),
              decision: 'granted',
            }),
          }
        )
      );
      expect(response.status, await response.clone().text()).toBe(200);
      // The governed-intent executor's own claim; the restart then leaves it unfinished.
      await store.applyPendingRequestCommand(workspaceId, {
        action: 'claim-command',
        workspaceId,
        threadId: thread.id,
        requestId,
        now: new Date().toISOString(),
      } as Parameters<FsStore['applyPendingRequestCommand']>[1]);
      await store.updateTurn(turn.id, { status: 'completed', completedAt: now });
      expect(readPendingRow(root.dataRoot, workspaceId, requestId)).toMatchObject({
        claim: 'claimed',
        disposition: null,
      });
      return { threadId: thread.id, turnId: turn.id, requestId };
    });
  } finally {
    closeTestCoreDb(coreDb);
  }
}

/**
 * Raises approvals under one running Turn per Workspace through the production raiser, decides
 * them through `approval.respond` while that Turn still runs, then completes every raising Turn.
 * One App serves every Workspace, so no later App start resumes an earlier freeze. `services`
 * names the Pending services bound at completion: `none` leaves every decided outcome for Boot,
 * and `frozen` binds storage without a Worker delivery owner, so each completion wake freezes its
 * Worker outcome Turn pending, as a Core stopped before its delivery owner started leaves it.
 */
export async function seedDecidedApprovals(
  store: FsStore,
  root: SeededRoot,
  workspaceIds: readonly string[],
  input: {
    readonly count?: number;
    readonly requesterKind: 'person' | 'worker';
    readonly decision: 'granted' | 'denied' | null;
    readonly governedIntent?: boolean;
    /** A person user-input request answered with this text instead of an approval. */
    readonly answer?: string;
    readonly services: 'none' | 'frozen';
  }
) {
  const coreDb = createTestCoreDb(root.dataRoot);
  try {
    const worker = input.requesterKind === 'worker';
    const responsibleUserId = root.ownerUserId;
    // The seeding Core still declares the Worker agent; Boot's configuration no longer does.
    const app = createApp({
      coreDb,
      store,
      dataRoot: root.dataRoot,
      ...(worker
        ? { agentManifests: [createTestAgentSetup({ agentId: WORKER_AGENT_ID }).manifest] }
        : {}),
    });
    const seeded: { threadId: string; raisingTurnId: string; requestIds: string[] }[] = [];
    for (const workspaceId of workspaceIds)
      await withSeedWorkspaceDb(root.dataRoot, workspaceId, async (db) => {
        const thread = await store.createThread(workspaceId, 'Pending outcome');
        const turn = await store.createTurn(
          workspaceId,
          thread.id,
          'Needs approval',
          root.actor,
          null,
          worker ? { agentId: WORKER_AGENT_ID } : {}
        );
        const requestIds: string[] = [];
        for (let index = 0; index < (input.count ?? 1); index++) {
          if (input.answer !== undefined) {
            requestIds.push(
              await seedAnsweredUserInput(store, app, db, {
                workspaceId,
                threadId: thread.id,
                turnId: turn.id,
                responsibleUserId,
                answer: input.answer,
              })
            );
            continue;
          }
          const requestId = `ap_b5_${randomUUID().replaceAll('-', '')}`;
          const requestItemId = pendingRequestItemId(requestId, 'request');
          const approval = { title: 'Exact command', description: 'One command.' };
          const now = new Date().toISOString();
          await store.createItem({
            id: requestItemId,
            owner: { kind: 'workspace', workspaceId },
            threadId: thread.id,
            turnId: turn.id,
            type: 'approval-request',
            status: 'completed',
            approvalRequestId: requestId,
            ...approval,
            kind: 'permission',
            createdAt: now,
            completedAt: now,
          });
          await raiseSeedPendingRequest(store, db, {
            requestId,
            requestItemId,
            workspaceId,
            threadId: thread.id,
            raisingTurnId: turn.id,
            kind: 'approval',
            requesterKind: input.requesterKind,
            responsibleUserId,
            approval: { kind: 'permission', ...approval },
            ...(input.governedIntent ? { governedIntent: { operation: 'b5-fixture' } } : {}),
            ...(worker
              ? {
                  agentId: WORKER_AGENT_ID,
                  call: {
                    serverId: 'echo',
                    catalogRevision: 'sha256:catalog',
                    schemaSnapshotId: 'snap_1',
                    toolName: 'echo',
                    canonicalArgumentsJson: JSON.stringify({ message: requestId }),
                    argumentsDigest: mcpToolArgumentsContentDigest({ message: requestId }),
                    packageDigest: null,
                    policyDecisionId: null,
                    authorizationContext: {
                      threadId: thread.id,
                      turnId: turn.id,
                      launchId: null,
                      agentId: WORKER_AGENT_ID,
                      responsibleUserId,
                      packageDigest: null,
                      policyDecisionId: null,
                    },
                  },
                }
              : {}),
            now,
          });
          if (input.decision) {
            const response = await app.request(
              ...operationRequest(
                'approval.respond',
                { approvalRequestId: requestId },
                {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    workspaceId,
                    threadId: thread.id,
                    turnId: turn.id,
                    requestId: randomUUID(),
                    decision: input.decision,
                  }),
                }
              )
            );
            expect(response.status, await response.clone().text()).toBe(200);
          }
          requestIds.push(requestId);
        }
        seeded.push({ threadId: thread.id, raisingTurnId: turn.id, requestIds });
      });
    store.startPendingRequestDelivery(
      input.services === 'frozen'
        ? // The same read opener Boot registers before the Pending walk.
          { openWorkspace: (id: string) => openAdmittedWorkspaceReadDb(root.dataRoot, id) }
        : null
    );
    for (const entry of seeded)
      await store.updateTurn(entry.raisingTurnId, {
        status: 'completed',
        completedAt: new Date().toISOString(),
      });
    return seeded;
  } finally {
    closeTestCoreDb(coreDb);
  }
}

/** Raises one person user-input request on a running Turn and answers it through its route. */
async function seedAnsweredUserInput(
  store: FsStore,
  app: ReturnType<typeof createApp>,
  db: Parameters<Parameters<typeof withSeedWorkspaceDb>[2]>[0],
  input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly responsibleUserId: string;
    readonly answer: string;
  }
): Promise<string> {
  const requestId = `uq_b5_${randomUUID().replaceAll('-', '')}`;
  const requestItemId = pendingRequestItemId(requestId, 'request');
  const questions = [
    {
      id: 'log',
      header: 'Log',
      question: 'Paste the full log.',
      options: null,
      isOther: true,
      isSecret: false,
    },
  ];
  const now = new Date().toISOString();
  const requestItem = await store.createItem({
    id: requestItemId,
    owner: { kind: 'workspace', workspaceId: input.workspaceId },
    threadId: input.threadId,
    turnId: input.turnId,
    type: 'user-input-request',
    status: 'completed',
    responsibleUserId: input.responsibleUserId,
    userInputRequestId: requestId,
    prompt: 'Paste the full log.',
    questions,
    createdAt: now,
    completedAt: now,
  });
  await raiseSeedPendingRequest(
    store,
    db,
    {
      requestId,
      requestItemId,
      workspaceId: input.workspaceId,
      threadId: input.threadId,
      raisingTurnId: input.turnId,
      kind: 'user-input',
      requesterKind: 'person',
      responsibleUserId: input.responsibleUserId,
      questions,
      now,
    },
    requestItem
  );
  const response = await app.request(
    ...operationRequest(
      'question.answer',
      { userInputRequestId: requestId },
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          requestId: randomUUID(),
          answers: { log: [input.answer] },
        }),
      }
    )
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return requestId;
}

/** Seeds every Workspace with the retained Pending state whose Boot tail issues one post. */
export async function seedPendingBootPost(
  root: SeededRoot,
  seed: (typeof PENDING_BOOT_POSTS)[number]['seed']
) {
  const seeded = await withSeedStore(root, (store) =>
    seedDecidedApprovals(store, root, root.workspaceIds, {
      services: 'none',
      // A waiting Worker approval whose agent Boot's configuration no longer declares.
      ...(seed === 'agent-removed'
        ? { requesterKind: 'worker', decision: null }
        : seed === 'invalidated'
          ? { requesterKind: 'person', decision: 'granted', governedIntent: true }
          : { requesterKind: 'person', decision: 'denied', count: seed === 'outcomes' ? 17 : 1 }),
    })
  );
  if (seed === 'invalidated')
    // Stopped retained state the closeout writer leaves when authority is lost before a claim.
    for (const [index, id] of root.workspaceIds.entries())
      expect(
        writePendingDisposition(
          root.dataRoot,
          id,
          seeded[index]!.requestIds[0]!,
          'denied-not-executed',
          'membership-revoked'
        )
      ).toBe(1);
  return seeded;
}

/** Records terminal MCP calls in one Turn; `existing` publishes the Item, optionally contradicting it. */
export async function seedMcpCalls(
  store: FsStore,
  root: SeededRoot,
  workspaceId: string,
  rows: readonly { readonly existing: boolean; readonly createdAt?: string }[]
) {
  const thread = await store.createThread(workspaceId, 'MCP backfill');
  const created = await store.createTurn(workspaceId, thread.id, 'Call MCP', root.actor, null, {
    startedAt: COMPLETED_AT,
  });
  // The retained AEP names this Item as the decided parent of every call in the Turn.
  const parentItemId = testEntityId('it', `it_b5_parent_${workspaceId.slice(-12)}`);
  await store.createItem({
    id: parentItemId,
    owner: { kind: 'workspace', workspaceId },
    threadId: thread.id,
    turnId: created.id,
    type: 'user-message',
    actor: root.actor,
    text: 'Call MCP',
    status: 'completed',
    createdAt: COMPLETED_AT,
    completedAt: COMPLETED_AT,
  });
  const turn = await store.updateTurn(created.id, {
    status: 'completed',
    completedAt: COMPLETED_AT,
  });
  const calls: { callId: string; itemId: string }[] = [];
  await withSeedWorkspaceDb(root.dataRoot, workspaceId, async (workspaceDb) => {
    try {
      for (const [index] of rows.entries()) {
        const suffix = `b5_${workspaceId.slice(-12)}_${index}`;
        const environmentPackage = await recordTestAgentEnvironmentPackage(workspaceDb, {
          itemId: parentItemId,
          suffix,
          triggerActor: turn.triggerActor,
          workspaceInputIds: [],
        });
        const callId = testEntityId('cap', `cap_${suffix}`);
        const itemId = testEntityId('it', `it_${suffix}`);
        await startCapabilityCall({
          agentId: 'agent_codex',
          launchId: environmentPackage.scope.launchId,
          authorityActor: turn.triggerActor,
          callId,
          capabilityId: 'mcp.call-tool',
          family: 'mcp',
          itemId,
          now: new Date(COMPLETED_AT),
          operation: 'mcp.call-tool',
          packageSnapshotId: environmentPackage.snapshotId,
          providerRef: 'echo',
          redactionClass: 'metadata-only',
          serviceRef: 'mcp-tool:echo',
          threadId: turn.threadId,
          turnId: turn.id,
          workspaceDb,
          workspaceId,
        });
        await finishCapabilityCall({
          callId,
          now: new Date(COMPLETED_AT),
          status: 'succeeded',
          workspaceDb,
        });
        calls.push({ callId, itemId });
      }
    } finally {
      await shutdownControlStoreWorkerClient();
    }
  });
  // The walk reads rows by (completed_at, call_id); all share completed_at, so roles follow call_id.
  calls.sort((left, right) =>
    left.callId < right.callId ? -1 : left.callId > right.callId ? 1 : 0
  );
  for (const [index, row] of rows.entries()) {
    if (!row.existing) continue;
    await store.publishSettledTurnItem({
      arguments: null,
      causationId: calls[index]!.callId,
      completedAt: COMPLETED_AT,
      createdAt: row.createdAt ?? COMPLETED_AT,
      durationMs: 0,
      error: null,
      id: calls[index]!.itemId,
      parentItemId,
      result: null,
      server: 'echo',
      status: 'completed',
      threadId: turn.threadId,
      tool: 'echo',
      turnId: turn.id,
      type: 'tool-call',
      owner: { kind: 'workspace', workspaceId },
    });
  }
  return { threadId: thread.id, turnId: turn.id, parentItemId, calls };
}

/**
 * Records one terminal MCP call with a missing Item in each of two Turns of one Thread: the first
 * Turn sealed, the second still running, as a stopped Core leaves them.
 */
export async function seedMcpCallsAcrossTurns(
  store: FsStore,
  root: SeededRoot,
  workspaceId: string
) {
  const thread = await store.createThread(workspaceId, 'MCP backfill');
  const turns: { turn: Awaited<ReturnType<FsStore['updateTurn']>>; parentItemId: string }[] = [];
  for (const [index, open] of [false, true].entries()) {
    const created = await store.createTurn(workspaceId, thread.id, 'Call MCP', root.actor, null, {
      startedAt: COMPLETED_AT,
    });
    const parentItemId = testEntityId('it', `it_b5_parent_${workspaceId.slice(-12)}_${index}`);
    await store.createItem({
      id: parentItemId,
      owner: { kind: 'workspace', workspaceId },
      threadId: thread.id,
      turnId: created.id,
      type: 'user-message',
      actor: root.actor,
      text: 'Call MCP',
      status: 'completed',
      createdAt: COMPLETED_AT,
      completedAt: COMPLETED_AT,
    });
    turns.push({
      turn: await store.updateTurn(
        created.id,
        open
          ? { agentId: 'agent_codex', status: 'running' }
          : { status: 'completed', completedAt: COMPLETED_AT }
      ),
      parentItemId,
    });
  }
  const calls: { callId: string; itemId: string; turnId: string }[] = [];
  await withSeedWorkspaceDb(root.dataRoot, workspaceId, async (workspaceDb) => {
    try {
      for (const [index, { turn, parentItemId }] of turns.entries()) {
        const suffix = `b5_turns_${workspaceId.slice(-12)}_${index}`;
        const environmentPackage = await recordTestAgentEnvironmentPackage(workspaceDb, {
          itemId: parentItemId,
          suffix,
          triggerActor: turn.triggerActor,
          workspaceInputIds: [],
        });
        const callId = testEntityId('cap', `cap_${suffix}`);
        const itemId = testEntityId('it', `it_${suffix}`);
        await startCapabilityCall({
          agentId: 'agent_codex',
          launchId: environmentPackage.scope.launchId,
          authorityActor: turn.triggerActor,
          callId,
          capabilityId: 'mcp.call-tool',
          family: 'mcp',
          itemId,
          now: new Date(COMPLETED_AT),
          operation: 'mcp.call-tool',
          packageSnapshotId: environmentPackage.snapshotId,
          providerRef: 'echo',
          redactionClass: 'metadata-only',
          serviceRef: 'mcp-tool:echo',
          threadId: turn.threadId,
          turnId: turn.id,
          workspaceDb,
          workspaceId,
        });
        // The walk reads rows by completion: the sealed Turn's call is published first.
        await finishCapabilityCall({
          callId,
          now: new Date(Date.parse(COMPLETED_AT) + index * 1000),
          status: 'succeeded',
          workspaceDb,
        });
        calls.push({ callId, itemId, turnId: turn.id });
      }
    } finally {
      await shutdownControlStoreWorkerClient();
    }
  });
  return { threadId: thread.id, calls };
}

/** Lists retained non-SQLite files at least as large as the file-backed body. */
export function largeFiles(directory: string): string[] {
  return readdirSync(directory, { recursive: true, encoding: 'utf8' }).filter((path) => {
    const stats = statSync(join(directory, path));
    return stats.isFile() && !path.includes('.sqlite') && stats.size >= LARGE_BODY.length;
  });
}

/** Compares path by path and table by table, so a changed retained byte names its owner. */
export function expectEvidenceUnchanged(
  dataRoot: string,
  workspaceId: string,
  original: WorkspaceEvidence
): void {
  const current = workspaceEvidence(dataRoot, workspaceId);
  expect(current.files).toEqual(original.files);
  expect(Object.keys(current.content)).toEqual(Object.keys(original.content));
  for (const [table, digest] of Object.entries(original.content))
    expect(current.content[table], `table ${table}`).toBe(digest);
}

interface RunningServer {
  readonly child: ChildProcess;
  readonly baseUrl: string;
  readonly nanoHostPort: number;
  readonly output: () => string;
  /** Boot's listener decision: both configured listeners bound, or Boot ended first. */
  readonly listening: boolean;
}

/** Boots the real entry and returns its listener decision; the test asserts that decision. */
export async function startServer(root: SeededRoot, fault?: BootWalkFault): Promise<RunningServer> {
  for (let attempt = 1; attempt <= LISTENER_BIND_ATTEMPTS; attempt += 1) {
    const child = spawnServer(root, fault);
    const output = capture(child);
    const listening = await waitFor(child, output, /App server is running on http:\/\//)
      .then(() => waitFor(child, output, /NanoHost server is running on http:\/\//))
      .then(
        () => true,
        () => false
      );
    if (listening || !(await takenListener(child, output)) || attempt === LISTENER_BIND_ATTEMPTS) {
      return {
        child,
        baseUrl: `http://127.0.0.1:${root.appPort}`,
        nanoHostPort: root.nanoHostPort,
        output,
        listening,
      };
    }
    await releaseFailedListener(child);
    await assignListenerPorts(root);
  }
  throw new Error('listener bind attempts exhausted');
}

/** Both configured listeners bound after Boot. */
export function expectListening(server: RunningServer): void {
  expect(server.listening, server.output()).toBe(true);
}

export async function stopServer(server: RunningServer): Promise<void> {
  await stopChild(server.child);
  children.splice(children.indexOf(server.child), 1);
}

export async function runUntilBootDecision(
  root: SeededRoot,
  fault?: BootWalkFault
): Promise<{
  exitCode: number | null;
  output: string;
  running: boolean;
  signal: NodeJS.Signals | null;
}> {
  for (let attempt = 1; attempt <= LISTENER_BIND_ATTEMPTS; attempt += 1) {
    const child = spawnServer(root, fault);
    const output = capture(child);
    const running = waitFor(child, output, /App server is running on http:\/\//).then(
      () => true,
      () => false
    );
    const exited = waitForExit(child).then(() => false);
    const decision = await Promise.race([running, exited]);
    if (decision || !(await takenListener(child, output)) || attempt === LISTENER_BIND_ATTEMPTS) {
      if (decision) await stopChild(child);
      return {
        exitCode: child.exitCode,
        output: output(),
        running: decision,
        signal: child.signalCode,
      };
    }
    await releaseFailedListener(child);
    await assignListenerPorts(root);
  }
  throw new Error('listener bind attempts exhausted');
}

function spawnServer(root: SeededRoot, fault?: BootWalkFault): ChildProcess {
  const env = { ...process.env };
  delete env.VITEST;
  delete env.BETTER_AUTH_SECRET;
  delete env.OPENKIT_TEST_BOOT_WALK_FAULT;
  env.OPENKIT_CORE_MODE = 'local';
  env.OPENKIT_BIND_HOST = '127.0.0.1';
  env.OPENKIT_DATA_ROOT = root.dataRoot;
  env.PORT = String(root.appPort);
  if (fault) {
    env.OPENKIT_TEST_BOOT_WALK_FAULT = JSON.stringify({
      ...fault,
      database: fault.workspaceId
        ? workspaceDbPath(root.dataRoot, fault.workspaceId)
        : fault.database,
    });
  }
  const child = spawn(
    process.execPath,
    [...(fault ? ['--require', faultPreload] : []), '--import', 'tsx', 'src/index.ts'],
    { cwd: appRoot, env, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  children.push(child);
  return child;
}

/** Readiness names A with the Boot stage and failed check, and product admission stays open. */
export async function expectHeld(server: RunningServer, workspaceId: string, cause: string) {
  expectListening(server);
  const reasons = await storageReasons(server);
  const reason = reasons.find((candidate) => candidate.blocks.includes(`workspace:${workspaceId}`));
  expect(reason, bootDecisionLines(server)).toMatchObject({
    code: 'storage.scope-quarantined',
    blocks: [`workspace:${workspaceId}`],
  });
  expect(reason!.message, bootDecisionLines(server)).toContain(
    `storage: workspace ${workspaceId}; ${cause}.`
  );
  // The existing typed refusal holds the dependent operation before any effect.
  for (const [id, body] of [
    ['workspace.read', { workspaceId }],
    ['thread.create', { workspaceId, requestId: randomUUID(), name: 'Held write' }],
  ] as const) {
    const refused = await operation(server.baseUrl, id, body);
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body).toMatchObject({ code: 'recovery_required' });
  }
}

export async function expectNotHeld(server: RunningServer, workspaceId: string) {
  expectListening(server);
  const reasons = await storageReasons(server);
  expect(JSON.stringify(reasons), bootDecisionLines(server)).not.toContain(
    `workspace:${workspaceId}`
  );
}

/** Boot's hold and fault lines, so a wrong attribution names its owner in the failure. */
export function bootDecisionLines(server: RunningServer): string {
  return server
    .output()
    .split('\n')
    .filter((line) => line.includes('Boot recovery held') || line.includes('[boot-walk-fault]'))
    .join('\n');
}

async function storageReasons(server: RunningServer) {
  const diagnostics = await operation(server.baseUrl, 'diagnostics.app', {});
  expect(diagnostics.status, `${JSON.stringify(diagnostics.body)}\n${server.output()}`).toBe(200);
  const boot = (
    diagnostics.body as {
      boot: {
        acceptingProductWork: boolean;
        subsystems: { storage: { reasons: { blocks: string[]; code: string; message: string }[] } };
      };
    }
  ).boot;
  expect(boot.acceptingProductWork).toBe(true);
  return boot.subsystems.storage.reasons;
}

/** Both listeners serve; each healthy Workspace performs an authorized read and write. */
export async function expectServed(
  server: RunningServer,
  workspaceIds: readonly string[],
  held: string | null
) {
  expectListening(server);
  for (const workspaceId of workspaceIds) {
    const read = await operation(server.baseUrl, 'workspace.read', { workspaceId });
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(read.body).toMatchObject({ id: workspaceId });
    const created = await operation(server.baseUrl, 'thread.create', {
      workspaceId,
      requestId: randomUUID(),
      name: 'Served write',
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
  }
  const reasons = await storageReasons(server);
  for (const workspaceId of workspaceIds)
    expect(JSON.stringify(reasons)).not.toContain(`workspace:${workspaceId}`);
  if (held) expect(JSON.stringify(reasons)).toContain(`workspace:${held}`);
  expect(await nanoHostResponseStatus(server.nanoHostPort)).toEqual(expect.any(Number));
}

/** Sends one POST on a NanoHost listener HTTP/2 session and reads its status and body. */
export function nanoHostPost(
  port: number,
  path: string,
  body: string
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const session = connectHttp2(`http://127.0.0.1:${port}`);
    session.once('error', reject);
    const request = session.request({
      ':method': 'POST',
      ':path': path,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    });
    let status = 0;
    let text = '';
    request.once('response', (headers) => {
      status = Number(headers[':status']);
    });
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      text += chunk;
    });
    request.once('end', () => {
      resolve({ status, body: text });
      session.close();
    });
    request.once('error', reject);
    request.end(body);
  });
}

/** Opens an HTTP/2 session on the NanoHost listener and reads one response status. */
function nanoHostResponseStatus(port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const session = connectHttp2(`http://127.0.0.1:${port}`);
    session.once('error', reject);
    const request = session.request({ ':method': 'GET', ':path': '/' });
    request.once('response', (headers) => {
      resolve(Number(headers[':status']));
      request.close();
      session.close();
    });
    request.once('error', reject);
    request.end();
  });
}

function capture(child: ChildProcess): () => string {
  let text = '';
  const append = (chunk: Buffer | string) => {
    text = `${text}${chunk}`.slice(-48_000);
  };
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);
  return () => text;
}

function waitFor(child: ChildProcess, output: () => string, pattern: RegExp): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = AbortSignal.timeout(BOOT_DEADLINE_MS);
    const finish = (error?: Error) => {
      deadline.removeEventListener('abort', onAbort);
      child.stdout?.off('data', onData);
      child.stderr?.off('data', onData);
      child.off('exit', onExit);
      if (error) reject(error);
      else resolve();
    };
    const onData = () => {
      if (pattern.test(output())) finish();
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      finish(new Error(`server exited code=${code ?? 'null'} signal=${signal ?? 'null'}`));
    };
    const onAbort = () => finish(new Error('boot deadline elapsed before the listener'));
    deadline.addEventListener('abort', onAbort);
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('exit', onExit);
    onData();
  });
}

function waitForExit(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const deadline = AbortSignal.timeout(BOOT_DEADLINE_MS);
    const onAbort = () => {
      child.off('exit', onExit);
      reject(new Error('boot deadline elapsed before the process exited'));
    };
    const onExit = () => {
      deadline.removeEventListener('abort', onAbort);
      resolve();
    };
    deadline.addEventListener('abort', onAbort);
    child.once('exit', onExit);
  });
}

function listenerConfig(dataRoot: string, nanoHostPort: number): string {
  const deploymentId = readDataRootDeploymentId(dataRoot);
  return JSON.stringify({
    schemaVersion: 1,
    nanohost: {
      bind: { host: '127.0.0.1', port: nanoHostPort },
      credentialRef: 'nanohost-transport:b5_fixture_host',
      credentialSlots: {
        A: { companionPath: '/fixture/a-companion', secretPath: '/fixture/a-secret' },
        B: { companionPath: '/fixture/b-companion', secretPath: '/fixture/b-secret' },
      },
      deploymentId,
      identityId: 'b5_fixture_host',
      rendezvousUrl: `http://127.0.0.1:${nanoHostPort}`,
    },
  });
}

/** Picks two free ports and rewrites the listener config. The child binds those ports, never 0. */
async function assignListenerPorts(root: SeededRoot): Promise<void> {
  const appPort = await findOpenPort();
  let nanoHostPort = await findOpenPort();
  while (nanoHostPort === appPort) nanoHostPort = await findOpenPort();
  root.appPort = appPort;
  root.nanoHostPort = nanoHostPort;
  writeFileSync(
    join(root.dataRoot, 'config', 'server.jsonc'),
    listenerConfig(root.dataRoot, nanoHostPort)
  );
}

function listenerBindConflict(output: string): boolean {
  return output.includes('EADDRINUSE') || output.includes('address already in use');
}

/** Stderr can arrive after exit. Read it before deciding the bind was taken. */
async function takenListener(child: ChildProcess, output: () => string): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) {
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.off('close', done);
        resolve();
      };
      const timer = setTimeout(done, 1_000);
      child.on('close', done);
      if (stdioEnded(child)) done();
    });
  }
  return listenerBindConflict(output());
}

function stdioEnded(child: ChildProcess): boolean {
  return (
    (!child.stdout || child.stdout.readableEnded) && (!child.stderr || child.stderr.readableEnded)
  );
}

async function releaseFailedListener(child: ChildProcess): Promise<void> {
  await stopChild(child);
  const index = children.indexOf(child);
  if (index >= 0) children.splice(index, 1);
}

function findOpenPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('expected a TCP port'));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

async function operation(
  baseUrl: string,
  id: OperationId,
  body: Record<string, unknown>
): Promise<{ body: unknown; status: number }> {
  // The shared projection moves a mutating command's requestId into its bound header.
  const [path, init] = operationRequest(id, {}, { body: JSON.stringify(body) });
  const response = await fetch(`${baseUrl}${path}`, init);
  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    parsed = { raw: text };
  }
  return { body: parsed, status: response.status };
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
  });
  child.kill('SIGTERM');
  const stopped = await Promise.race([
    exited.then(() => true),
    new Promise<boolean>((resolve) => {
      AbortSignal.timeout(10_000).addEventListener('abort', () => resolve(false));
    }),
  ]);
  if (!stopped && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await exited;
  }
}

/** Tracks a temporary root created inside a case for the owning file's cleanup. */
export function trackB5Root(root: string): void {
  roots.push(root);
}

/** Stops any child of the owning test file, releases Core handles, and removes its roots. */
export async function cleanupB5BootRecovery(): Promise<void> {
  for (const child of children.splice(0)) await stopChild(child);
  await shutdownControlStoreWorkerClient();
  for (const root of roots.splice(0)) {
    closeWorkspaceProductReadHandles(root);
    rmSync(root, { recursive: true, force: true });
  }
}
