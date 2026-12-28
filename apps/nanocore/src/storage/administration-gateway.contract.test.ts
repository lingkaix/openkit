import { randomUUID } from 'node:crypto';
import {
  type ActorRef,
  allocateEntityId,
  type Item,
  type Thread,
  type Turn,
} from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ADMINISTRATION_POLICY_PROPOSE_FAMILY,
  ADMINISTRATION_POLICY_PROPOSE_TOOL,
  admitBoundAdministrationToolCallInTx,
  clearCapabilityCallItemInTx,
  findCapabilityCallByIdInTx,
  finishBoundAdministrationToolCallInTx,
  finishCapabilityCallInTx,
  finishCapabilityCallOffMain,
  inspectBoundAdministrationToolCallInTx,
  linkCapabilityCallInTx,
  listCapabilityCallsOffMain,
  recoverRunningCapabilityCallsOffMain,
  restoreGatewayHistoryInTx,
  stampCapabilityCallSchemaSnapshotInTx,
  startCapabilityCallInTx,
  startCapabilityCallOffMain,
  verifyBoundAdministrationToolCallInTx,
  writeCapabilityCallCacheInTx,
  writeGatewayRouteLineageInTx,
} from '../capability/gateway-storage.js';
import { finishCapabilityCall, startCapabilityCall } from '../capability/usage-ledger.js';
import { decodeStoredItem, readStoredItem } from '../history/history-events.js';
import { serverCallItemId } from '../history/server-call-item.js';
import { workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn, recordTurn } from '../history/work-history-writes.js';
import { contentMount } from '../storage/content-body.js';
import type { StorageWriteTx } from '../storage/core-write-operation-table.js';
import { applyNativeScopeMigrations } from '../storage/migrate.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { StorageOperationRefusalError } from '../storage/storage-operation-refusal.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';

function wrapDbTx(db: Database.Database): StorageWriteTx {
  return {
    get: <T>(sql: string, ...params: unknown[]) => db.prepare(sql).get(...params) as T | undefined,
    all: <T>(sql: string, ...params: unknown[]) => db.prepare(sql).all(...params) as T[],
    run: (sql: string, ...params: unknown[]) => {
      const info = db.prepare(sql).run(...params);
      return { changes: info.changes, lastInsertRowid: info.lastInsertRowid };
    },
  };
}

function expectRefusal(fn: () => unknown, code: string, check?: string): void {
  try {
    fn();
    expect.unreachable(`Expected refusal ${code}`);
  } catch (error) {
    expect(error).toBeInstanceOf(StorageOperationRefusalError);
    const refusal = error as StorageOperationRefusalError;
    expect(refusal.code).toBe(code);
    if (check !== undefined) {
      expect(refusal.diagnostic?.check).toBe(check);
    }
  }
}

