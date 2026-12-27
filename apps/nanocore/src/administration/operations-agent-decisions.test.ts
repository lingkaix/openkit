// openkit-test-platform: posix
import { format } from 'node:util';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import type { CoreServices } from '../composition/core-module.js';
import type { GatewayModule } from '../composition/gateway.js';
import { getTurn, serverHistory } from '../history/work-history.js';
import { createAssistantTurns } from '../internal-agents/assistant-turn.js';
import * as decisions from '../policy/permission-decisions.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { gateway, leaf, model, profile, supply } from '../test-support/gateway-routing-fixture.js';
import { createLocalWorkspaceFixture } from '../test-support/workspace-fixture.js';
import { createOperationsAgent } from './operations-agent.js';

afterEach(() => {
  vi.restoreAllMocks();
});

async function review() {
  const fixture = await createLocalWorkspaceFixture();
  onTestFinished(fixture.close);
  const { dataRoot } = fixture;
  const shutdown = new AbortController().signal;
  const gatewayConfig = gateway(model('review', [leaf('local')]));
  const snapshot = {
    openKitConfig: {},
    userConfigs: [],
    internalRoleProfiles: { profiles: [] },
    gatewayConfig,
    providerRegistry: supply(gatewayConfig, [profile('local')]).registry,
  };
  const services = {
    dataRoot,
    shutdown,
    runtimeConfig: { current: () => snapshot },
    releaseIdentity: { releaseTag: null, sourceCommit: null },
  } as unknown as CoreServices;
  const pin = {
    responsibleUserId: fixture.memberIds[0]!,
    statementId: 'image-maintenance',
    statementDigest: `sha256:${'1'.repeat(64)}`,
  };
  const judgment = {
    ...pin,
    agentId: 'codex',
    currentDigest: `sha256:${'2'.repeat(64)}`,
    targetDigest: `sha256:${'3'.repeat(64)}`,
    reason: 'defaults_or_layout_changed',
    auditEventId: null,
  } as const;
  const turns = createAssistantTurns(dataRoot, shutdown);
  const agent = createOperationsAgent(services, {} as GatewayModule, turns, {
    authorizeStart: async () => ({
      ...pin,
      effect: 'allow',
      reason: 'granted',
      policyRevision: pin.statementDigest,
      evaluatedRules: undefined,
    }),
    authorizeOperation: async () => ({
      effect: 'deny',
      reason: 'policy_changed',
      policyRevision: 'unknown',
      evaluatedRules: undefined,
    }),
  });
  const turnId = agent.turnIdFor(judgment);
  return {
    start: () => agent.handleWorkerImageOutcome(judgment),
    run: vi.spyOn(turns, 'start'),
    wait: () => agent.waitForTurn(turnId),
    read: () => getTurn(serverHistory(dataRoot, CORE_CALLER), turnId),
  };
}

it('ends the Turn before returning a start decision write failure and never starts work', async () => {
  const work = await review();
  vi.spyOn(decisions, 'recordProductPermissionDecision').mockRejectedValueOnce(
    new Error('private detail')
  );
  await expect(work.start()).rejects.toThrow();
  const turn = await work.read();
  expect(turn.status).toBe('failed');
  expect(turn.error?.message).toMatch(/could not record.*decision/i);
  expect(turn.error?.message).not.toContain('private detail');
  expect((await work.start()).kind).toBe('already-handled');
  expect(work.run).not.toHaveBeenCalled();
});

it('keeps the refusal and warns once without storage details when its record fails', async () => {
  const work = await review();
  const record = decisions.recordProductPermissionDecision;
  vi.spyOn(decisions, 'recordProductPermissionDecision').mockImplementation(async (input) => {
    if (input.result === 'deny') throw new Error('private detail');
    await record(input);
  });
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect((await work.start()).kind).toBe('started');
  await work.wait();
  expect(await work.read()).toMatchObject({
    status: 'failed',
    error: { code: 'operations_authority_lost' },
  });
  expect(warning).toHaveBeenCalledTimes(1);
  const message = format(...warning.mock.calls[0]!);
  expect(message).toMatch(/refusal/i);
  expect(message).not.toContain('private detail');
});
