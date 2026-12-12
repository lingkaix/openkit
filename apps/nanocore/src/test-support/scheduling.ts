import { createInMemoryRuntimeConfigSnapshot } from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import { publishOccurrence } from '../runtime/recurring-schedule-service.js';
import type { TurnExecutor } from '../runtime/types.js';
import { findSchedulerAdmissionForStart } from '../scheduler-records.js';
import { createTestAgentSetup, createTestGatewayConfig } from './agent-environment.js';

type Publication = Parameters<typeof publishOccurrence>[0];

export function scheduleDependencies(
  schedules: Publication['schedules'],
  store: Publication['store'],
  agentId = 'agent_codex_host'
) {
  const { manifest } = createTestAgentSetup({ agentId });
  return {
    schedules,
    store,
    workerPlacement: 'local' as const,
    providerCredentialResolver: () => null,
    turnExecutor: { executionBackend: { id: 'private-backend' } } as TurnExecutor,
    snapshot: createInMemoryRuntimeConfigSnapshot({
      agentManifests: [manifest],
      dataRoot: null,
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Fixture',
          kind: 'local',
          defaultModel: 'openai/gpt-5.2',
          models: ['openai/gpt-5.2'],
          modelMetadata: { 'openai/gpt-5.2': { temperature: false } },
        },
      ]),
    }),
  };
}

/** Use ordinary Turn admission and stop before dispatch to the backend. */
export async function queueTestOccurrence(
  schedules: Publication['schedules'],
  store: Publication['store'],
  occurrence: Parameters<typeof publishOccurrence>[1]
) {
  const db = schedules.coreDb;
  const result = await publishOccurrence(
    {
      ...scheduleDependencies(schedules, store, occurrence.snapshot.agentId ?? undefined),
      agentWorkPaused: () => !db.sqlite.open || !!findSchedulerAdmissionForStart(db, occurrence),
    },
    occurrence,
    () => occurrence.createdAt
  );
  if (result.outcome?.kind !== 'accepted')
    throw new Error('Scheduled Turn was not accepted: ' + result.outcome?.reason);
  const entry = findSchedulerAdmissionForStart(db, occurrence);
  if (!entry || entry.turnId !== occurrence.turnId || entry.status !== 'queued')
    throw new Error('Missing original queued admission');
  return entry;
}
