import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { readWorkerRawOutput } from '../runtime/worker-raw-output.js';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import {
  approveMcpDefinitionOffMain,
  assertWorkerRawOutputFinalStatusOffMain,
  checkWorkerRawOutputAdmissionOffMain,
  invalidateWorkerRawOutputOffMain,
  listCapabilityCallsOffMain,
  listUsageRecordsOffMain,
  MAX_WORKER_RAW_OUTPUT_BYTES,
  observeWorkerRawOutputOffMain,
  readMcpToolSchemaSnapshotOffMain,
  readWorkerRawOutputOffMain,
  recordMcpToolSchemaSnapshotOffMain,
  recoverRunningCapabilityCallsOffMain,
  settleWorkerRawOutputOffMain,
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