describe('Bound Administration Tool Gateway storage contracts (A-PRT-101–107, A-EVD-4/7/8)', () => {
  const fixtures: StorageFixture[] = [];

  afterEach(async () => {
    while (fixtures.length > 0) {
      await fixtures.pop()?.close();
    }
  });

  async function setupFixture() {
    const userId = allocateEntityId('usr');
    const fixture = createStorageFixture([userId]);
    fixtures.push(fixture);
    const owner = {
      scope: 'workspace' as const,
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
    };
    const history = workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);
    const tx = wrapDbTx(fixture.workspace);
    const agentId = 'internal-role:administration';
    const actor: ActorRef = { kind: 'agent', id: agentId, responsibleUserId: userId };
    const threadId = allocateEntityId('th');
    const turnId = allocateEntityId('tu');
    const startedAt = '2026-12-28T07:45:00.000Z';

    const thread: Thread = {
      id: threadId,
      owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
      name: 'Administration',
      preview: 'Administration',
      status: 'active',
      entryPath: 'conversation',
      visibility: 'private',
      privateOwnerUserId: userId,
      createdAt: startedAt,
      updatedAt: startedAt,
    };
    await createThread(history, thread);
    const turn: Omit<Turn, 'items' | 'status'> = {
      id: turnId,
      owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
      threadId,
      triggerActor: { kind: 'user', id: userId },
      agentId,
      error: null,
      configVersion: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    };
    await createTurn(history, {
      turn,
      preview: 'Administration proposal',
      start: true,
    });

    const openToolItem = (callId: string, itemId: string, now = startedAt): Item =>
      ({
        id: itemId,
        type: 'tool-call',
        ingress: 'tool',
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        threadId,
        turnId,
        status: 'in_progress',
        causationId: callId,
        createdAt: now,
        completedAt: null,
        server: null,
        tool: ADMINISTRATION_POLICY_PROPOSE_TOOL,
        arguments: null,
        result: null,
        error: null,
        durationMs: null,
      }) as Item;

    const putOpenToolItem = async (callId: string, itemId: string, now = startedAt) => {
      await recordTurn(history, turnId, {
        items: [openToolItem(callId, itemId, now)],
      });
    };

    return {
      fixture,
      owner,
      history,
      tx,
      userId,
      agentId,
      actor,
      threadId,
      turnId,
      startedAt,
      openToolItem,
      putOpenToolItem,
    };
  }

  it('inserts distinct calls for identical edits at distinct ordinals, verifies attribution, and hides private bindings from public reads', async () => {
    const { fixture, owner, tx, actor, agentId, threadId, turnId, startedAt } =
      await setupFixture();
    const sameInputHash = `sha256:${'1a'.repeat(32)}`;
    const firstReq = randomUUID();
    const secondReq = randomUUID();

    const first = admitBoundAdministrationToolCallInTx(tx, {
      workspaceId: fixture.workspaceId,
      threadId,
      turnId,
      stepOrdinal: 1,
      requestId: firstReq,
      invocationInputHash: sameInputHash,
      authorityActor: actor,
      now: startedAt,
    });
    expect(first.inserted).toBe(true);
    expect(first.call.itemId).toBe(serverCallItemId(first.call.callId));
    expect(first.call.family).toBe(ADMINISTRATION_POLICY_PROPOSE_FAMILY);
    expect(first.call.capabilityId).toBe(ADMINISTRATION_POLICY_PROPOSE_TOOL);
    expect(first.call.operation).toBe(ADMINISTRATION_POLICY_PROPOSE_TOOL);
    expect(first.call.agentId).toBe(agentId);
    expect(first.call.status).toBe('running');
    expect(first.call.finishAuditEventId).toBeNull();

    // Identical input hash at a distinct ordinal in the same Turn yields a second fresh call.
    const second = admitBoundAdministrationToolCallInTx(tx, {
      workspaceId: fixture.workspaceId,
      threadId,
      turnId,
      stepOrdinal: 3,
      requestId: secondReq,
      invocationInputHash: sameInputHash,
      authorityActor: actor,
      now: '2026-12-28T07:45:01.000Z',
    });
    expect(second.inserted).toBe(true);
    expect(second.call.callId).not.toBe(first.call.callId);
    expect(second.call.itemId).not.toBe(first.call.itemId);
    expect(second.call.stepOrdinal).toBe(3);

    // Verified read returns the bound call and refuses mismatched expectations.
    const verified = verifyBoundAdministrationToolCallInTx(tx, {
      workspaceId: fixture.workspaceId,
      callId: first.call.callId,
      threadId,
      turnId,
      itemId: first.call.itemId,
      requestId: firstReq,
      stepOrdinal: 1,
      invocationInputHash: sameInputHash,
      authorityActor: actor,
      agentId,
      expectedStatus: 'running',
    });
    expect(verified).toEqual(first.call);

    expectRefusal(
      () =>
        verifyBoundAdministrationToolCallInTx(tx, {
          workspaceId: fixture.workspaceId,
          callId: first.call.callId,
          stepOrdinal: 2,
        }),
      'recovery_required',
      'bound-call-ordinal-mismatch'
    );
    expectRefusal(
      () =>
        verifyBoundAdministrationToolCallInTx(tx, {
          workspaceId: fixture.workspaceId,
          callId: first.call.callId,
          expectedStatus: 'succeeded',
        }),
      'recovery_required',
      'bound-call-status-mismatch'
    );

    // Duplicate admission while running refuses recovery_required even with changed input (never reuses row).
    expectRefusal(
      () =>
        admitBoundAdministrationToolCallInTx(tx, {
          workspaceId: fixture.workspaceId,
          threadId,
          turnId,
          stepOrdinal: 1,
          requestId: firstReq,
          invocationInputHash: `sha256:${'2b'.repeat(32)}`,
          authorityActor: actor,
        }),
      'recovery_required',
      'running-unsettled'
    );

    // Public list exposes the call under family=workspace without leaking private binding columns.
    const listed = await listCapabilityCallsOffMain(owner, { family: 'workspace' });
    expect(listed.map((c) => c.id)).toEqual([first.call.callId, second.call.callId]);
    for (const call of listed) {
      expect('stepOrdinal' in call).toBe(false);
      expect('step_ordinal' in call).toBe(false);
      expect('invocationInputHash' in call).toBe(false);
      expect('invocation_input_hash' in call).toBe(false);
    }

    // Raw lookup still exposes the exact bound columns for reciprocal History verification.
    const raw = findCapabilityCallByIdInTx(tx, first.call.callId);
    expect(raw?.step_ordinal).toBe(1);
    expect(raw?.invocation_input_hash).toBe(sameInputHash);
  });

  it('settles conditionally once, classifies terminal match vs conflict, and blocks all generic mutators', async () => {
    const { fixture, owner, tx, actor, threadId, turnId, startedAt } = await setupFixture();
    const requestId = randomUUID();
    const hash = `sha256:${'3c'.repeat(32)}`;
    const otherHash = `sha256:${'4d'.repeat(32)}`;

    const { call } = admitBoundAdministrationToolCallInTx(tx, {
      workspaceId: fixture.workspaceId,
      threadId,
      turnId,
      stepOrdinal: 1,
      requestId,
      invocationInputHash: hash,
      authorityActor: actor,
      now: startedAt,
    });

    // Generic start/finish/link/clear/stamp/route-lineage/cache refuse bound calls.
    await expect(
      startCapabilityCall({
        workspaceDb: owner,
        workspaceId: fixture.workspaceId,
        authorityActor: actor,
        family: 'workspace',
        operation: ADMINISTRATION_POLICY_PROPOSE_TOOL,
        capabilityId: ADMINISTRATION_POLICY_PROPOSE_TOOL,
        redactionClass: 'metadata',
        requestId: randomUUID(),
      })
    ).rejects.toThrow(/Bound Administration Tool calls require governed/);
    expectRefusal(
      () =>
        startCapabilityCallInTx(tx, 'workspace', fixture.workspaceId, {
          context: {
            workspaceId: fixture.workspaceId,
            authorityActor: actor,
            family: 'workspace',
            operation: ADMINISTRATION_POLICY_PROPOSE_TOOL,
            capabilityId: ADMINISTRATION_POLICY_PROPOSE_TOOL,
            redactionClass: 'metadata',
            requestId: randomUUID(),
          },
        }),
      'invalid_request',
      'bound-call-requires-governed-admission'
    );
    expectRefusal(
      () =>
        startCapabilityCallInTx(tx, 'workspace', fixture.workspaceId, {
          callId: call.callId,
          context: {
            workspaceId: fixture.workspaceId,
            authorityActor: actor,
            family: 'llm',
            operation: 'responses',
            capabilityId: 'llm.responses',
            redactionClass: 'metadata',
            requestId: randomUUID(),
          },
        }),
      'capability_call_conflict',
      'bound-call-generic-start-forbidden'
    );
    await expect(
      startCapabilityCallOffMain(owner, {
        callId: call.callId,
        context: {
          workspaceId: fixture.workspaceId,
          authorityActor: actor,
          family: 'llm',
          operation: 'responses',
          capabilityId: 'llm.responses',
          redactionClass: 'metadata',
          requestId: randomUUID(),
        },
      })
    ).rejects.toThrow();
    expectRefusal(
      () => linkCapabilityCallInTx(tx, call.callId, { itemId: allocateEntityId('it') }),
      'capability_call_conflict',
      'bound-call-generic-link-forbidden'
    );
    expectRefusal(
      () => clearCapabilityCallItemInTx(tx, call.callId),
      'capability_call_conflict',
      'bound-call-generic-clear-forbidden'
    );
    expectRefusal(
      () => stampCapabilityCallSchemaSnapshotInTx(tx, call.callId, `mcs_${randomUUID()}`),
      'capability_call_conflict',
      'bound-call-generic-update-forbidden'
    );
    expectRefusal(
      () =>
        writeGatewayRouteLineageInTx(tx, {
          callId: call.callId,
          logicalModelId: 'default',
          entry: {
            kind: 'unavailable',
            routeMemberId: 'member-1',
            selectionReason: 'primary',
            failureKind: 'unsupported',
            unavailableReason: 'not_configured',
          },
        }),
      'capability_call_conflict',
      'bound-call-generic-update-forbidden'
    );
    expectRefusal(
      () =>
        writeCapabilityCallCacheInTx(tx, {
          workspaceId: fixture.workspaceId,
          callId: call.callId,
          runtimeCacheLineageRef: null,
          summary: 'attempted generic overwrite',
        }),
      'capability_call_conflict',
      'bound-call-generic-update-forbidden'
    );
    expectRefusal(
      () =>
        finishCapabilityCallInTx(tx, 'workspace', fixture.workspaceId, {
          callId: call.callId,
          status: 'succeeded',
        }),
      'capability_call_conflict',
      'bound-call-generic-finish-forbidden'
    );
    await expect(
      finishCapabilityCallOffMain(owner, { callId: call.callId, status: 'succeeded' })
    ).rejects.toThrow();
    await expect(
      finishCapabilityCall({ workspaceDb: owner, callId: call.callId, status: 'succeeded' })
    ).rejects.toThrow();

    // Conditional finish refuses mismatched attribution and leaves the call running.
    expectRefusal(
      () =>
        finishBoundAdministrationToolCallInTx(tx, {
          workspaceId: fixture.workspaceId,
          callId: call.callId,
          threadId,
          turnId,
          itemId: call.itemId,
          requestId,
          stepOrdinal: 1,
          invocationInputHash: otherHash,
          authorityActor: actor,
          status: 'succeeded',
          now: '2026-12-28T07:45:02.000Z',
        }),
      'capability_call_conflict',
      'bound-finish-attribution-mismatch'
    );
    expect(findCapabilityCallByIdInTx(tx, call.callId)?.status).toBe('running');

    // Exact conditional finish succeeds once and writes capability.finish Audit.
    const finished = finishBoundAdministrationToolCallInTx(tx, {
      workspaceId: fixture.workspaceId,
      callId: call.callId,
      threadId,
      turnId,
      itemId: call.itemId,
      requestId,
      stepOrdinal: 1,
      invocationInputHash: hash,
      authorityActor: actor,
      status: 'succeeded',
      now: '2026-12-28T07:45:02.000Z',
    });
    expect(finished.status).toBe('succeeded');
    expect(finished.finishAuditEventId).toBeTruthy();
    expect(finished.finishAuditOutcome).toBe('succeeded');

    // Second finish (conditional or generic) refuses rather than silently succeeding.
    expectRefusal(
      () =>
        finishBoundAdministrationToolCallInTx(tx, {
          workspaceId: fixture.workspaceId,
          callId: call.callId,
          threadId,
          turnId,
          itemId: call.itemId,
          requestId,
          stepOrdinal: 1,
          invocationInputHash: hash,
          authorityActor: actor,
          status: 'succeeded',
          now: '2026-12-28T07:45:03.000Z',
        }),
      'capability_call_conflict',
      'bound-call-already-finished'
    );
    expectRefusal(
      () =>
        finishCapabilityCallInTx(tx, 'workspace', fixture.workspaceId, {
          callId: call.callId,
          status: 'succeeded',
        }),
      'capability_call_conflict',
      'bound-call-generic-finish-forbidden'
    );

    // Inspection classifies exact terminal match vs semantic conflict, and re-admission never succeeds.
    expect(
      inspectBoundAdministrationToolCallInTx(tx, {
        workspaceId: fixture.workspaceId,
        turnId,
        stepOrdinal: 1,
        requestId,
        threadId,
        invocationInputHash: hash,
        authorityActor: actor,
      })
    ).toEqual({ kind: 'matched', terminal: true, call: finished });
    expect(
      inspectBoundAdministrationToolCallInTx(tx, {
        workspaceId: fixture.workspaceId,
        turnId,
        stepOrdinal: 1,
        requestId,
        threadId,
        invocationInputHash: otherHash,
        authorityActor: actor,
      })
    ).toEqual({ kind: 'conflict', call: finished, mismatch: 'invocation-input-hash' });

    expectRefusal(
      () =>
        admitBoundAdministrationToolCallInTx(tx, {
          workspaceId: fixture.workspaceId,
          threadId,
          turnId,
          stepOrdinal: 1,
          requestId,
          invocationInputHash: otherHash,
          authorityActor: actor,
        }),
      'idempotency_key_conflict',
      'bound-admit-invocation-input-hash'
    );
    expectRefusal(
      () =>
        admitBoundAdministrationToolCallInTx(tx, {
          workspaceId: fixture.workspaceId,
          threadId,
          turnId,
          stepOrdinal: 1,
          requestId,
          invocationInputHash: hash,
          authorityActor: actor,
        }),
      'capability_call_conflict',
      'bound-call-already-admitted'
    );

    // Unrelated ordinary Workspace LLM call continues to start and finish cleanly.
    const ordinary = await startCapabilityCall({
      workspaceDb: owner,
      workspaceId: fixture.workspaceId,
      authorityActor: actor,
      family: 'llm',
      operation: 'responses',
      capabilityId: 'llm.responses',
      providerRef: 'openai',
      serviceRef: 'llm-gateway',
      redactionClass: 'metadata',
      requestId: randomUUID(),
    });
    expect(ordinary.inserted).toBe(true);
    await finishCapabilityCall({ workspaceDb: owner, callId: ordinary.id, status: 'succeeded' });
  });

  it('requires recovery before mismatch on missing audit, legacy collision, and uncertain outcomes', async () => {
    const { fixture, tx, actor, threadId, turnId, startedAt } = await setupFixture();

    // 1. Legacy unbound collision on requestId takes precedence over changed input.
    const legacyCallId = allocateEntityId('cap');
    const legacyReqId = randomUUID();
    fixture.workspace
      .prepare(
        `INSERT INTO capability_calls (
           call_id, workspace_id, thread_id, turn_id, request_id,
           capability_id, family, operation, status, redaction_class, started_at, completed_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'workspace', ?, 'succeeded', 'metadata', ?, ?)`
      )
      .run(
        legacyCallId,
        fixture.workspaceId,
        threadId,
        turnId,
        legacyReqId,
        ADMINISTRATION_POLICY_PROPOSE_TOOL,
        ADMINISTRATION_POLICY_PROPOSE_TOOL,
        startedAt,
        '2026-12-28T07:45:01.000Z'
      );
    expect(
      inspectBoundAdministrationToolCallInTx(tx, {
        workspaceId: fixture.workspaceId,
        turnId,
        stepOrdinal: 1,
        requestId: legacyReqId,
        invocationInputHash: `sha256:${'5e'.repeat(32)}`,
      })
    ).toEqual({
      kind: 'recovery_required',
      reason: 'legacy-unbound-collision',
      callId: legacyCallId,
    });
    expectRefusal(
      () =>
        admitBoundAdministrationToolCallInTx(tx, {
          workspaceId: fixture.workspaceId,
          threadId,
          turnId,
          stepOrdinal: 1,
          requestId: legacyReqId,
          invocationInputHash: `sha256:${'5e'.repeat(32)}`,
          authorityActor: actor,
        }),
      'recovery_required',
      'legacy-unbound-collision'
    );
    expectRefusal(
      () =>
        verifyBoundAdministrationToolCallInTx(tx, {
          workspaceId: fixture.workspaceId,
          callId: legacyCallId,
        }),
      'recovery_required',
      'legacy-unbound-collision'
    );

    // 2. Uncertain terminal outcome (unknown) takes precedence over changed input.
    const uncertainReq = randomUUID();
    const originalHash = `sha256:${'6f'.repeat(32)}`;
    const changedHash = `sha256:${'70'.repeat(32)}`;
    const { call: uncertain } = admitBoundAdministrationToolCallInTx(tx, {
      workspaceId: fixture.workspaceId,
      threadId,
      turnId,
      stepOrdinal: 2,
      requestId: uncertainReq,
      invocationInputHash: originalHash,
      authorityActor: actor,
      now: startedAt,
    });
    const settledUnknown = finishBoundAdministrationToolCallInTx(tx, {
      workspaceId: fixture.workspaceId,
      callId: uncertain.callId,
      threadId,
      turnId,
      itemId: uncertain.itemId,
      requestId: uncertainReq,
      stepOrdinal: 2,
      invocationInputHash: originalHash,
      authorityActor: actor,
      status: 'unknown',
      errorCode: 'dispatch_reply_lost',
      now: '2026-12-28T07:45:02.000Z',
    });
    expect(
      inspectBoundAdministrationToolCallInTx(tx, {
        workspaceId: fixture.workspaceId,
        turnId,
        stepOrdinal: 2,
        requestId: uncertainReq,
        invocationInputHash: changedHash,
      })
    ).toEqual({
      kind: 'recovery_required',
      reason: 'uncertain-outcome',
      callId: uncertain.callId,
      call: settledUnknown,
    });
    expectRefusal(
      () =>
        admitBoundAdministrationToolCallInTx(tx, {
          workspaceId: fixture.workspaceId,
          threadId,
          turnId,
          stepOrdinal: 2,
          requestId: uncertainReq,
          invocationInputHash: changedHash,
          authorityActor: actor,
        }),
      'recovery_required',
      'uncertain-outcome'
    );

    // 3. Missing capability.admit Audit forces recovery_required even on changed input.
    const damagedReq = randomUUID();
    const { call: damaged } = admitBoundAdministrationToolCallInTx(tx, {
      workspaceId: fixture.workspaceId,
      threadId,
      turnId,
      stepOrdinal: 3,
      requestId: damagedReq,
      invocationInputHash: originalHash,
      authorityActor: actor,
      now: startedAt,
    });
    fixture.workspace
      .prepare('DELETE FROM audit_events WHERE capability_call_id = ?')
      .run(damaged.callId);
    expect(
      inspectBoundAdministrationToolCallInTx(tx, {
        workspaceId: fixture.workspaceId,
        turnId,
        stepOrdinal: 3,
        requestId: damagedReq,
        invocationInputHash: changedHash,
      })
    ).toEqual({
      kind: 'recovery_required',
      reason: 'missing-admit-audit',
      callId: damaged.callId,
    });
    expectRefusal(
      () =>
        verifyBoundAdministrationToolCallInTx(tx, {
          workspaceId: fixture.workspaceId,
          callId: damaged.callId,
        }),
      'recovery_required',
      'missing-admit-audit'
    );
  });

  it('seals open paired tool-call Items on restart recovery without reopening sealed Items or fabricating missing ones, and preserves bound calls on restore', async () => {
    const { fixture, owner, history, tx, actor, threadId, turnId, startedAt, putOpenToolItem } =
      await setupFixture();
    const wsOwner = { kind: 'workspace' as const, workspaceId: fixture.workspaceId };
    const contentRoot = contentMount(fixture.dataRoot, wsOwner).root;

    // Call 1: running bound call with an open paired tool-call Item.
    const req1 = randomUUID();
    const hash1 = `sha256:${'81'.repeat(32)}`;
    const admitted1 = admitBoundAdministrationToolCallInTx(tx, {
      workspaceId: fixture.workspaceId,
      threadId,
      turnId,
      stepOrdinal: 1,
      requestId: req1,
      invocationInputHash: hash1,
      authorityActor: actor,
      now: startedAt,
    });
    await putOpenToolItem(admitted1.call.callId, admitted1.call.itemId, startedAt);

    // Call 2: running bound call whose paired Item was already sealed as failed (must not be reopened).
    const req2 = randomUUID();
    const hash2 = `sha256:${'92'.repeat(32)}`;
    const admitted2 = admitBoundAdministrationToolCallInTx(tx, {
      workspaceId: fixture.workspaceId,
      threadId,
      turnId,
      stepOrdinal: 2,
      requestId: req2,
      invocationInputHash: hash2,
      authorityActor: actor,
      now: startedAt,
    });
    await putOpenToolItem(admitted2.call.callId, admitted2.call.itemId, startedAt);
    await recordTurn(history, turnId, {
      items: [
        {
          id: admitted2.call.itemId,
          type: 'tool-call',
          ingress: 'tool',
          owner: wsOwner,
          threadId,
          turnId,
          status: 'failed',
          causationId: admitted2.call.callId,
          createdAt: startedAt,
          completedAt: '2026-12-28T07:45:01.000Z',
          server: null,
          tool: ADMINISTRATION_POLICY_PROPOSE_TOOL,
          arguments: null,
          result: null,
          error: 'Already sealed before restart.',
          durationMs: 1000,
        } as Item,
      ],
    });

    // Call 3: running bound call with missing Item (recovery must NOT fabricate a replacement Item).
    const req3 = randomUUID();
    const hash3 = `sha256:${'a3'.repeat(32)}`;
    const admitted3 = admitBoundAdministrationToolCallInTx(tx, {
      workspaceId: fixture.workspaceId,
      threadId,
      turnId,
      stepOrdinal: 3,
      requestId: req3,
      invocationInputHash: hash3,
      authorityActor: actor,
      now: startedAt,
    });

    const recoveredCount = await recoverRunningCapabilityCallsOffMain(
      owner,
      new Date('2026-12-28T07:46:00.000Z')
    );
    expect(recoveredCount).toBe(3);

    // Call 1: call is unknown + finish Audit exists + paired Item sealed failed with restart message.
    const verified1 = verifyBoundAdministrationToolCallInTx(tx, {
      workspaceId: fixture.workspaceId,
      callId: admitted1.call.callId,
      expectedStatus: 'unknown',
    });
    expect(verified1.errorCode).toBe('capability_call_recovered_after_restart');
    expect(verified1.finishAuditOutcome).toBe('unknown');
    const item1Row = readStoredItem(tx, admitted1.call.itemId);
    expect(item1Row).toBeDefined();
    const item1 = decodeStoredItem({ tx, owner: wsOwner, contentRoot }, item1Row!);
    expect(item1.status).toBe('failed');
    expect(item1.type === 'tool-call' && item1.error).toContain('Core stopped before this call');

    // Late settlement after restart recovery refuses recovery_required.
    expectRefusal(
      () =>
        finishBoundAdministrationToolCallInTx(tx, {
          workspaceId: fixture.workspaceId,
          callId: admitted1.call.callId,
          threadId,
          turnId,
          itemId: admitted1.call.itemId,
          requestId: req1,
          stepOrdinal: 1,
          invocationInputHash: hash1,
          authorityActor: actor,
          status: 'succeeded',
          now: '2026-12-28T07:46:05.000Z',
        }),
      'recovery_required',
      'bound-call-already-uncertain'
    );

    // Call 2: sealed Item keeps its original error and revision untouched.
    const item2Row = readStoredItem(tx, admitted2.call.itemId);
    expect(item2Row).toBeDefined();
    const item2 = decodeStoredItem({ tx, owner: wsOwner, contentRoot }, item2Row!);
    expect(item2.status).toBe('failed');
    expect(item2.type === 'tool-call' && item2.error).toBe('Already sealed before restart.');
    expect(findCapabilityCallByIdInTx(tx, admitted2.call.callId)?.status).toBe('unknown');

    // Call 3: no replacement Item fabricated; call still marked unknown.
    expect(readStoredItem(tx, admitted3.call.itemId)).toBeUndefined();
    expect(findCapabilityCallByIdInTx(tx, admitted3.call.callId)?.status).toBe('unknown');

    // Native restore carries forward the bound unknown call and refuses contradictory binding drift.
    const stagedBackup = new Database(':memory:');
    try {
      applyNativeScopeMigrations(stagedBackup, 'workspace');
      const copyTx = wrapDbTx(stagedBackup);
      restoreGatewayHistoryInTx(copyTx, tx);
      const restored = findCapabilityCallByIdInTx(copyTx, admitted1.call.callId);
      expect(restored).toMatchObject({
        call_id: admitted1.call.callId,
        step_ordinal: 1,
        invocation_input_hash: hash1,
        status: 'unknown',
      });

      // Contradictory bound column in backup vs replaced history fails closed.
      stagedBackup
        .prepare('UPDATE capability_calls SET invocation_input_hash = ? WHERE call_id = ?')
        .run(`sha256:${'ff'.repeat(32)}`, admitted1.call.callId);
      expect(() => restoreGatewayHistoryInTx(copyTx, tx)).toThrow(/contradicts replaced history/);
    } finally {
      stagedBackup.close();
    }
  });
});
