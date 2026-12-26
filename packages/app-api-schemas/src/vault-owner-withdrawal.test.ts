import { allocateEntityId } from '@openkit/protocol';
import { describe, expect, it } from 'vitest';
import {
  OPERATION_DEFINITIONS,
  type OperationDefinition,
  operationMcpEligible,
} from './operation-definitions.js';
import {
  GRANT_VALUE_HANDOUT_DISCLOSURE,
  grantValueDisclosure,
  handsOutSecretValue,
  providerRevocationUrlForSecretKind,
} from './vault-admin.js';

describe('User owner grant withdrawal contract', () => {
  it('declares fixed User admission and the existing explicit Workspace mutation fence', () => {
    // Harness Subscription Logins and Operation Definition: departed owners need User admission.
    const definition = (OPERATION_DEFINITIONS as Record<string, OperationDefinition>)[
      'vault.grant-withdraw'
    ];
    expect(definition, 'User owner withdrawal is missing from the public registry.').toBeDefined();
    expect(definition).toMatchObject({
      binding: 'json',
      returnsOneTimeSecret: false,
      successStatus: 200,
      scope: { kind: 'user' },
      target: { kind: 'user' },
      mutationTarget: { kind: 'body-workspace', field: 'workspaceId' },
      policyOperation: 'vault.admin',
      mutating: true,
    });
    expect(definition!.credentials).toEqual(
      expect.arrayContaining(['local-user', 'user-session', 'deployment-administrator'])
    );
    expect(definition!.credentials).not.toContain('worker-package');
    expect(definition!.credentials).not.toContain('coordinator');
    expect(definition!.insertionPoints?.stages).toEqual(
      expect.arrayContaining(['propose', 'decide', 'commit', 'completed'])
    );
    expect(operationMcpEligible(definition!)).toBe(true);
    const input = { workspaceId: allocateEntityId('ws'), grantId: allocateEntityId('grant') };
    expect(definition!.inputSchema.parse(input)).toEqual(input);
    for (const field of [
      'userId',
      'ownerUserId',
      'actor',
      'referenceId',
      'policyDecisionId',
      'material',
      'credentialValue',
    ])
      expect(definition!.inputSchema.safeParse({ ...input, [field]: 'synthetic' }).success).toBe(
        false
      );
    expect(definition!.inputSchema.safeParse({ grantId: input.grantId }).success).toBe(false);
    expect(
      definition!.inputSchema.safeParse({ ...input, grantId: allocateEntityId('vault') }).success
    ).toBe(false);
  });

  it('keeps current Workspace grant administration, withdrawal, inspection, and Server MCP admission scopes', () => {
    for (const id of ['vault.grant-create', 'vault.grant-narrow'] as const)
      expect(OPERATION_DEFINITIONS[id]).toMatchObject({
        scope: { kind: 'body-workspace', field: 'workspaceId' },
        target: { kind: 'workspace' },
        policyOperation: 'vault.admin',
      });
    expect(OPERATION_DEFINITIONS['vault.grant-issue']).toMatchObject({
      scope: { kind: 'body-workspace', field: 'workspaceId' },
      target: { kind: 'addressed-thread', threadField: 'threadId', missing: 'not-found' },
      policyOperation: 'vault.admin',
    });
    for (const id of [
      'vault.secret-revoke',
      'vault.secret-emergency-revoke',
      'vault.grant-revoke',
      'vault.withdrawal-preview',
    ] as const)
      expect(OPERATION_DEFINITIONS[id]).toMatchObject({
        scope: { kind: 'body-workspace', field: 'workspaceId' },
        target: { kind: 'workspace' },
        policyOperation: 'vault.withdraw',
      });
    expect(OPERATION_DEFINITIONS['vault.secret-emergency-revoke']).toMatchObject({
      mutating: true,
      credentials: ['local-user', 'user-session', 'deployment-administrator'],
    });
    expect(operationMcpEligible(OPERATION_DEFINITIONS['vault.secret-emergency-revoke'])).toBe(true);
    expect(OPERATION_DEFINITIONS['vault.withdrawal-preview'].mutating).toBe(false);
    const previewInput = OPERATION_DEFINITIONS['vault.withdrawal-preview'].inputSchema;
    const workspaceId = allocateEntityId('ws');
    const referenceId = allocateEntityId('vault');
    const grantId = allocateEntityId('grant');
    expect(previewInput.safeParse({ workspaceId, referenceId }).success).toBe(true);
    expect(previewInput.safeParse({ workspaceId, grantId }).success).toBe(true);
    expect(previewInput.safeParse({ workspaceId }).success).toBe(false);
    expect(previewInput.safeParse({ workspaceId, referenceId, grantId }).success).toBe(false);
    for (const id of [
      'vault.reference-list',
      'vault.grant-list',
      'vault.injection-plan-list',
      'vault.injection-receipt-list',
    ] as const)
      expect(OPERATION_DEFINITIONS[id]).toMatchObject({
        scope: { kind: 'body-workspace', field: 'workspaceId' },
        target: { kind: 'workspace' },
        policyOperation: 'vault.read',
      });
    expect(OPERATION_DEFINITIONS['vault.server-mcp-grant-revoke'].scope).toEqual({
      kind: 'server',
    });
  });

  it('classifies secret hand-out paths closed around mediated paths and discloses hand-out paths', () => {
    expect(handsOutSecretValue('gateway-only')).toBe(false);
    expect(handsOutSecretValue('external-handle')).toBe(false);
    for (const path of ['runtime-env', 'runtime-file', 'runtime-token', 'future-path']) {
      expect(handsOutSecretValue(path)).toBe(true);
    }
    expect(grantValueDisclosure(['gateway-only', 'external-handle'])).toBeNull();
    expect(grantValueDisclosure(['gateway-only', 'runtime-token'])).toBe(
      GRANT_VALUE_HANDOUT_DISCLOSURE
    );
    expect(providerRevocationUrlForSecretKind('github-token')).toBe(
      'https://github.com/settings/tokens'
    );
    expect(providerRevocationUrlForSecretKind('custom-api-key')).toBeNull();
  });
});
