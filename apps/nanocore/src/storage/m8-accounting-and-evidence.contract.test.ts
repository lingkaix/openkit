import { randomUUID } from 'node:crypto';
import type { AppUpdateStatusResponse } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { createAppUpdateOperationImplementations } from '../app-update/app-update-operations.js';
import type { AppUpdateHostCommand } from '../app-update/host-request.js';
import type { AppUpdateHostResult, AppUpdateHostTransport } from '../app-update/host-transport.js';
import {
  appendAuditEvent,
  listServerAuditEvents,
  listWorkspaceAuditEvents,
  prepareAuditEvent,
  projectPublicAuditEvent,
  readAuditPage,
} from '../audit-events.js';
import { gatewayCopy } from '../capability/gateway-copy.js';
import {
  ACTION_RECEIPT_EXTENSION_KEY,
  assertWorkerRawOutputFinalStatusOffMain,
  capabilityCallFromRow,
  listCapabilityCallsOffMain,
  listUsageRecordsOffMain,
  MAX_WORKER_RAW_OUTPUT_BYTES,
  observeWorkerRawOutputOffMain,
  readWorkerRawOutputOffMain,
  recoverRunningCapabilityCallsOffMain,
  settleWorkerRawOutputOffMain,
  stripActionReceiptResultFromRow,
  usageRecordFromRow,
  WorkerRawOutputAuthorityError,
  WorkerRawOutputBudgetExceededError,
} from '../capability/gateway-storage.js';
import {
  finishCapabilityCall,
  recordUsage,
  startCapabilityCall,
  writeGatewayRouteLineage,
} from '../capability/usage-ledger.js';
import type { CoreServices } from '../composition/core-module.js';
import { createGatewayModule } from '../composition/gateway.js';
import { actionApprovalOperations } from '../history/action-approval-operations.js';
import { workspaceHistory } from '../history/work-history.js';
import { createThread } from '../history/work-history-writes.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from './storage-caller.js';
import {
  createStorageFixture,
  type StorageFixture,
  seedFixtureUsers,
} from './test-support/storage-fixture.js';
import { WorkspaceCopy, type WorkspaceExportWriter } from './workspace-copy.js';

