import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { createApp } from '../app.js';
import { assertScopeAdmitted, scopeAdmissionFailures } from '../bootstrap/readiness.js';
import { FsStore } from '../lib/store.js';
import {
  admitIfIdle,
  raiseRecordedPendingRequest,
  recoverPendingRequestsAtBoot,
} from '../runtime/pending-request-flow.js';
import {
  pendingRequestItemId,
  readPendingRequest,
  validateCanonicalLoad,
} from '../runtime/pending-requests.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb } from '../storage/db.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import { StoredTurnV1Schema } from '../storage/retained-work-metadata-v1.js';
import { createDemoStore } from './demo-store.js';
import { ensureLocalUser } from './local-user.js';
import { operationRequest } from './operation-request.js';
import { recordWorkspaceOwnerMembership } from './workspace-membership.js';

// Separate processes cross actual native publication and acknowledgement boundaries.
const [mode, phase, retainedRoot] = process.argv.slice(2);
const dataRoot = retainedRoot ?? mkdtempSync(join(tmpdir(), 'pending-publication-crash-'));
const coreDb = openCoreDb(dataRoot);
applyMigrations(coreDb);
ensureLocalUser(coreDb);
const store = retainedRoot ? new FsStore({ dataRoot }) : await createDemoStore({ dataRoot });
const db = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
applyScopedMigrations(db);
if (retainedRoot) {
  if (phase === 'before-association' || phase === 'missing-turn') {
    if (phase === 'missing-turn') {
      db.sqlite
        .prepare(
          'UPDATE pending_requests SET publication_turn_id = ? WHERE publication_turn_id IS NOT NULL'
        )
        .run('tu_01890f3e-0000-7000-8000-000000000099');
    }
    // Raw retained rows: a held Workspace refuses Store reads, and its bytes must not change.
    const observe = () =>
      Object.fromEntries(
        (
          db.sqlite
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
            .pluck()
            .all() as string[]
        ).map((table) => [table, db.sqlite.prepare(`SELECT * FROM "${table}"`).raw().all()])
      );
    const before = observe();
    let recoveryCode: string | null = null;
    try {
      await recoverPendingRequestsAtBoot(store, {
        coreDb,
        openWorkspace: (id) => openWorkspaceDb(dataRoot, id),
      });
      // Boot holds the Workspace; its next dependent operation gets the typed refusal.
      assertScopeAdmitted(dataRoot, 'workspace', 'ws_00000000-0000-7000-8000-000000000001');
    } catch (error) {
      recoveryCode =
        error && typeof error === 'object' && 'code' in error ? String(error.code) : 'unexpected';
    }
    const held = scopeAdmissionFailures(dataRoot);
    console.log(JSON.stringify({ recoveryCode, held, before, after: observe() }));
    await shutdownControlStoreWorkerClient();
    db.sqlite.close();
    coreDb.sqlite.close();
    process.exit(0);
  }
  await recoverPendingRequestsAtBoot(store, {
    coreDb,
    openWorkspace: (id) => openWorkspaceDb(dataRoot, id),
  });
} else {
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
  });
  const app = createApp({ coreDb, store, dataRoot });
  const now = new Date().toISOString();
  const turn = await store.createTurn(
    'ws_00000000-0000-7000-8000-000000000001',
    'th_00000000-0000-7000-8000-000000000001',
    'Crash publication',
    { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
    null
  );
  for (let index = 0; index < 2; index++) {
    const requestId = `ap_crash_${index}`;
    await store.createItem({
      id: pendingRequestItemId(requestId, 'request'),
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: turn.id,
      type: 'approval-request',
      status: 'completed',
      approvalRequestId: requestId,
      title: 'Exact command',
      description: 'One command.',
      kind: 'permission',
      createdAt: now,
      completedAt: now,
    });
    await raiseRecordedPendingRequest(store, db.sqlite, {
      requestId,
      requestItemId: pendingRequestItemId(requestId, 'request'),
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      raisingTurnId: turn.id,
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
      approval: { kind: 'permission', title: 'Exact command', description: 'One command.' },
      governedIntent: { operation: 'fixture', index },
      now,
    });
  }
  const respond = (index: number) =>
    app.request(
      ...operationRequest(
        'approval.respond',
        { approvalRequestId: `ap_crash_${index}` },
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            threadId: 'th_00000000-0000-7000-8000-000000000001',
            turnId: turn.id,
            requestId: randomUUID(),
            decision: 'granted',
          }),
        }
      )
    );
  if (
    mode === 'invalidation' ||
    mode === 'shared-closeout' ||
    (mode === 'delivery' && phase === 'between')
  ) {
    for (let index = 0; index < 2; index++) {
      const response = await respond(index);
      if (response.status !== 200) throw new Error(await response.text());
    }
  }
  // Explicitly interrupted barrier is the reviewer's F4 entry point.
  if (mode !== 'invalidation') store.startPendingRequestDelivery(null);
  if (!(mode === 'delivery' && phase === 'between'))
    await store.updateTurn(turn.id, { status: 'completed', completedAt: now });
  if (mode === 'delivery' || mode === 'throw') {
    // Restore the concrete Pending services before the deciding response command.
    store.startPendingRequestDelivery({
      coreDb,
      openWorkspace: (id) => openWorkspaceDb(dataRoot, id),
    });
  }
  const client = getControlStoreWorkerClient();
  const pendingCommand = client.pendingCommand.bind(client);
  let awaitingAtomicReply: 'pending' | 'terminal' | null = null;
  /** Observes actual worker replies before the client consumes them; SQL is already committed. */
  const workerEmit = Worker.prototype.emit;
  Worker.prototype.emit = function (
    this: Worker,
    event: string | symbol,
    ...args: unknown[]
  ): boolean {
    const raw = args[0] as
      | { kind?: string; reply?: { status?: string; operation?: string } }
      | undefined;
    const reply = raw?.kind === 'core-write-reply' ? raw.reply : undefined;
    if (
      awaitingAtomicReply &&
      reply?.status === 'ok' &&
      reply.operation === awaitingAtomicReply &&
      phase !== 'between' &&
      mode !== 'throw' &&
      mode !== 'shared-closeout'
    ) {
      console.log(JSON.stringify({ dataRoot, boundary: 'native-commit-before-reply' }));
      process.exit(23);
    }
    return workerEmit.call(this, event, ...args);
  };
  /** Seeds adversarial retained history; the real native Turn-and-freeze packet has no association gap. */
  const retainMissingAssociation = async (record: unknown): Promise<never> => {
    const candidate = StoredTurnV1Schema.parse(record);
    store.startPendingRequestDelivery(null);
    await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      String(candidate.threadId),
      'Retained incomplete Pending publication',
      candidate.triggerActor,
      candidate.configVersion,
      {
        turnId: String(candidate.id),
        status: 'running',
        triggerSource: { kind: 'approval-resolution', summary: 'Incomplete Pending publication' },
      }
    );
    console.log(JSON.stringify({ dataRoot, boundary: 'retained-missing-association' }));
    process.exit(23);
  };
  /** Fails only after the actual FULL acknowledgement, before the publishing caller receives it. */
  const loseConsumerAcknowledgement = (): never => {
    if (mode === 'throw')
      throw new Error('Injected consumer acknowledgement loss after atomic Pending publication.');
    console.log(JSON.stringify({ dataRoot, boundary: 'native-reply-before-consumer' }));
    process.exit(23);
  };
  const products = client.products.bind(client);
  client.products = async (database, input) => {
    if (
      mode === 'delivery' &&
      phase === 'before-association' &&
      input.pending?.some((command) => command.action === 'freeze' && command.executor === 'person')
    )
      return retainMissingAssociation(
        input.products.find((product) => product.kind === 'turn')?.record
      );
    return products(database, input);
  };
  const terminal = client.terminal.bind(client);
  client.terminal = async (database, input) => {
    if (
      !['delivery', 'throw'].includes(mode!) ||
      !input.pending?.some((command) => command.action === 'delivery-prove')
    )
      return terminal(database, input);
    awaitingAtomicReply = 'terminal';
    await terminal(database, input);
    awaitingAtomicReply = null;
    return loseConsumerAcknowledgement();
  };
  client.pendingCommand = async (database, input) => {
    if ('plan' in input || !input.terminal || mode === 'shared-closeout')
      return pendingCommand(database, input);
    if (phase === 'before-association') return retainMissingAssociation(input.terminal.turn.record);
    awaitingAtomicReply = 'pending';
    await pendingCommand(database, input);
    awaitingAtomicReply = null;
    return loseConsumerAcknowledgement();
  };
  // A closeout is one grouped decision: the same boundaries apply to its plan's terminal group.
  const publishPendingPlan = store.publishPendingPlan.bind(store);
  store.publishPendingPlan = async (workspaceId, header, groups, turns) => {
    const terminal = groups
      .flatMap((group) =>
        group.kind === 'terminal'
          ? [group.input]
          : group.kind === 'pending' && group.input.terminal
            ? [group.input.terminal]
            : []
      )
      .at(-1);
    if (!terminal || mode === 'shared-closeout')
      return publishPendingPlan(workspaceId, header, groups, turns);
    if (phase === 'before-association') return retainMissingAssociation(terminal.turn.record);
    awaitingAtomicReply = 'pending';
    await publishPendingPlan(workspaceId, header, groups, turns);
    awaitingAtomicReply = null;
    return loseConsumerAcknowledgement();
  };
  if (mode === 'delivery' && phase === 'between')
    await store.updateTurn(turn.id, { status: 'completed', completedAt: now });
  if (mode === 'authority-closeout') {
    // The requester's current authority is lost: the idle Thread's admission closes both out.
    await admitIfIdle(
      store,
      {
        coreDb,
        openWorkspace: (id) => openWorkspaceDb(dataRoot, id),
        requesterAuthority: () => false,
      },
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001'
    );
    throw new Error('The authority-loss closeout did not reach its acknowledgement boundary.');
  }
  const response =
    mode === 'delivery' || mode === 'throw'
      ? await respond(0)
      : await app.request(
          ...operationRequest(
            'thread.archive',
            {
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
              threadId: 'th_00000000-0000-7000-8000-000000000001',
            },
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
                threadId: 'th_00000000-0000-7000-8000-000000000001',
                requestId: randomUUID(),
              }),
            }
          )
        );
  console.log(JSON.stringify({ responseStatus: response.status, dataRoot }));
}
const records = [0, 1]
  .map((index) => readPendingRequest(db.sqlite, `ap_crash_${index}`)!)
  .map((record) => ({
    requestId: record.requestId,
    delivery: record.delivery,
    state: record.state,
    resolution: record.resolution,
    publicationTurnId: record.publicationTurnId,
    invalidationTurnId: record.invalidationTurnId,
    status: (mode === 'invalidation' ? record.invalidationTurnId : record.publicationTurnId)
      ? store.getTurnById(
          (mode === 'invalidation' ? record.invalidationTurnId : record.publicationTurnId)!
        ).status
      : null,
    items: store
      .listThreadItems(
        'ws_00000000-0000-7000-8000-000000000001',
        'th_00000000-0000-7000-8000-000000000001'
      )
      .filter((item) => item.causationId === record.requestItemId)
      .map((item) => item.type),
    validation: validateCanonicalLoad(
      record,
      store.listThreadTurns(
        'ws_00000000-0000-7000-8000-000000000001',
        'th_00000000-0000-7000-8000-000000000001'
      )
    ),
  }));
console.log(JSON.stringify({ dataRoot, records }));
await shutdownControlStoreWorkerClient();
db.sqlite.close();
coreDb.sqlite.close();
