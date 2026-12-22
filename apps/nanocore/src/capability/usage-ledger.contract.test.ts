import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import type { CoreServices } from '../composition/core-module.js';
import { createGatewayModule } from '../composition/gateway.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { workspaceHistory } from '../runtime/work-history.js';
import { createThread } from '../runtime/work-history-writes.js';
import { readWorkerRawOutput } from '../runtime/worker-raw-output.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import {
  approveMcpDefinitionOffMain,
  assertWorkerRawOutputFinalStatusOffMain,
  checkWorkerRawOutputAdmissionOffMain,
  finishCapabilityCallOffMain,
  invalidateWorkerRawOutputOffMain,
  listCapabilityCallsOffMain,
  listUsageRecordsOffMain,
  MAX_WORKER_RAW_OUTPUT_BYTES,
  observeWorkerRawOutputOffMain,
  readMcpToolSchemaSnapshotOffMain,
  readWorkerRawOutputOffMain,
  recordMcpToolSchemaSnapshotOffMain,
  recordUsageOffMain,
  recoverRunningCapabilityCallsOffMain,
  settleWorkerRawOutputOffMain,
  startCapabilityCallOffMain,
  WorkerRawOutputAuthorityError,
  WorkerRawOutputBudgetExceededError,
  WorkerRawOutputPendingError,
  writeCapabilityCallCacheOffMain,
} from './gateway-storage.js';
import {
  finishCapabilityCall,
  listWorkspaceCapabilityCalls,
  recordUsage,
  stampCapabilityCallSchemaSnapshot,
  startCapabilityCall,
  writeGatewayRouteLineage,
} from './usage-ledger.js';