describe('M8 accounting, narrow budget boundaries, additive extensions, Audit projection, and App-update handoff contracts (A-MED-16/17/33-36, A-EVD-4/7/8/13/14/17/19/20, A-PRT-106, DA-2)', () => {
  const fixtures: StorageFixture[] = [];

  afterEach(async () => {
    while (fixtures.length > 0) {
      await fixtures.pop()?.close();
    }
  });

  function setupFixture(memberCount = 2) {
    const memberIds = Array.from({ length: memberCount }, () => allocateEntityId('usr'));
    const fixture = createStorageFixture(memberIds);
    fixtures.push(fixture);
    const owner = {
      scope: 'workspace' as const,
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
    };
    const coreOwner = {
      scope: 'core' as const,
      dataRoot: fixture.dataRoot,
    };
    return { fixture, memberIds, owner, coreOwner };
  }

  function makeUserContext(userId: string): AdmittedOperationContext {
    return {
      caller: { kind: 'user', userId, isDeploymentAdministrator: false },
      actor: { kind: 'user', userId, isDeploymentAdministrator: false },
      actorRef: { kind: 'user', id: userId },
      requestId: randomUUID(),
    } as unknown as AdmittedOperationContext;
  }

  function createMinimalGateway(dataRoot: string) {
    return createGatewayModule({
      dataRoot,
      vault: { backend: () => null },
    } as unknown as CoreServices);
  }

  it('A-MED-16/33/34/36, A-EVD-8/20: enforces Workspace llm.decision 2,000/UTC-day last-unit admission, replay at capacity, restart durability, UTC rollover, and Server fail-closed refusal', async () => {
    const { fixture, memberIds, owner, coreOwner } = setupFixture(1);
    const memberId = memberIds[0]!;
    const dayOne = new Date('2026-12-28T10:00:00.000Z');
    const dayTwo = new Date('2026-12-29T00:00:01.000Z');

    // Seed 1,999 committed Workspace llm.decision calls on dayOne through the owner operation so #2,000 is the exact last unit.
    const batchSize = 50;
    for (let seeded = 0; seeded < 1999; seeded += batchSize) {
      const count = Math.min(batchSize, 1999 - seeded);
      await Promise.all(
        Array.from({ length: count }, async () => {
          const seededCall = await startCapabilityCall({
            workspaceDb: owner,
            workspaceId: fixture.workspaceId,
            authorityActor: { kind: 'user', id: memberId },
            family: 'llm',
            operation: 'decision',
            capabilityId: 'llm.decision',
            providerRef: 'openai',
            serviceRef: 'security-review',
            redactionClass: 'metadata-only',
            requestId: randomUUID(),
            now: dayOne,
          });
          await finishCapabilityCall({
            workspaceDb: owner,
            callId: seededCall.id,
            status: 'succeeded',
            now: dayOne,
          });
        })
      );
    }

    // Call #2,000 (exact last unit) must succeed.
    const lastUnitRequestId = randomUUID();
    const lastUnitCall = await startCapabilityCall({
      workspaceDb: owner,
      workspaceId: fixture.workspaceId,
      authorityActor: { kind: 'user', id: memberId },
      family: 'llm',
      operation: 'decision',
      capabilityId: 'llm.decision',
      providerRef: 'openai',
      serviceRef: 'security-review',
      redactionClass: 'metadata-only',
      requestId: lastUnitRequestId,
      now: dayOne,
    });
    expect(lastUnitCall.inserted).toBe(true);

    // Call #2,001 on the same UTC day must fail closed with security_review_budget_exhausted
    // and write no new call row or capability.admit Audit event.
    const overLimitRequestId = randomUUID();
    await expect(
      startCapabilityCall({
        workspaceDb: owner,
        workspaceId: fixture.workspaceId,
        authorityActor: { kind: 'user', id: memberId },
        family: 'llm',
        operation: 'decision',
        capabilityId: 'llm.decision',
        providerRef: 'openai',
        serviceRef: 'security-review',
        redactionClass: 'metadata-only',
        requestId: overLimitRequestId,
        now: dayOne,
      })
    ).rejects.toMatchObject({ code: 'security_review_budget_exhausted' });

    const countAfterRefusal = (
      fixture.workspace
        .prepare(
          "SELECT COUNT(*) AS count FROM capability_calls WHERE capability_id = 'llm.decision'"
        )
        .get() as { count: number }
    ).count;
    expect(countAfterRefusal).toBe(2000);
    const refusedAudits = fixture.workspace
      .prepare('SELECT action FROM audit_events WHERE request_id = ?')
      .all(overLimitRequestId);
    expect(refusedAudits).toEqual([]);

    // Exact replay of #2,000 while at capacity (2,000/2,000) must return the original call
    // without double-charging or throwing budget exhaustion.
    const replayedAtCap = await startCapabilityCall({
      workspaceDb: owner,
      workspaceId: fixture.workspaceId,
      authorityActor: { kind: 'user', id: memberId },
      family: 'llm',
      operation: 'decision',
      capabilityId: 'llm.decision',
      providerRef: 'openai',
      serviceRef: 'security-review',
      redactionClass: 'metadata-only',
      requestId: lastUnitRequestId,
      now: dayOne,
    });
    expect(replayedAtCap.id).toBe(lastUnitCall.id);
    expect(replayedAtCap.inserted).toBe(false);

    // Restart the off-Main storage worker: committed count 2,000 survives restart and still
    // refuses new calls on dayOne, while dayTwo (UTC rollover) admits again.
    fixture.workspace.close();
    fixture.core.close();
    await shutdownAllCoreStorageClients();
    await expect(
      startCapabilityCall({
        workspaceDb: owner,
        workspaceId: fixture.workspaceId,
        authorityActor: { kind: 'user', id: memberId },
        family: 'llm',
        operation: 'decision',
        capabilityId: 'llm.decision',
        providerRef: 'openai',
        serviceRef: 'security-review',
        redactionClass: 'metadata-only',
        requestId: randomUUID(),
        now: dayOne,
      })
    ).rejects.toMatchObject({ code: 'security_review_budget_exhausted' });

    const nextDayCall = await startCapabilityCall({
      workspaceDb: owner,
      workspaceId: fixture.workspaceId,
      authorityActor: { kind: 'user', id: memberId },
      family: 'llm',
      operation: 'decision',
      capabilityId: 'llm.decision',
      providerRef: 'openai',
      serviceRef: 'security-review',
      redactionClass: 'metadata-only',
      requestId: randomUUID(),
      now: dayTwo,
    });
    expect(nextDayCall.inserted).toBe(true);

    // Server-scoped llm.decision must fail closed with 503 operation_storage_unavailable.
    await expect(
      startCapabilityCall({
        workspaceDb: coreOwner,
        owner: { kind: 'server' },
        authorityActor: { kind: 'user', id: memberId },
        family: 'llm',
        operation: 'decision',
        capabilityId: 'llm.decision',
        providerRef: 'openai',
        serviceRef: 'security-review',
        redactionClass: 'metadata-only',
        requestId: randomUUID(),
        now: dayTwo,
      })
    ).rejects.toMatchObject({
      code: 'operation_storage_unavailable',
      status: 503,
    });
    try {
      await startCapabilityCall({
        workspaceDb: coreOwner,
        owner: { kind: 'server' },
        authorityActor: { kind: 'user', id: memberId },
        family: 'llm',
        operation: 'decision',
        capabilityId: 'llm.decision',
        providerRef: 'openai',
        serviceRef: 'security-review',
        redactionClass: 'metadata-only',
        requestId: randomUUID(),
        now: dayTwo,
      });
      expect.unreachable('Server llm.decision must fail closed');
    } catch (err) {
      expect(err).toBeInstanceOf(OperationError);
    }
  });

  it('A-MED-16/17/35/36, A-EVD-14/20: verifies Worker raw-output exact last byte, +1 overflow, crash/restart unknown authority refusal, unmetered completion, and idempotent replay across restart', async () => {
    const { fixture, memberIds, owner } = setupFixture(1);
    const memberId = memberIds[0]!;
    const exactScope = {
      workspaceId: fixture.workspaceId,
      threadId: allocateEntityId('th'),
      turnId: allocateEntityId('tu'),
    };

    // Exact last byte (16,777,216) must stay non-exhausted.
    const exactCall = await startCapabilityCall({
      workspaceDb: owner,
      workspaceId: fixture.workspaceId,
      authorityActor: { kind: 'user', id: memberId },
      threadId: exactScope.threadId,
      turnId: exactScope.turnId,
      family: 'llm',
      operation: 'responses',
      capabilityId: 'llm.responses',
      serviceRef: 'worker-inference-gateway',
      redactionClass: 'metadata-only',
      requestId: randomUUID(),
      initializeRaw: true,
    });
    const atLimit = await observeWorkerRawOutputOffMain(fixture.dataRoot, {
      ...exactScope,
      callId: exactCall.id,
      positions: [
        {
          attemptId: 'attempt-exact',
          partId: 0,
          field: 'text',
          fromBytePosition: 0,
          bytePosition: MAX_WORKER_RAW_OUTPUT_BYTES,
        },
      ],
    });
    expect(atLimit).toEqual({
      rawOutputBytes: MAX_WORKER_RAW_OUTPUT_BYTES,
      exhausted: false,
      chargedBytes: MAX_WORKER_RAW_OUTPUT_BYTES,
    });
    await settleWorkerRawOutputOffMain(fixture.dataRoot, exactScope, exactCall.id, true);

    // Unmetered completion records observed requests only without inventing token measurements.
    const unmeteredAt = new Date('2026-12-28T01:00:00.000Z');
    const reqIds = await recordUsage({
      workspaceDb: owner,
      call: exactCall,
      records: [
        {
          category: 'llm',
          unit: 'requests',
          quantity: 1,
          modelId: 'default',
          providerModel: 'stub-model',
          providerRef: 'openai',
          source: 'llm-gateway-observed-unmetered',
        },
      ],
      now: unmeteredAt,
    });
    await finishCapabilityCall({ workspaceDb: owner, callId: exactCall.id, status: 'succeeded' });
    await assertWorkerRawOutputFinalStatusOffMain(fixture.dataRoot, exactScope, true);
    expect(
      await readWorkerRawOutputOffMain(fixture.dataRoot, exactScope, { requireAvailable: true })
    ).toEqual({
      rawOutputBytes: MAX_WORKER_RAW_OUTPUT_BYTES,
      exhausted: false,
    });

    // Adding exactly +1 byte in a second call on the same Turn crosses 16,777,216 -> exhausted.
    const plusOneCall = await startCapabilityCall({
      workspaceDb: owner,
      workspaceId: fixture.workspaceId,
      authorityActor: { kind: 'user', id: memberId },
      threadId: exactScope.threadId,
      turnId: exactScope.turnId,
      family: 'llm',
      operation: 'responses',
      capabilityId: 'llm.responses',
      serviceRef: 'worker-inference-gateway',
      redactionClass: 'metadata-only',
      requestId: randomUUID(),
      initializeRaw: true,
    });
    const overByOne = await observeWorkerRawOutputOffMain(fixture.dataRoot, {
      ...exactScope,
      callId: plusOneCall.id,
      positions: [
        {
          attemptId: 'attempt-plus-one',
          partId: 0,
          field: 'text',
          fromBytePosition: 0,
          bytePosition: 1,
        },
      ],
    });
    expect(overByOne).toEqual({
      rawOutputBytes: MAX_WORKER_RAW_OUTPUT_BYTES + 1,
      exhausted: true,
      chargedBytes: 1,
    });
    await expect(
      readWorkerRawOutputOffMain(fixture.dataRoot, exactScope, { requireAvailable: true })
    ).rejects.toBeInstanceOf(WorkerRawOutputBudgetExceededError);
    await settleWorkerRawOutputOffMain(fixture.dataRoot, exactScope, plusOneCall.id, true);
    await finishCapabilityCall({ workspaceDb: owner, callId: plusOneCall.id, status: 'aborted' });

    // Crash/restart mid-call on a separate Turn leaves the call `unknown` with `pending` coverage:
    // A-MED-17/35/36 require WorkerRawOutputAuthorityError (never 0 bytes or budget exhaustion).
    const crashScope = {
      workspaceId: fixture.workspaceId,
      threadId: allocateEntityId('th'),
      turnId: allocateEntityId('tu'),
    };
    const crashedCall = await startCapabilityCall({
      workspaceDb: owner,
      workspaceId: fixture.workspaceId,
      authorityActor: { kind: 'user', id: memberId },
      threadId: crashScope.threadId,
      turnId: crashScope.turnId,
      family: 'llm',
      operation: 'responses',
      capabilityId: 'llm.responses',
      serviceRef: 'worker-inference-gateway',
      redactionClass: 'metadata-only',
      requestId: randomUUID(),
      initializeRaw: true,
    });
    await observeWorkerRawOutputOffMain(fixture.dataRoot, {
      ...crashScope,
      callId: crashedCall.id,
      positions: [
        {
          attemptId: 'attempt-crash',
          partId: 0,
          field: 'text',
          fromBytePosition: 0,
          bytePosition: 64,
        },
      ],
    });

    fixture.workspace.close();
    fixture.core.close();
    await shutdownAllCoreStorageClients();
    const recovered = await recoverRunningCapabilityCallsOffMain(owner);
    expect(recovered).toBe(1);

    const crashedRecord = (await listCapabilityCallsOffMain(owner)).find(
      (c) => c.id === crashedCall.id
    );
    expect(crashedRecord?.status).toBe('unknown');
    expect(crashedRecord?.errorCode).toBe('capability_call_recovered_after_restart');

    // Late finish attempt after restart recovery must not overwrite `unknown` to `succeeded`
    // or emit a second capability.finish Audit event.
    await finishCapabilityCall({ workspaceDb: owner, callId: crashedCall.id, status: 'succeeded' });

    await expect(readWorkerRawOutputOffMain(fixture.dataRoot, crashScope)).rejects.toBeInstanceOf(
      WorkerRawOutputAuthorityError
    );
    await expect(
      assertWorkerRawOutputFinalStatusOffMain(fixture.dataRoot, crashScope, true)
    ).rejects.toBeInstanceOf(WorkerRawOutputAuthorityError);

    // Replay of the unmetered usage batch after restart must reuse the same IDs without adding
    // duplicate rows or invented token records.
    const replayReqIds = await recordUsage({
      workspaceDb: owner,
      call: exactCall,
      records: [
        {
          category: 'llm',
          unit: 'requests',
          quantity: 1,
          modelId: 'default',
          providerModel: 'stub-model',
          providerRef: 'openai',
          source: 'llm-gateway-observed-unmetered',
        },
      ],
      now: unmeteredAt,
    });
    expect(replayReqIds).toEqual(reqIds);

    // A-MED-16/17, A-EVD-7/8: neither a late finish nor a replay can replace or repeat a finish.
    const calls = await listCapabilityCallsOffMain(owner);
    const audits = await listWorkspaceAuditEvents(
      fixture.dataRoot,
      fixture.workspaceId,
      CORE_CALLER
    );
    for (const [id, scope, status, outcome] of [
      [exactCall.id, exactScope, 'succeeded', 'succeeded'],
      [plusOneCall.id, exactScope, 'aborted', 'cancelled'],
      [crashedCall.id, crashScope, 'unknown', 'unknown'],
    ] as const) {
      const { threadId, turnId } = scope;
      expect(calls.find((call) => call.id === id)).toMatchObject({ threadId, turnId, status });
      const finishes = audits.filter(
        (event) => event.capabilityCallId === id && event.action === 'capability.finish'
      );
      expect(finishes).toMatchObject([
        { ...scope, outcome, actor: { kind: 'user', id: memberId } },
      ]);
    }
    const usageRows = await listUsageRecordsOffMain(owner);
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]).toMatchObject({
      ...exactScope,
      responsibleUserId: memberId,
      capabilityCallId: exactCall.id,
      unit: 'requests',
      quantity: 1,
      source: 'llm-gateway-observed-unmetered',
    });
  });

  it('A-EVD-4/13/17/19, DA-2, SUP-M8-BUDGET-PARKED-1228: preserves additive future budget extensions across writes, reads, and gatewayCopy export while stripping Action results and keeping measurements intact', async () => {
    const { fixture, memberIds, owner } = setupFixture(1);
    const memberId = memberIds[0]!;
    const call = await startCapabilityCall({
      workspaceDb: owner,
      workspaceId: fixture.workspaceId,
      authorityActor: { kind: 'user', id: memberId },
      family: 'llm',
      operation: 'responses',
      capabilityId: 'llm.responses',
      providerRef: 'openai',
      serviceRef: 'llm-gateway',
      redactionClass: 'metadata-only',
      requestId: randomUUID(),
    });
    const measurementTime = new Date('2026-12-28T02:00:00.000Z');
    await recordUsage({
      workspaceDb: owner,
      call,
      records: [
        {
          category: 'llm',
          unit: 'tokens',
          quantity: 250,
          modelId: 'default',
          providerModel: 'gpt-4o-mini',
          providerRef: 'openai',
          source: 'llm-gateway-adapter-reported:input',
        },
      ],
      now: measurementTime,
    });

    // Attach an additive future budget namespace and an external Action receipt containing a private
    // result payload in extensions_json (simulating a future schema-compatible extension).
    const futureBudgetExtension = {
      unit: 'tokens',
      source: 'policy:workspace-default',
      limit: 50_000,
      reset: 'utc-day',
    };
    const secretResultPayload = `private-action-result-${randomUUID()}`;
    const seededExtensions = {
      'openkit.budget/v1': futureBudgetExtension,
      [ACTION_RECEIPT_EXTENSION_KEY]: {
        schemaVersion: 1,
        actionId: 'ext.comment.create',
        actionOrigin: 'external-mcp',
        actionVersion: '1.0.0',
        connectionId: 'conn_01',
        bindingRevision: 1,
        argumentsDigest: `sha256:${'a'.repeat(64)}`,
        result: { body: secretResultPayload },
      },
    };
    fixture.workspace
      .prepare('UPDATE capability_calls SET extensions_json = ? WHERE call_id = ?')
      .run(JSON.stringify(seededExtensions), call.id);

    // Gateway route lineage update and terminal finish must preserve the unknown additive namespace.
    await writeGatewayRouteLineage({
      workspaceDb: owner,
      call,
      logicalModelId: 'default',
      entry: {
        kind: 'attempt',
        routeMemberId: 'member-1',
        providerProfileId: 'openai',
        providerModel: 'gpt-4o-mini',
        selectionReason: 'primary',
        attemptOrder: 1,
        retryIndex: 0,
        outputBegan: true,
        terminalResult: 'succeeded',
        usageRecordIds: [],
      },
    });
    await finishCapabilityCall({ workspaceDb: owner, callId: call.id, status: 'succeeded' });

    // Stored ledger reader preserves the additive extension while stripping Action receipt result.
    const storedCall = (await listCapabilityCallsOffMain(owner)).find((c) => c.id === call.id);
    expect(storedCall?.extensions?.['openkit.budget/v1']).toEqual(futureBudgetExtension);
    expect(storedCall?.extensions?.['openkit.gateway/routeLineage']?.entries).toHaveLength(1);
    expect(JSON.stringify(storedCall)).not.toContain(secretResultPayload);

    // Public usage.read keeps observed usage quantity immutable and excludes private Action results.
    const gateway = createMinimalGateway(fixture.dataRoot);
    const usageRead = await gateway.operations!['usage.read']!(
      { workspaceId: fixture.workspaceId, limit: 50 },
      makeUserContext(memberId)
    );
    expect(usageRead.usageRecords).toHaveLength(1);
    expect(usageRead.usageRecords[0]?.quantity).toBe(250);
    expect(JSON.stringify(usageRead)).not.toContain(secretResultPayload);

    // gatewayCopy verify + export validates rows, preserves additive budget extension, and strips
    // Action receipt result payloads from capability_calls.jsonl.
    const rawCallRow = fixture.workspace
      .prepare('SELECT * FROM capability_calls WHERE call_id = ?')
      .get(call.id) as { extensions_json: string | null };
    const sanitizedRow = stripActionReceiptResultFromRow(rawCallRow);
    expect(JSON.parse(sanitizedRow.extensions_json!)).toMatchObject({
      'openkit.budget/v1': futureBudgetExtension,
    });
    expect(sanitizedRow.extensions_json).not.toContain(secretResultPayload);
    expect(capabilityCallFromRow(rawCallRow).extensions?.['openkit.budget/v1']).toEqual(
      futureBudgetExtension
    );
    const rawUsageRow = fixture.workspace
      .prepare('SELECT * FROM usage_records WHERE capability_call_id = ?')
      .get(call.id);
    expect(usageRecordFromRow(rawUsageRow).quantity).toBe(250);

    const exportedFiles = new Map<string, unknown[]>();
    const readTx = {
      get: <Row>(sql: string, ...params: unknown[]) =>
        fixture.workspace.prepare(sql).get(...params) as Row | undefined,
      all: <Row>(sql: string, ...params: unknown[]) =>
        fixture.workspace.prepare(sql).all(...params) as Row[],
    };
    const copy = new WorkspaceCopy(
      fixture.workspaceId,
      `${fixture.dataRoot}/workspaces/${fixture.workspaceId}`,
      new Set(),
      readTx
    );
    const writer: WorkspaceExportWriter = {
      workspace: { lifecycleState: 'active', ownerUserId: memberId },
      lines: async (path, rows) => {
        const collected: unknown[] = [];
        for await (const row of rows) collected.push(row);
        exportedFiles.set(path, collected);
      },
      json: async () => {},
      text: async () => {},
      file: async () => {},
      requires: () => {},
    };
    for (const family of gatewayCopy) {
      await family.verify(copy);
      if (family.exports?.write) {
        await family.exports.write(copy, writer);
      }
    }
    const exportedCalls = exportedFiles.get('records/tables/capability_calls.jsonl') ?? [];
    expect(exportedCalls).toHaveLength(1);
    const exportedExtensions = JSON.parse(
      (exportedCalls[0] as { extensions_json: string }).extensions_json
    ) as Record<string, unknown>;
    expect(exportedExtensions['openkit.budget/v1']).toEqual(futureBudgetExtension);
    expect(JSON.stringify(exportedCalls)).not.toContain(secretResultPayload);
  });

  it('A-EVD-4/7/8: hides private-Thread Audit events from non-participants, strips internal kernel/supply fields from public projections, and preserves linked actor/decision/call attribution', async () => {
    const { fixture, memberIds } = setupFixture(2);
    const [ownerId, otherMemberId] = memberIds as [string, string];
    const sharedThreadId = allocateEntityId('th');
    const privateThreadId = allocateEntityId('th');
    const decisionId = allocateEntityId('pd');
    const callId = allocateEntityId('cap');
    const sharedRequestId = randomUUID();
    const privateRequestId = randomUUID();
    const tokenId = allocateEntityId('tok');
    const now = new Date().toISOString();

    await createThread(workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER), {
      id: sharedThreadId,
      owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
      name: 'Shared audit thread',
      preview: 'Shared audit thread',
      status: 'active',
      entryPath: 'conversation',
      visibility: 'workspace',
      createdAt: now,
      updatedAt: now,
    });
    await createThread(workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER), {
      id: privateThreadId,
      owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
      name: 'Private audit thread',
      preview: 'Private audit thread',
      status: 'active',
      entryPath: 'conversation',
      visibility: 'private',
      privateOwnerUserId: ownerId,
      createdAt: now,
      updatedAt: now,
    });

    const tx = {
      run: (sql: string, ...params: unknown[]) => fixture.workspace.prepare(sql).run(...params),
      get: <Row>(sql: string, ...params: unknown[]) =>
        fixture.workspace.prepare(sql).get(...params) as Row | undefined,
      all: <Row>(sql: string, ...params: unknown[]) =>
        fixture.workspace.prepare(sql).all(...params) as Row[],
    };
    const coreTx = {
      run: (sql: string, ...params: unknown[]) => fixture.core.prepare(sql).run(...params),
      get: <Row>(sql: string, ...params: unknown[]) =>
        fixture.core.prepare(sql).get(...params) as Row | undefined,
      all: <Row>(sql: string, ...params: unknown[]) =>
        fixture.core.prepare(sql).all(...params) as Row[],
    };

    appendAuditEvent(
      tx,
      prepareAuditEvent({
        workspaceId: fixture.workspaceId,
        threadId: sharedThreadId,
        capabilityCallId: callId,
        permissionDecisionId: decisionId,
        requestId: sharedRequestId,
        actor: { kind: 'user', id: ownerId },
        subject: { kind: 'user', id: otherMemberId },
        authentication: { credentialKind: 'token', credentialId: tokenId },
        category: 'command',
        action: 'capability.finish',
        resource: `capability-call:${callId}`,
        outcome: 'succeeded',
        severity: 'info',
        summary: 'Shared attributable capability finish.',
      })
    );
    appendAuditEvent(
      tx,
      prepareAuditEvent({
        workspaceId: fixture.workspaceId,
        threadId: privateThreadId,
        requestId: privateRequestId,
        actor: { kind: 'user', id: ownerId },
        category: 'command',
        action: 'artifact.publish',
        resource: 'artifact:private-only',
        outcome: 'succeeded',
        severity: 'info',
        summary: 'Private thread artifact publication.',
      })
    );
    appendAuditEvent(
      coreTx,
      prepareAuditEvent({
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        actor: { kind: 'user', id: ownerId },
        category: 'system',
        action: 'server.maintenance.check',
        resource: `workspace:${fixture.workspaceId}`,
        outcome: 'succeeded',
        severity: 'info',
        summary: 'Server event carrying internal kernel and supply evidence.',
        kernelEvidence: {
          kind: 'boot.start',
          bootId: randomUUID(),
          layoutVersion: 1,
          migrationIds: ['0000_baseline'],
          lock: { status: 'acquired', staleHolder: null },
          indexRebuilds: [],
          storageRecovery: [],
        },
        supplyPublication: {
          version: 1,
          scope: { kind: 'server' },
          admissionAuditEventId: allocateEntityId('aud'),
          commandInputDigest: `sha256:${'b'.repeat(64)}`,
          baseRevision: 0,
          publishedRevision: 1,
          targets: [
            {
              targetKind: 'mcp',
              targetId: 'docs-mcp',
              previousCompletionAuditEventId: null,
              postPublicationDigest: `sha256:${'c'.repeat(64)}`,
            },
          ],
        },
      })
    );

    const ownerPage = await readAuditPage(
      fixture.dataRoot,
      fixture.workspaceId,
      {
        kind: 'user',
        userId: ownerId,
        isDeploymentAdministrator: true,
        closed: EMPTY_CLOSED_THREADS,
      },
      { filter: {}, limit: 50 },
      actionApprovalOperations.ops.auditPage
    );
    const otherPage = await readAuditPage(
      fixture.dataRoot,
      fixture.workspaceId,
      {
        kind: 'user',
        userId: otherMemberId,
        isDeploymentAdministrator: false,
        closed: EMPTY_CLOSED_THREADS,
      },
      { filter: {}, limit: 50 },
      actionApprovalOperations.ops.auditPage
    );

    const ownerProjected = ownerPage.events.map(projectPublicAuditEvent);
    const otherProjected = otherPage.events.map(projectPublicAuditEvent);

    // Private-thread event is visible to its owner and omitted from another Workspace member.
    expect(ownerProjected.some((event) => event.requestId === privateRequestId)).toBe(true);
    expect(otherProjected.some((event) => event.requestId === privateRequestId)).toBe(false);

    // Shared event retains full actor, subject, authentication, decision, and call links.
    const sharedEvent = otherProjected.find((event) => event.requestId === sharedRequestId);
    expect(sharedEvent).toMatchObject({
      actor: { kind: 'user', id: ownerId },
      subject: { kind: 'user', id: otherMemberId },
      authentication: { credentialKind: 'token', credentialId: tokenId },
      capabilityCallId: callId,
      permissionDecisionId: decisionId,
      outcome: 'succeeded',
    });

    // Public projection strips internal kernelEvidence and supplyPublication from server events merged into Workspace Audit.
    const rawServerEvent = ownerPage.events.find(
      (event) => event.action === 'server.maintenance.check'
    );
    expect(rawServerEvent?.kernelEvidence).toBeDefined();
    expect(rawServerEvent?.supplyPublication).toBeDefined();
    const serverEvent = ownerProjected.find((event) => event.action === 'server.maintenance.check');
    expect(serverEvent).toBeDefined();
    expect('kernelEvidence' in (serverEvent ?? {})).toBe(false);
    expect('supplyPublication' in (serverEvent ?? {})).toBe(false);
  });

  it('A-EVD-8, A-PRT-106: proves single attributable App-update handoff with pre-contact Audit, restart recovery required, and model-delivery refusal', async () => {
    const { fixture, memberIds } = setupFixture(1);
    const [adminId] = memberIds as [string];
    seedFixtureUsers(fixture);
    const seenCommands: AppUpdateHostCommand[] = [];
    const requestId = randomUUID();
    const digest = `sha256:${'e'.repeat(64)}`;
    const helperSha = 'f'.repeat(64);
    const receipt: AppUpdateStatusResponse = {
      approvalSummary: {
        targetRelease: { appDigest: digest, sourceCommit: 'a'.repeat(40), tag: 'v0.2.1' },
        expectedCurrentImageId: digest,
        observedCurrentImageId: digest,
        interruptionScope: 'Restart NanoCore during maintenance.',
        safetyEvidence: {
          deploymentBindings: true,
          preflight: {
            observedAt: '2026-12-28T00:00:00.000Z',
            workspaceCount: 1,
            counts: {
              runningTurns: 0,
              pendingTurns: 0,
              queuedAdmissions: 0,
              openAttempts: 0,
              closingAttempts: 0,
              inFlightCommands: 0,
            },
            state: 'idle',
          },
        },
        recoveryLimitations: ['Inspect host receipt before retrying.'],
      },
      candidateBoot: null,
      candidateImageId: digest,
      completedAt: null,
      error: null,
      expectedCurrentImageId: digest,
      helperSha256: helperSha,
      jobId: 'job_m8_handoff',
      outcome: 'running',
      predicates: null,
      preparedAt: '2026-12-28T00:00:00.000Z',
      preparedHelperSha256: helperSha,
      previousAppRestored: false,
      previousBoot: null,
      previousImageId: digest,
      requestId,
      source: { appDigest: digest, sourceCommit: 'a'.repeat(40), tag: 'v0.2.1' },
      stage: 'launching',
      startedAt: '2026-12-28T00:01:00.000Z',
    };
    const sessionId = allocateEntityId('auth');
    const startAudit = {
      action: 'app.update.start',
      outcome: 'succeeded',
      actor: { kind: 'user', id: adminId },
      authentication: { credentialKind: 'session', credentialId: sessionId },
    };
    const updateAudits = async () =>
      (await listServerAuditEvents(fixture.dataRoot, CORE_CALLER)).filter(
        (event) => event.requestId === requestId
      );
    let hostHasReceipt = true;
    const transport: AppUpdateHostTransport = {
      configured: true,
      invoke: async (command): Promise<AppUpdateHostResult> => {
        seenCommands.push(command);
        if (command.op === 'start') {
          // A crash at host contact must leave the authorized start, but no receipt yet.
          expect(await updateAudits()).toMatchObject([startAudit]);
          return { ok: true, status: receipt };
        }
        if (command.op === 'status') {
          return hostHasReceipt
            ? { ok: true, status: receipt }
            : { ok: false, code: 'app_update_not_found', message: 'No receipt on host.' };
        }
        return { ok: false, code: 'app_update_invalid_request', message: 'Unexpected op.' };
      },
    };
    const ops = createAppUpdateOperationImplementations({
      dataRoot: fixture.dataRoot,
      transport,
    });
    const humanCtx = {
      kind: 'public' as const,
      actor: { kind: 'session' as const, userId: adminId, sessionId },
      actorRef: { kind: 'user' as const, id: adminId },
      caller: { kind: 'user' as const, userId: adminId, isDeploymentAdministrator: true },
      delivery: 'human' as const,
      scope: { kind: 'server' as const },
    };
    const modelCtx = { ...humanCtx, delivery: 'model' as const };

    // Model delivery must be refused 403 before contacting the host helper.
    await expect(
      ops['app-update.start']({ maintenanceConsent: true, requestId }, modelCtx as never)
    ).rejects.toMatchObject({
      code: 'unsupported_operation',
      status: 403,
    });
    expect(seenCommands).toHaveLength(0);

    // Human administrator start records both app.update.start and app.update.start.handoff Audits
    // with actor + session authentication attribution.
    const started = await ops['app-update.start'](
      { maintenanceConsent: true, requestId },
      humanCtx as never
    );
    expect(started.requestId).toBe(requestId);
    expect(seenCommands).toEqual([{ maintenanceConsent: true, op: 'start', requestId }]);

    const afterHandoff = await updateAudits();
    expect(afterHandoff).toHaveLength(2);
    expect(afterHandoff).toContainEqual(expect.objectContaining(startAudit));
    expect(afterHandoff).toContainEqual(
      expect.objectContaining({ ...startAudit, action: 'app.update.start.handoff' })
    );

    // Restart Core storage worker and simulate host receipt disappearing -> status must refuse
    // with app_update_recovery_required (409) instead of app_update_not_found (404).
    hostHasReceipt = false;
    fixture.workspace.close();
    fixture.core.close();
    await shutdownAllCoreStorageClients();
    try {
      await ops['app-update.status']({ requestId }, humanCtx as never);
      expect.unreachable('Missing receipt after start handoff must require recovery');
    } catch (err) {
      expect(err).toBeInstanceOf(OperationError);
      expect(err).toMatchObject({
        code: 'app_update_recovery_required',
        status: 409,
      });
    }
    expect(seenCommands.filter((c) => c.op === 'start')).toHaveLength(1);
  });
});
