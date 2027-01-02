import { describe, expect, it } from 'vitest';
import {
  buildTelemetryConfigCorrelationAttributes,
  type EffectiveTurnSetup,
  evaluateConsecutiveTurnContinuity,
} from './config-turn-continuity.js';

const BASE_SETUP: EffectiveTurnSetup = {
  principalId: 'usr_alice',
  audienceKey: 'ws_1:shared',
  logicalModelId: 'core',
  modelContractDigest: `sha256:${'1'.repeat(64)}`,
  agentId: 'codex-worker',
  profileId: 'default',
  mandatoryInstructionsDigest: `sha256:${'2'.repeat(64)}`,
  toolSchemasDigest: `sha256:${'3'.repeat(64)}`,
  toolOrder: ['read_file', 'run_command'],
  authorizedAdditiveFacts: [
    {
      factId: 'mat_1',
      sourceKind: 'material',
      digest: `sha256:${'a'.repeat(64)}`,
      summaryText: 'Material 1 is available.',
    },
  ],
};

describe('S2 consecutive Turn continuity and metadata-only OTel correlation (ENG-SWITCH-GRANULARITY-1228)', () => {
  it('reuses stable prefix on unchanged effective setup and when a lower-priority default changes under an active pin', () => {
    const unchanged = evaluateConsecutiveTurnContinuity({
      previous: BASE_SETUP,
      next: { ...BASE_SETUP },
    });
    expect(unchanged).toEqual({
      outcome: 'reuse-prefix',
      keepSession: true,
      tailUpdates: [],
      reason: 'unchanged-effective-setup',
    });

    const underPin = evaluateConsecutiveTurnContinuity({
      previous: BASE_SETUP,
      next: { ...BASE_SETUP, pinnedSelectionActive: true },
    });
    expect(underPin.outcome).toBe('reuse-prefix');
    expect(underPin.reason).toBe('lower-priority-default-ignored-under-pin');
  });

  it('appends one tail update for additive authorized facts without elevating untrusted material or duplicating represented facts', () => {
    const decision = evaluateConsecutiveTurnContinuity({
      previous: BASE_SETUP,
      next: {
        ...BASE_SETUP,
        authorizedAdditiveFacts: [
          ...BASE_SETUP.authorizedAdditiveFacts,
          {
            factId: 'mat_2',
            sourceKind: 'material',
            digest: `sha256:${'b'.repeat(64)}`,
            summaryText: 'Material 2 added to Workspace.',
          },
        ],
      },
    });
    expect(decision.outcome).toBe('append-tail');
    expect(decision.keepSession).toBe(true);
    expect(decision.tailUpdates).toHaveLength(1);
    expect(decision.tailUpdates[0]?.factId).toBe('mat_2');
    expect(decision.tailUpdates[0]?.trustBoundary).toBe('untrusted-material');
  });

  it('immediately forces fresh context on revoked material, changed tool order, changed instructions, or different audience, and refuses when safe separation cannot be proved', () => {
    // Prior material revoked -> never postpone revocation for cache continuity.
    expect(
      evaluateConsecutiveTurnContinuity({
        previous: BASE_SETUP,
        next: { ...BASE_SETUP, authorizedAdditiveFacts: [] },
      })
    ).toEqual({
      outcome: 'fresh-context',
      keepSession: false,
      tailUpdates: [],
      reason: 'prior-material-revoked',
    });

    // Mandatory instructions changed -> immediately forces fresh context.
    expect(
      evaluateConsecutiveTurnContinuity({
        previous: BASE_SETUP,
        next: { ...BASE_SETUP, mandatoryInstructionsDigest: `sha256:${'f'.repeat(64)}` },
      })
    ).toEqual({
      outcome: 'fresh-context',
      keepSession: false,
      tailUpdates: [],
      reason: 'mandatory-instructions-changed',
    });

    // Tool order changed.
    expect(
      evaluateConsecutiveTurnContinuity({
        previous: BASE_SETUP,
        next: { ...BASE_SETUP, toolOrder: ['run_command', 'read_file'] },
      })
    ).toEqual({
      outcome: 'fresh-context',
      keepSession: false,
      tailUpdates: [],
      reason: 'tool-contract-or-order-changed',
    });

    // Audience changed — never bridges unrelated audiences.
    expect(
      evaluateConsecutiveTurnContinuity({
        previous: BASE_SETUP,
        next: { ...BASE_SETUP, audienceKey: 'ws_2:private' },
      })
    ).toEqual({
      outcome: 'fresh-context',
      keepSession: false,
      tailUpdates: [],
      reason: 'principal-or-audience-changed',
    });

    // Unprovable safe separation refuses.
    expect(
      evaluateConsecutiveTurnContinuity({
        previous: BASE_SETUP,
        next: BASE_SETUP,
        safeSeparationProvable: false,
      })
    ).toEqual({
      outcome: 'refuse',
      keepSession: false,
      tailUpdates: [],
      reason: 'unsafe-separation-unprovable',
    });
  });

  it('builds strictly metadata-only OTel correlation attributes', () => {
    const policyRevision = `sha256:${'7'.repeat(64)}`;
    const attrs = buildTelemetryConfigCorrelationAttributes({
      turnConfigRefs: [
        {
          key: { scopeKind: 'server', ownerId: 'server', kind: 'gateway', instanceId: 'default' },
          revisionId: `sha256:${'9'.repeat(64)}`,
          documentDigest: `sha256:${'8'.repeat(64)}`,
        },
      ],
      activePolicyRevisionId: policyRevision,
      agentId: 'codex-worker',
      logicalModelId: 'core',
    });
    expect(Object.keys(attrs).sort()).toEqual([
      'openkit.agent.id',
      'openkit.config.revision',
      'openkit.logical_model.id',
      'openkit.policy.revision',
    ]);
    expect(attrs['openkit.agent.id']).toBe('codex-worker');
    expect(attrs['openkit.logical_model.id']).toBe('core');
    expect(attrs['openkit.policy.revision']).toBe(policyRevision);
    expect(attrs['openkit.config.revision']).toMatch(/^sha256:[0-9a-f]{64}$/u);
    expect(attrs['openkit.config.revision']).not.toContain('server');
    expect(attrs['openkit.config.revision']).not.toContain('gateway');
    expect(attrs['openkit.config.revision']).not.toContain('8'.repeat(16));
  });
});
