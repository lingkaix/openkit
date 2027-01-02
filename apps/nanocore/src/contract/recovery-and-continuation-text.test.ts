// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { allocateEntityId, type Item } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { filesSyncStorageOperations } from '../files/files-storage-operations.js';
import { workspaceHistory } from '../history/work-history.js';
import { createTurn, endTurn, recordTurn } from '../history/work-history-writes.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { type Core, disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { storageBesideCore } from '../test-support/storage-beside-core.js';

/*
 * A retained recovery that still needs a person is in attention.list until they abandon it
 * (docs/core/work-model.md, recovery choice). The record keeps the Thread, and that Thread
 * still takes a message. Search finds continuation text the caller may read, and not a status
 * note or a private Thread (A-POL-54, A-POL-111).
 */

let core: Core;
let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
});
afterAll(disposeCores);

const call = (operation: string, input: Readonly<Record<string, unknown>>, person = team.owner) =>
  core.call(operation, input, person.session, randomUUID());

async function claimRecovery(threadId: string): Promise<string> {
  const { dataRoot, workspaceId } = team;
  const packageSnapshotId = 'pkg_recovery';
  const hash = createHash('sha256').update(packageSnapshotId).digest('hex');
  const sandboxId = allocateEntityId('sbxi');
  const identity = {
    workspaceId,
    storageRef: allocateEntityId('wst'),
    scopeDigest: `sha256:${sha256Hex(JSON.stringify({ workspaceId }))}`,
    workSlot: 'slot_1',
    attachmentGeneration: 1,
    sandboxId,
    collectionId: `turn-end-${hash}`,
    launchId: allocateEntityId('launch'),
    threadId,
    turnId: allocateEntityId('tu'),
    packageSnapshotId,
  };
  const anchor = {
    attemptId: 'attempt-1',
    workspaceId,
    threadId: identity.threadId,
    turnId: identity.turnId,
    launchId: identity.launchId,
    packageSnapshotId,
    backendKind: 'codex',
    backendSessionId: sandboxId,
    sandboxBindingRef: 'bind-1',
    state: 'materialized' as const,
  };
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
  const written = await storageBesideCore(dataRoot).write(
    target,
    filesSyncStorageOperations.ops.capturePublish,
    {
      workspaceId,
      caller: CORE_CALLER,
      capture: { action: 'claim', identity, anchor },
      candidateBytes: null,
    }
  );
  if (written.value.kind !== 'recovery') {
    throw new Error('The capture claim did not keep a recovery.');
  }
  return written.value.record.id;
}

it('shows a retained recovery, and its Thread stays open until the person abandons it', async () => {
  const { workspaceId, owner, member, outsider } = team;
  const thread = ok(
    await call('thread.create', {
      workspaceId,
      name: 'Recovery notes',
      visibility: 'workspace',
    })
  ) as { id: string };
  const recordId = await claimRecovery(thread.id);
  const list = async (person = owner) =>
    ok(await call('attention.list', { workspaceId }, person)).items as {
      id: string;
      actions: { kind: string }[];
    }[];
  const row = (await list()).find((item) => item.id === `workspace-recovery:${recordId}`);
  expect(row).toMatchObject({
    kind: 'blocked_turn',
    title: 'Workspace recovery needs review',
    summary: 'A recovery is waiting. Abandon releases the retained backend and keeps the evidence.',
    source: {
      type: 'workspace_recovery',
      reconciliationRecordId: recordId,
      stateAfter: 'requires-human',
      requiredHumanDecision: 'inspect_recovery',
    },
  });
  expect(row!.actions.map((action) => action.kind).sort()).toEqual(['abort', 'open_artifact']);
  expect((await list(member)).some((item) => item.id === row!.id)).toBe(true);
  expect((await call('attention.list', { workspaceId }, outsider)).status).toBe(403);

  const retained = (
    ok(await call('sync.reconciliation-list', { workspaceId })).items as {
      id: string;
      stateAfter: string;
      retentionDecision: string;
      requiredHumanDecision: string | null;
      backendHandleSummary: { identity?: { threadId?: string } };
    }[]
  ).find((item) => item.id === recordId);
  expect(retained).toMatchObject({
    stateAfter: 'requires-human',
    retentionDecision: 'retain-backend',
    requiredHumanDecision: 'inspect_recovery',
  });
  expect(retained!.backendHandleSummary.identity?.threadId).toBe(thread.id);
  expect(ok(await call('thread.read', { workspaceId, threadId: thread.id })).id).toBe(thread.id);

  const noteId = randomUUID();
  expect(
    ok(
      await core.call(
        'thread.message-append',
        {
          workspaceId,
          threadId: thread.id,
          requestId: noteId,
          text: 'The notes stay open while recovery waits.',
        },
        owner.session,
        noteId
      )
    ).threadId
  ).toBe(thread.id);

  const requestId = randomUUID();
  expect(
    ok(
      await core.call(
        'sync.recovery-decide',
        {
          workspaceId,
          reconciliationRecordId: recordId,
          decision: 'abandon',
          requestId,
        },
        owner.session,
        requestId
      )
    ).reconciliationRecord
  ).toMatchObject({
    id: recordId,
    stateAfter: 'unrecoverable',
    retentionDecision: 'teardown-backend',
    requiredHumanDecision: null,
  });
  expect((await list()).some((item) => item.id === `workspace-recovery:${recordId}`)).toBe(false);
  expect(ok(await call('thread.read', { workspaceId, threadId: thread.id })).id).toBe(thread.id);
});

