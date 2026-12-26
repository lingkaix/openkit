import { allocateEntityId } from '@openkit/protocol';
import { describe, expect, it } from 'vitest';
import {
  GRANT_VALUE_HANDOUT_DISCLOSURE,
  handsOutSecretValue,
  ListWorkspaceVaultGrantsResponseSchema,
  WorkspaceVaultGrantSchema,
} from './index.js';

const workspaceId = allocateEntityId('ws');
const grantId = allocateEntityId('grant');
const vaultReferenceId = allocateEntityId('vault');
const launchId = allocateEntityId('launch');
const policyDecisionId = allocateEntityId('pd');
const timestamp = '2026-10-16T00:00:00.000Z';

const validGrant = {
  issuance: 'target' as const,
  grantId,
  vaultReferenceId,
  ownerScope: 'workspace' as const,
  workspaceId,
  userId: null,
  subjectSummary: 'Codex worker runtime environment',
  targetAgentId: 'agent_codex',
  targetLaunchId: launchId,
  targetCapabilityId: null,
  allowedInjectionPaths: ['runtime-env'],
  lifetime: 'launch' as const,
  policyDecisionId,
  approvalId: 'approval_1',
  status: 'active' as const,
  createdAt: timestamp,
  expiresAt: null,
};

describe('workspace vault grant schemas', () => {
  it('admits valid WorkspaceVaultGrantSchema metadata and refuses raw secret-shaped strings or non-null userId', () => {
    expect(WorkspaceVaultGrantSchema.parse(validGrant)).toEqual(validGrant);
    for (const lifetime of ['capability-call', 'turn', 'workspace', 'server'] as const) {
      expect(WorkspaceVaultGrantSchema.parse({ ...validGrant, lifetime }).lifetime).toBe(lifetime);
    }
    for (const lifetime of ['session', 'until-revoked'] as const) {
      expect(WorkspaceVaultGrantSchema.safeParse({ ...validGrant, lifetime }).success).toBe(false);
    }

    for (const invalid of [
      { ...validGrant, ownerScope: 'server' },
      { ...validGrant, userId: allocateEntityId('usr') },
      { ...validGrant, subjectSummary: 'leaked sk-fixture token' },
      { ...validGrant, allowedInjectionPaths: ['hf_fixture'] },
      { ...validGrant, extraField: true },
    ]) {
      expect(WorkspaceVaultGrantSchema.safeParse(invalid).success).toBe(false);
    }

    expect(
      ListWorkspaceVaultGrantsResponseSchema.parse({
        workspaceId,
        items: [
          {
            ...validGrant,
            handsOutSecretValue: true,
            valueDisclosure: GRANT_VALUE_HANDOUT_DISCLOSURE,
          },
        ],
      }).items
    ).toHaveLength(1);
  });
  it('classifies secret hand-out visibility across injection paths', () => {
    expect(handsOutSecretValue('gateway-only')).toBe(false);
    expect(handsOutSecretValue('external-handle')).toBe(false);
    expect(handsOutSecretValue('runtime-file')).toBe(true);
    expect(handsOutSecretValue('runtime-env')).toBe(true);
    expect(handsOutSecretValue('runtime-token')).toBe(true);
    expect(handsOutSecretValue('future-secret-path')).toBe(true);
    expect(handsOutSecretValue('')).toBe(true);
  });
});