describe('Gateway off-Main capability, usage, MCP schema, and raw-output ledger contracts', () => {
  const fixtures: StorageFixture[] = [];

  afterEach(async () => {
    while (fixtures.length > 0) {
      await fixtures.pop()?.close();
    }
  });

  function setupFixture() {
    const memberId = allocateEntityId('usr');
    const fixture = createStorageFixture([memberId]);
    fixtures.push(fixture);
    const owner = {
      scope: 'workspace' as const,
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
    };
    return { fixture, memberId, owner };
  }

  it('persists usage measurements once without silent loss or double counting on replay', async () => {
    const { memberId, owner, fixture } = setupFixture();
    const requestId = randomUUID();
    const call = await startCapabilityCall({
      workspaceDb: owner,
      workspaceId: fixture.workspaceId,
      authorityActor: { kind: 'user', id: memberId },
      family: 'llm',
      operation: 'chat_completions',
      capabilityId: 'llm.chat_completions',
      providerRef: 'openai',
      serviceRef: 'llm-gateway',
      redactionClass: 'metadata-only',
      requestId,
      summary: 'Tier 1 usage ledger check.',
    });
    expect(call.inserted).toBe(true);

    // Exact replay of start returns the same call without creating a second row.
    const replayed = await startCapabilityCall({
      workspaceDb: owner,
      workspaceId: fixture.workspaceId,
      authorityActor: { kind: 'user', id: memberId },
      family: 'llm',
      operation: 'chat_completions',
      capabilityId: 'llm.chat_completions',
      providerRef: 'openai',
      serviceRef: 'llm-gateway',
      redactionClass: 'metadata-only',
      requestId,
      summary: 'Tier 1 usage ledger check.',
    });
    expect(replayed.id).toBe(call.id);
    expect(replayed.inserted).toBe(false);

    const measurementTime = new Date('2026-12-22T01:00:00.000Z');
    const batch = [
      {
        category: 'llm' as const,
        unit: 'tokens' as const,
        quantity: 120,
        modelId: 'default',
        providerModel: 'gpt-4o-mini',
        providerRef: 'openai',
        source: 'llm-gateway-adapter-reported:input',
      },
      {
        category: 'llm' as const,
        unit: 'tokens' as const,
        quantity: 45,
        modelId: 'default',
        providerModel: 'gpt-4o-mini',
        providerRef: 'openai',
        source: 'llm-gateway-adapter-reported:output',
      },
    ];
    const firstIds = await recordUsage({
      workspaceDb: owner,
      call,
      records: batch,
      now: measurementTime,
    });
    const replayIds = await recordUsage({
      workspaceDb: owner,
      call,
      records: batch,
      now: measurementTime,
    });

    expect(firstIds).toHaveLength(2);
    expect(replayIds).toEqual(firstIds);

    const storedUsage = await listUsageRecordsOffMain(owner);
    expect(storedUsage).toHaveLength(2);
    expect(storedUsage.map((row) => row.quantity).sort((a, b) => a - b)).toEqual([45, 120]);

    // Route lineage persists in extensions and survives terminal finish.
    const index = await writeGatewayRouteLineage({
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
        usageRecordIds: firstIds,
      },
    });
    expect(index).toBe(0);

    await finishCapabilityCall({
      workspaceDb: owner,
      callId: call.id,
      status: 'succeeded',
    });

    const calls = await listCapabilityCallsOffMain(owner);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.status).toBe('succeeded');
    expect(calls[0]?.extensions?.['openkit.gateway/routeLineage']?.entries).toHaveLength(1);

    // Atomic capability.admit + capability.finish audits are written inside the worker tx.
    const audits = fixture.workspace
      .prepare(
        'SELECT action, outcome FROM audit_events WHERE capability_call_id = ? ORDER BY rowid'
      )
      .all(call.id) as Array<{ action: string; outcome: string }>;
    expect(audits).toEqual([
      { action: 'capability.admit', outcome: 'unknown' },
      { action: 'capability.finish', outcome: 'succeeded' },
    ]);
  });

  it('refuses conflicting attribution replays and enforces terminal finish CAS and restart recovery', async () => {
    const { memberId, owner, fixture } = setupFixture();
    const requestId = randomUUID();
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
      requestId,
    });

    // Different capabilityId with same requestId fails closed.
    await expect(
      startCapabilityCall({
        workspaceDb: owner,
        workspaceId: fixture.workspaceId,
        authorityActor: { kind: 'user', id: memberId },
        family: 'llm',
        operation: 'responses',
        capabilityId: 'llm.chat_completions',
        providerRef: 'openai',
        serviceRef: 'llm-gateway',
        redactionClass: 'metadata-only',
        requestId,
      })
    ).rejects.toThrow();

    // A repeat that leaves out what the stored call names is a different attribution too.
    const context = {
      workspaceId: fixture.workspaceId,
      authorityActor: { kind: 'user' as const, id: memberId },
      family: 'llm' as const,
      operation: 'responses',
      capabilityId: 'llm.responses',
      redactionClass: 'metadata-only' as const,
      itemId: allocateEntityId('it'),
      requestId: randomUUID(),
    };
    const named = await startCapabilityCallOffMain(owner, { context });
    for (const missing of ['itemId', 'requestId'])
      await expect(
        startCapabilityCallOffMain(owner, {
          callId: named.id,
          context: { ...context, [missing]: undefined },
        }),
        missing
      ).rejects.toThrow();
    await finishCapabilityCallOffMain(owner, { callId: named.id, status: 'succeeded' });

    await finishCapabilityCall({ workspaceDb: owner, callId: call.id, status: 'succeeded' });

    // Conflicting late finish cannot overwrite an already-terminal succeeded call or add a second finish audit.
    await finishCapabilityCall({ workspaceDb: owner, callId: call.id, status: 'failed' });
    const afterLateFinish = (await listCapabilityCallsOffMain(owner)).find((c) => c.id === call.id);
    expect(afterLateFinish?.status).toBe('succeeded');
    const finishAudits = fixture.workspace
      .prepare(
        "SELECT action, outcome FROM audit_events WHERE capability_call_id = ? AND action = 'capability.finish'"
      )
      .all(call.id) as Array<{ action: string; outcome: string }>;
    expect(finishAudits).toEqual([{ action: 'capability.finish', outcome: 'succeeded' }]);

    // Another running call is recovered after restart as unknown.
    const stale = await startCapabilityCall({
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
    const recoveredCount = await recoverRunningCapabilityCallsOffMain(owner);
    expect(recoveredCount).toBe(1);

    const calls = await listCapabilityCallsOffMain(owner);
    const recovered = calls.find((c) => c.id === stale.id);
    expect(recovered?.status).toBe('unknown');
    expect(recovered?.errorCode).toBe('capability_call_recovered_after_restart');
  });

  it('records, approves, reads, and stamps MCP tool schema snapshots off Main', async () => {
    const { memberId, owner, fixture } = setupFixture();
    const threadId = allocateEntityId('th');
    const turnId = allocateEntityId('tu');
    const launchId = allocateEntityId('launch');
    const agentId = allocateEntityId('wkr');
    const snapshotId = `aep_${randomUUID()}`;
    const schemaSnapshotId = `mcs_${randomUUID()}`;

    const call = await startCapabilityCall({
      workspaceDb: owner,
      workspaceId: fixture.workspaceId,
      authorityActor: { kind: 'user', id: memberId },
      threadId,
      turnId,
      agentId,
      launchId,
      packageSnapshotId: snapshotId,
      family: 'mcp',
      operation: 'mcp.list-tools',
      capabilityId: 'mcp.list-tools',
      providerRef: 'docs-mcp',
      serviceRef: 'worker-mcp-gateway',
      redactionClass: 'metadata-only',
      requestId: randomUUID(),
    });

    const recordedId = await recordMcpToolSchemaSnapshotOffMain(fixture.dataRoot, {
      workspaceId: fixture.workspaceId,
      serverId: 'docs-mcp',
      schemaSnapshotId,
      serverVersion: '1.0.0',
      source: 'live',
      capabilityCallId: call.id,
      tools: [
        {
          name: 'search_docs',
          description: 'Search indexed documentation.',
          inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
        },
      ],
      environmentPackage: {
        snapshotId,
        scope: {
          workspaceId: fixture.workspaceId,
          threadId,
          turnId,
          launchId,
          triggerActor: { kind: 'user', id: memberId },
        },
        agent: { agentId },
        supply: {
          mcpServers: [{ id: 'docs-mcp', schemaPolicy: 'tracking', pinnedSchemaSnapshotId: null }],
        },
      },
    });
    expect(recordedId).toBe(schemaSnapshotId);

    await stampCapabilityCallSchemaSnapshot({
      workspaceDb: owner,
      callId: call.id,
      schemaSnapshotId,
    });

    const admissionInitial = (await readMcpToolSchemaSnapshotOffMain(fixture.dataRoot, {
      kind: 'admission',
      workspaceId: fixture.workspaceId,
      catalogEntryId: 'docs-mcp',
    })) as { schemaSnapshotId: string; contentDigest: string; approvedSchemaDigest: string | null };
    expect(admissionInitial.schemaSnapshotId).toBe(schemaSnapshotId);
    expect(admissionInitial.approvedSchemaDigest).toBe(admissionInitial.contentDigest);

    // A drifted tool definition retains the prior approved digest until explicitly approved.
    const driftedSnapshotId = `mcs_${randomUUID()}`;
    await recordMcpToolSchemaSnapshotOffMain(fixture.dataRoot, {
      workspaceId: fixture.workspaceId,
      serverId: 'docs-mcp',
      schemaSnapshotId: driftedSnapshotId,
      serverVersion: '1.1.0',
      source: 'live',
      tools: [
        {
          name: 'search_docs',
          description: 'Search indexed documentation with filters.',
          inputSchema: {
            type: 'object',
            properties: { query: { type: 'string' }, limit: { type: 'number' } },
          },
        },
      ],
      environmentPackage: {
        snapshotId,
        scope: {
          workspaceId: fixture.workspaceId,
          threadId,
          turnId,
          launchId,
          triggerActor: { kind: 'user', id: memberId },
        },
        agent: { agentId },
        supply: {
          mcpServers: [{ id: 'docs-mcp', schemaPolicy: 'tracking', pinnedSchemaSnapshotId: null }],
        },
      },
    });

    const admissionDrifted = (await readMcpToolSchemaSnapshotOffMain(fixture.dataRoot, {
      kind: 'admission',
      workspaceId: fixture.workspaceId,
      catalogEntryId: 'docs-mcp',
    })) as { schemaSnapshotId: string; contentDigest: string; approvedSchemaDigest: string | null };
    expect(admissionDrifted.schemaSnapshotId).toBe(driftedSnapshotId);
    expect(admissionDrifted.contentDigest).not.toBe(admissionInitial.contentDigest);
    expect(admissionDrifted.approvedSchemaDigest).toBe(admissionInitial.contentDigest);

    const approvedId = await approveMcpDefinitionOffMain(fixture.dataRoot, {
      workspaceId: fixture.workspaceId,
      catalogEntryId: 'docs-mcp',
      schemaSnapshotId: driftedSnapshotId,
      schemaDigest: admissionDrifted.contentDigest,
    });
    expect(approvedId).toBe(driftedSnapshotId);

    const admissionAfter = (await readMcpToolSchemaSnapshotOffMain(fixture.dataRoot, {
      kind: 'admission',
      workspaceId: fixture.workspaceId,
      catalogEntryId: 'docs-mcp',
    })) as { approvedSchemaDigest: string | null };
    expect(admissionAfter.approvedSchemaDigest).toBe(admissionDrifted.contentDigest);
  });

  it('tracks Worker raw-output watermarks, budget limits, settlement, and cache lineage off Main', async () => {
    const { memberId, owner, fixture } = setupFixture();
    const scope = {
      workspaceId: fixture.workspaceId,
      threadId: allocateEntityId('th'),
      turnId: allocateEntityId('tu'),
    };
    const call = await startCapabilityCall({
      workspaceDb: owner,
      workspaceId: fixture.workspaceId,
      authorityActor: { kind: 'user', id: memberId },
      threadId: scope.threadId,
      turnId: scope.turnId,
      family: 'llm',
      operation: 'responses',
      capabilityId: 'llm.responses',
      serviceRef: 'worker-inference-gateway',
      redactionClass: 'metadata-only',
      requestId: randomUUID(),
      initializeRaw: true,
    });

    await writeCapabilityCallCacheOffMain(fixture.dataRoot, {
      workspaceId: fixture.workspaceId,
      callId: call.id,
      runtimeCacheLineageRef: `rcl_${'b'.repeat(24)}`,
      summary: 'Worker responses inference gateway call.',
    });

    const admission = await checkWorkerRawOutputAdmissionOffMain(fixture.dataRoot, scope, call.id);
    expect(admission.rawOutputBytes).toBe(0);
    expect(admission.exhausted).toBe(false);
    expect(admission.previousCalls).toEqual([]);

    const obs = await observeWorkerRawOutputOffMain(fixture.dataRoot, {
      ...scope,
      callId: call.id,
      positions: [
        {
          attemptId: 'attempt-1',
          partId: 0,
          field: 'text',
          fromBytePosition: 0,
          bytePosition: 512,
        },
      ],
    });
    expect(obs).toEqual({ rawOutputBytes: 512, exhausted: false, chargedBytes: 512 });

    // Pending call cannot pass final status check.
    await expect(
      assertWorkerRawOutputFinalStatusOffMain(fixture.dataRoot, scope, true)
    ).rejects.toBeInstanceOf(WorkerRawOutputPendingError);

    // Non-contiguous gap fails closed with authority error.
    await expect(
      observeWorkerRawOutputOffMain(fixture.dataRoot, {
        ...scope,
        callId: call.id,
        positions: [
          {
            attemptId: 'attempt-1',
            partId: 0,
            field: 'text',
            fromBytePosition: 1024,
            bytePosition: 2048,
          },
        ],
      })
    ).rejects.toBeInstanceOf(WorkerRawOutputAuthorityError);

    await settleWorkerRawOutputOffMain(fixture.dataRoot, scope, call.id, true);
    await finishCapabilityCall({ workspaceDb: owner, callId: call.id, status: 'succeeded' });
    await assertWorkerRawOutputFinalStatusOffMain(fixture.dataRoot, scope, true);

    const summary = await readWorkerRawOutputOffMain(fixture.dataRoot, scope);
    expect(summary).toEqual({ rawOutputBytes: 512, exhausted: false });

    // Exceeding the Turn budget across a second call triggers budget exhaustion refusal.
    const secondCall = await startCapabilityCall({
      workspaceDb: owner,
      workspaceId: fixture.workspaceId,
      authorityActor: { kind: 'user', id: memberId },
      threadId: scope.threadId,
      turnId: scope.turnId,
      family: 'llm',
      operation: 'responses',
      capabilityId: 'llm.responses',
      serviceRef: 'worker-inference-gateway',
      redactionClass: 'metadata-only',
      requestId: randomUUID(),
      initializeRaw: true,
    });
    const over = await observeWorkerRawOutputOffMain(fixture.dataRoot, {
      ...scope,
      callId: secondCall.id,
      positions: [
        {
          attemptId: 'attempt-2',
          partId: 0,
          field: 'text',
          fromBytePosition: 0,
          bytePosition: MAX_WORKER_RAW_OUTPUT_BYTES,
        },
      ],
    });
    expect(over.exhausted).toBe(true);
    await expect(
      readWorkerRawOutputOffMain(fixture.dataRoot, scope, { requireAvailable: true })
    ).rejects.toBeInstanceOf(WorkerRawOutputBudgetExceededError);

    await invalidateWorkerRawOutputOffMain(fixture.dataRoot, scope, secondCall.id);
    await expect(readWorkerRawOutputOffMain(fixture.dataRoot, scope)).rejects.toBeInstanceOf(
      WorkerRawOutputAuthorityError
    );
  });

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

  it('binds usage attribution and visibility to the stored call, refuses nonexistent calls and mismatched finish usage (A1)', async () => {
    const memberA = allocateEntityId('usr');
    const memberB = allocateEntityId('usr');
    const fixture = createStorageFixture([memberA, memberB]);
    fixtures.push(fixture);
    const owner = {
      scope: 'workspace' as const,
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
    };
    const privateThreadId = allocateEntityId('th');
    const now = new Date().toISOString();
    await createThread(
      workspaceHistory(fixture.dataRoot, fixture.workspaceId, {
        kind: 'user',
        userId: memberA,
        isDeploymentAdministrator: false,
      }),
      {
        id: privateThreadId,
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        name: 'Private Thread A',
        preview: 'Private Thread A',
        status: 'active',
        entryPath: 'conversation',
        visibility: 'private',
        privateOwnerUserId: memberA,
        createdAt: now,
        updatedAt: now,
      }
    );

    const callA = await startCapabilityCall({
      workspaceDb: owner,
      workspaceId: fixture.workspaceId,
      authorityActor: { kind: 'user', id: memberA },
      threadId: privateThreadId,
      family: 'llm',
      operation: 'chat_completions',
      capabilityId: 'llm.chat_completions',
      providerRef: 'openai',
      serviceRef: 'llm-gateway',
      redactionClass: 'metadata-only',
      requestId: randomUUID(),
    });

    await recordUsageOffMain(owner, {
      call: callA,
      records: [
        {
          category: 'llm',
          unit: 'tokens',
          quantity: 100,
          modelId: 'default',
          providerModel: 'gpt-4o-mini',
          providerRef: 'openai',
          source: 'llm-gateway-adapter-reported:input',
        },
      ],
      now: '2026-12-22T02:00:00.000Z',
    });

    // Submitting a second measurement with threadId cleared and another actor still binds strictly to stored callA.
    await recordUsageOffMain(owner, {
      call: {
        ...callA,
        context: {
          ...callA.context,
          threadId: null,
          authorityActor: { kind: 'user', id: memberB },
        },
      },
      records: [
        {
          category: 'llm',
          unit: 'tokens',
          quantity: 50,
          modelId: 'default',
          providerModel: 'gpt-4o-mini',
          providerRef: 'openai',
          source: 'llm-gateway-adapter-reported:output',
        },
      ],
      now: '2026-12-22T02:00:01.000Z',
    });

    const gateway = createMinimalGateway(fixture.dataRoot);
    try {
      const usageRead = gateway.operations!['usage.read']!;
      const viewB = await usageRead({ workspaceId: fixture.workspaceId }, makeUserContext(memberB));
      expect(viewB.capabilityCalls).toEqual([]);
      expect(viewB.usageRecords).toEqual([]);

      const viewA = await usageRead({ workspaceId: fixture.workspaceId }, makeUserContext(memberA));
      expect(viewA.capabilityCalls).toHaveLength(1);
      expect(viewA.usageRecords).toHaveLength(2);
      expect(viewA.usageRecords.every((r) => r.threadId === privateThreadId)).toBe(true);
      expect(viewA.usageRecords.every((r) => r.responsibleUserId === memberA)).toBe(true);
    } finally {
      await gateway.stop!();
    }

    // Recording usage for a nonexistent call fails closed and writes no row.
    const missingCallId = allocateEntityId('cap');
    await expect(
      recordUsageOffMain(owner, {
        call: { ...callA, id: missingCallId },
        records: [{ category: 'llm', unit: 'tokens', quantity: 10 }],
      })
    ).rejects.toMatchObject({ status: 404 });

    // Finishing callA with callB's usage object fails closed, keeping both calls running and writing no usage for callB.
    const callB = await startCapabilityCall({
      workspaceDb: owner,
      workspaceId: fixture.workspaceId,
      authorityActor: { kind: 'user', id: memberB },
      family: 'llm',
      operation: 'chat_completions',
      capabilityId: 'llm.chat_completions',
      providerRef: 'openai',
      serviceRef: 'llm-gateway',
      redactionClass: 'metadata-only',
      requestId: randomUUID(),
    });
    await expect(
      finishCapabilityCallOffMain(owner, {
        callId: callA.id,
        status: 'succeeded',
        usage: {
          call: callB,
          records: [{ category: 'llm', unit: 'tokens', quantity: 77 }],
        },
      })
    ).rejects.toMatchObject({ status: 409 });

    const callsAfterMismatch = await listCapabilityCallsOffMain(owner);
    expect(callsAfterMismatch.find((c) => c.id === callA.id)?.status).toBe('running');
    expect(callsAfterMismatch.find((c) => c.id === callB.id)?.status).toBe('running');
    const usageAfterMismatch = await listUsageRecordsOffMain(owner);
    expect(usageAfterMismatch.filter((u) => u.capabilityCallId === callB.id)).toHaveLength(0);
  });

  it('refuses admission reuse by a different person while permitting exact same-person replay (A2)', async () => {
    const memberA = allocateEntityId('usr');
    const memberB = allocateEntityId('usr');
    const fixture = createStorageFixture([memberA, memberB]);
    fixtures.push(fixture);
    const owner = {
      scope: 'workspace' as const,
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
    };
    const requestId = randomUUID();

    const first = await startCapabilityCall({
      workspaceDb: owner,
      workspaceId: fixture.workspaceId,
      authorityActor: { kind: 'user', id: memberA },
      family: 'llm',
      operation: 'chat_completions',
      capabilityId: 'llm.chat_completions',
      providerRef: 'openai',
      serviceRef: 'llm-gateway',
      redactionClass: 'metadata-only',
      requestId,
    });
    expect(first.inserted).toBe(true);

    // Different member presenting the same Workspace requestId, family, operation, provider is refused.
    await expect(
      startCapabilityCall({
        workspaceDb: owner,
        workspaceId: fixture.workspaceId,
        authorityActor: { kind: 'user', id: memberB },
        family: 'llm',
        operation: 'chat_completions',
        capabilityId: 'llm.chat_completions',
        providerRef: 'openai',
        serviceRef: 'llm-gateway',
        redactionClass: 'metadata-only',
        requestId,
      })
    ).rejects.toMatchObject({ status: 409 });

    // Exact same-person replay succeeds and keeps the admitted actor.
    const replay = await startCapabilityCall({
      workspaceDb: owner,
      workspaceId: fixture.workspaceId,
      authorityActor: { kind: 'user', id: memberA },
      family: 'llm',
      operation: 'chat_completions',
      capabilityId: 'llm.chat_completions',
      providerRef: 'openai',
      serviceRef: 'llm-gateway',
      redactionClass: 'metadata-only',
      requestId,
    });
    expect(replay.id).toBe(first.id);
    expect(replay.inserted).toBe(false);
    expect(replay.context.authorityActor).toEqual({ kind: 'user', id: memberA });
  });

  it('refuses finishing or updating cache on a missing capability call (A3)', async () => {
    const { owner, fixture } = setupFixture();
    const unusedCallId = allocateEntityId('cap');
    await expect(
      finishCapabilityCallOffMain(owner, { callId: unusedCallId, status: 'succeeded' })
    ).rejects.toMatchObject({ status: 404 });
    expect(await listCapabilityCallsOffMain(owner)).toHaveLength(0);

    await expect(
      writeCapabilityCallCacheOffMain(fixture.dataRoot, {
        workspaceId: fixture.workspaceId,
        callId: unusedCallId,
        runtimeCacheLineageRef: null,
        summary: 'Missing call.',
      })
    ).rejects.toMatchObject({ status: 404 });
  });

  it('recovers both Core and active Workspace running capability calls in composed Gateway recover() (B1)', async () => {
    const { memberId, owner, fixture } = setupFixture();
    const coreOwner = { scope: 'core' as const, dataRoot: fixture.dataRoot };
    const coreCall = await startCapabilityCallOffMain(coreOwner, {
      context: {
        owner: { kind: 'server' },
        authorityActor: { kind: 'user', id: memberId },
        family: 'llm',
        operation: 'chat_completions',
        capabilityId: 'llm.chat_completions',
        providerRef: 'openai',
        serviceRef: 'llm-gateway',
        redactionClass: 'metadata-only',
        requestId: randomUUID(),
      },
    });
    const workspaceCall = await startCapabilityCallOffMain(owner, {
      context: {
        workspaceId: fixture.workspaceId,
        authorityActor: { kind: 'user', id: memberId },
        family: 'llm',
        operation: 'chat_completions',
        capabilityId: 'llm.chat_completions',
        providerRef: 'openai',
        serviceRef: 'llm-gateway',
        redactionClass: 'metadata-only',
        requestId: randomUUID(),
      },
    });

    const gateway = createMinimalGateway(fixture.dataRoot);
    try {
      await gateway.recover!();
    } finally {
      await gateway.stop!();
    }

    const coreCalls = await listCapabilityCallsOffMain(coreOwner);
    expect(coreCalls.find((c) => c.id === coreCall.id)?.status).toBe('unknown');
    expect(coreCalls.find((c) => c.id === coreCall.id)?.errorCode).toBe(
      'capability_call_recovered_after_restart'
    );

    const workspaceCalls = await listCapabilityCallsOffMain(owner);
    expect(workspaceCalls.find((c) => c.id === workspaceCall.id)?.status).toBe('unknown');
    expect(workspaceCalls.find((c) => c.id === workspaceCall.id)?.errorCode).toBe(
      'capability_call_recovered_after_restart'
    );
  });

  it('pages usage.read off Main with stable cursors, Thread filtering, and selector/scope guards', async () => {
    const memberA = allocateEntityId('usr');
    const memberB = allocateEntityId('usr');
    const fixture = createStorageFixture([memberA, memberB]);
    fixtures.push(fixture);
    const owner = {
      scope: 'workspace' as const,
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
    };
    const privateThreadId = allocateEntityId('th');
    const now = new Date().toISOString();
    await createThread(workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER), {
      id: privateThreadId,
      owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
      name: 'Hidden Thread',
      preview: 'Hidden Thread',
      status: 'active',
      entryPath: 'conversation',
      visibility: 'private',
      privateOwnerUserId: memberA,
      createdAt: now,
      updatedAt: now,
    });

    const visibleIds: string[] = [];
    for (let i = 0; i < 3; i++) {
      const ts = `2026-12-22T03:00:0${i}.000Z`;
      const call = await startCapabilityCallOffMain(owner, {
        context: {
          workspaceId: fixture.workspaceId,
          authorityActor: { kind: 'user', id: memberB },
          family: 'llm',
          operation: 'chat_completions',
          capabilityId: 'llm.chat_completions',
          providerRef: 'openai',
          serviceRef: 'llm-gateway',
          redactionClass: 'metadata-only',
          requestId: randomUUID(),
        },
        now: ts,
      });
      visibleIds.push(call.id);
      await recordUsageOffMain(owner, {
        call,
        records: [{ category: 'llm', unit: 'tokens', quantity: 10 + i }],
        now: ts,
      });
    }
    const hiddenCall = await startCapabilityCallOffMain(owner, {
      context: {
        workspaceId: fixture.workspaceId,
        authorityActor: { kind: 'user', id: memberA },
        threadId: privateThreadId,
        family: 'llm',
        operation: 'chat_completions',
        capabilityId: 'llm.chat_completions',
        providerRef: 'openai',
        serviceRef: 'llm-gateway',
        redactionClass: 'metadata-only',
        requestId: randomUUID(),
      },
      now: '2026-12-22T03:00:01.500Z',
    });
    await recordUsageOffMain(owner, {
      call: hiddenCall,
      records: [{ category: 'llm', unit: 'tokens', quantity: 999 }],
      now: '2026-12-22T03:00:01.500Z',
    });

    const gateway = createMinimalGateway(fixture.dataRoot);
    try {
      const usageRead = gateway.operations!['usage.read']!;
      const ctxB = makeUserContext(memberB);
      const page1 = await usageRead({ workspaceId: fixture.workspaceId, limit: 2 }, ctxB);
      expect(page1.capabilityCalls.map((c) => c.id)).toEqual(visibleIds.slice(0, 2));
      expect(page1.usageRecords).toHaveLength(2);
      expect(page1.nextCursor).toBeTypeOf('string');

      // Changing a selector on continuation fails closed with 400.
      await expect(
        usageRead(
          {
            workspaceId: fixture.workspaceId,
            cursor: page1.nextCursor!,
            turnId: allocateEntityId('tu'),
          },
          ctxB
        )
      ).rejects.toBeInstanceOf(OperationError);

      // Reusing cursor against a different workspaceId fails closed with 400.
      await expect(
        usageRead(
          {
            workspaceId: allocateEntityId('ws'),
            cursor: page1.nextCursor!,
          },
          ctxB
        )
      ).rejects.toBeInstanceOf(OperationError);

      const page2 = await usageRead(
        { workspaceId: fixture.workspaceId, limit: 2, cursor: page1.nextCursor! },
        ctxB
      );
      expect(page2.capabilityCalls.map((c) => c.id)).toEqual(visibleIds.slice(2));
      expect(page2.usageRecords).toHaveLength(1);
      expect(page2.nextCursor).toBeNull();
    } finally {
      await gateway.stop!();
    }
  });

  it('refuses retired synchronous Main ledger and raw-output readers without touching SQLite', () => {
    const { owner, fixture } = setupFixture();
    expect(() => listWorkspaceCapabilityCalls(owner, fixture.workspaceId)).toThrow(/retired/);
    expect(() =>
      readWorkerRawOutput(owner, {
        workspaceId: fixture.workspaceId,
        threadId: 'thr_1',
        turnId: 'trn_1',
      })
    ).toThrow(/retired/);
  });
});