it('finds continuation text of a Turn, and not a status note or a private Thread', async () => {
  const { workspaceId, owner, member } = team;
  const shared = ok(
    await call('thread.create', { workspaceId, name: 'Shared notes', visibility: 'workspace' })
  );
  const mine = ok(await call('thread.create', { workspaceId, name: 'Private notes' }));
  const scope = workspaceHistory(team.dataRoot, workspaceId, CORE_CALLER);
  const now = new Date().toISOString();
  const digest = `sha256:${'ab'.repeat(32)}`;
  const place = async (threadId: string, text: string, status: boolean) => {
    const turnId = allocateEntityId('tu');
    const ownerRef = { kind: 'workspace' as const, workspaceId };
    await createTurn(scope, {
      turn: {
        id: turnId,
        owner: ownerRef,
        threadId,
        triggerActor: { kind: 'user', id: owner.userId },
        agentId: null,
        error: null,
        configVersion: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Notes',
      start: true,
    });
    const summaryId = allocateEntityId('it');
    const items: Item[] = [
      {
        id: summaryId,
        owner: ownerRef,
        threadId,
        turnId,
        type: 'context-summary',
        ingress: 'core',
        strategy: 'rolling',
        logicalModelId: 'continuation',
        status: 'completed',
        text,
        environmentDigest: digest,
        sourceRange: {
          firstItemId: allocateEntityId('it'),
          lastItemId: allocateEntityId('it'),
          itemCount: 1,
          sourceDigest: digest,
          evidenceDigest: digest,
        },
        createdAt: now,
        completedAt: now,
      },
    ];
    const statusId = allocateEntityId('it');
    if (status) {
      items.push({
        id: statusId,
        owner: ownerRef,
        threadId,
        turnId,
        type: 'status',
        level: 'info',
        title: 'quillwort status only',
        summary: 'A status note is not a message.',
        status: 'completed',
        createdAt: now,
        completedAt: now,
      });
    }
    await recordTurn(scope, turnId, { items });
    await endTurn(scope, turnId, { outcome: 'completed' });
    return { summaryId, statusId };
  };
  const kept = await place(shared.id, 'A quillwort grows in the shared notes.', true);
  const hidden = await place(mine.id, 'A moonwort grows in the private notes.', false);
  const ids = async (query: string, person = owner) =>
    (ok(await call('app.search', { query }, person)).items as { kind: string; id: string }[])
      .filter((item) => item.kind === 'item')
      .map((item) => item.id);

  expect(await ids('quillwort')).toEqual([kept.summaryId]);
  expect(await ids('quillwort', member)).toEqual([kept.summaryId]);
  expect(await ids('quillwort status')).toEqual([]);
  expect(await ids('moonwort')).toEqual([hidden.summaryId]);
  expect(await ids('moonwort', member)).toEqual([]);
});
