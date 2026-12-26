import { allocateEntityId } from '@openkit/protocol';
import { describe, expect, it } from 'vitest';
import { GRANT_VALUE_HANDOUT_DISCLOSURE } from './vault-admin.js';
import {
  ListVaultGrantRequestsResponseSchema,
  RequestVaultGrantSchema,
  VaultGrantRequestTermsSchema,
  VaultGrantRequestViewSchema,
} from './vault-grant-requests.js';
import { VAULT_OPERATION_DEFINITIONS } from './vault-operations.js';

const terms = {
  referenceId: allocateEntityId('vault'),
  ownerScope: 'workspace',
  lifetime: 'workspace',
  injectionPath: 'gateway-only',
};

describe('supported secret-use request schema', () => {
  it('admits only current scope, lifetime and sink combinations', () => {
    expect(VaultGrantRequestTermsSchema.safeParse(terms).success).toBe(true);
    expect(
      VaultGrantRequestTermsSchema.safeParse({ ...terms, ownerScope: 'server', lifetime: 'server' })
        .success
    ).toBe(true);
    expect(
      VaultGrantRequestTermsSchema.safeParse({ ...terms, injectionPath: 'runtime-env' }).success
    ).toBe(true);
    for (const changed of [
      { ...terms, lifetime: 'turn' },
      { ...terms, lifetime: 'server' },
      { ...terms, ownerScope: 'server', lifetime: 'server', injectionPath: 'runtime-env' },
      { ...terms, injectionPath: 'runtime-env', targetCapabilityId: 'mcp.call-tool' },
      { ...terms, injectionPath: 'backend-provider' },
      { ...terms, targetCapabilityId: 'mcp' },
    ])
      expect(VaultGrantRequestTermsSchema.safeParse(changed).success).toBe(false);
  });
  it('rejects material, free text and raw secret-shaped identifiers before durable capture', () => {
    for (const changed of [
      { ...terms, material: 'synthetic-private-value' },
      { ...terms, reason: 'synthetic-private-value' },
      { ...terms, targetAgentId: 'ghp_FAKE_8af1' },
      { ...terms, mcpSource: { serverId: 'ghp_FAKE_8af1', slot: 'token' } },
    ])
      expect(VaultGrantRequestTermsSchema.safeParse(changed).success).toBe(false);
    const request = {
      workspaceId: allocateEntityId('ws'),
      threadId: allocateEntityId('th'),
      requestId: '11111111-1111-4111-8111-111111111111',
      terms,
    };
    expect(RequestVaultGrantSchema.safeParse(request).success).toBe(true);
    expect(RequestVaultGrantSchema.safeParse({ ...request, actorId: 'another-user' }).success).toBe(
      false
    );
  });
});

const view = {
  approvalRequestId: 'approval_fixture',
  workspaceId: allocateEntityId('ws'),
  threadId: allocateEntityId('th'),
  raisingTurnId: allocateEntityId('tu'),
  responsibleUserId: allocateEntityId('usr'),
  requesterKind: 'person',
  agentId: null,
  launchId: null,
  terms,
  state: 'pending',
  resolution: null,
  ending: null,
  claim: 'unclaimed',
  disposition: null,
  delivery: 'undelivered',
  decidingActorId: null,
  grantId: null,
  createdAt: '2026-10-16T00:00:00.000Z',
  effect: { status: 'available', summary: 'Review exact terms', detail: 'Synthetic exact terms' },
  handsOutSecretValue: false,
  valueDisclosure: null,
  canApprove: true,
  canIssue: false,
};
describe('descriptive grant request readers', () => {
  it('discards inert additions and rejects unsupported core and authority-bearing terms', () => {
    const parsed = VaultGrantRequestViewSchema.parse({ ...view, displayHint: 'inert fixture' });
    expect(parsed).toEqual(view);
    expect(
      ListVaultGrantRequestsResponseSchema.parse({
        workspaceId: view.workspaceId,
        threadId: view.threadId,
        items: [{ ...view, displayHint: 'inert fixture' }],
        displayHint: 'inert fixture',
      })
    ).toEqual({ workspaceId: view.workspaceId, threadId: view.threadId, items: [view] });
    expect(VaultGrantRequestViewSchema.safeParse({ ...view, state: 'unsupported' }).success).toBe(
      false
    );
    expect(
      VaultGrantRequestViewSchema.safeParse({
        ...view,
        terms: { ...terms, additionalAuthority: true },
      }).success
    ).toBe(false);
    for (const operation of [
      'vault.server-mcp-injection-plan-list',
      'vault.server-mcp-injection-receipt-list',
    ] as const) {
      const schema = VAULT_OPERATION_DEFINITIONS[operation].outputSchema;
      expect(schema.parse({ items: [], displayHint: 'inert fixture' })).toEqual({ items: [] });
      expect(schema.safeParse({ items: 'unsupported' }).success).toBe(false);
    }
  });
  it('accepts canonical references for both supported scopes and rejects a wrong entity kind', () => {
    expect(
      VaultGrantRequestTermsSchema.safeParse({ ...terms, referenceId: allocateEntityId('grant') })
        .success
    ).toBe(false);
    for (const ownerScope of ['workspace', 'server'] as const) {
      expect(
        VaultGrantRequestTermsSchema.safeParse({
          ...terms,
          referenceId: allocateEntityId('vault'),
          ownerScope,
          lifetime: ownerScope,
        }).success
      ).toBe(true);
      expect(
        VaultGrantRequestTermsSchema.safeParse({
          ...terms,
          referenceId: 'ghp_FAKE_8af1',
          ownerScope,
          lifetime: ownerScope,
        }).success
      ).toBe(false);
    }
  });
});

// Accepted Login sharing: ruling part A/D and Emphasis 2. The grant remains Workspace-owned.
describe('User Login Workspace share request terms', () => {
  const loginTerms = { ...terms, injectionPath: 'runtime-token' };

  it('admits exact Workspace runtime-token terms without inventing a User grant scope', () => {
    expect(VaultGrantRequestTermsSchema.parse(loginTerms)).toEqual(loginTerms);
    const bounded = {
      ...loginTerms,
      targetAgentId: 'agent_codex_host',
      targetLaunchId: allocateEntityId('launch'),
      expiresAt: '2099-01-01T00:00:00.000Z',
    };
    expect(VaultGrantRequestTermsSchema.parse(bounded)).toEqual(bounded);
    expect(
      RequestVaultGrantSchema.safeParse({
        workspaceId: view.workspaceId,
        threadId: view.threadId,
        requestId: '22222222-2222-4222-8222-222222222222',
        terms: bounded,
      }).success
    ).toBe(true);
  });

  it('refuses unsupported runtime-token scopes, lifetimes and capability targeting', () => {
    for (const changed of [
      { ...loginTerms, ownerScope: 'user', lifetime: 'user' },
      { ...loginTerms, ownerScope: 'server', lifetime: 'server' },
      { ...loginTerms, lifetime: 'server' },
      { ...loginTerms, lifetime: 'turn' },
      { ...loginTerms, targetCapabilityId: 'mcp.call-tool' },
    ])
      expect(VaultGrantRequestTermsSchema.safeParse(changed).success).toBe(false);
  });

  it('rejects caller-supplied owner, account, material and locator authority', () => {
    for (const extra of [
      { userId: allocateEntityId('usr') },
      { accountId: 'synthetic-account-equality' },
      { login: { provider: 'codex', accountId: 'synthetic-account-equality', quarantined: false } },
      { material: 'synthetic-login-share-material' },
      { backendLocator: 'synthetic-login-share-locator' },
    ]) {
      expect(VaultGrantRequestTermsSchema.safeParse({ ...loginTerms, ...extra }).success).toBe(
        false
      );
      expect(
        RequestVaultGrantSchema.safeParse({
          workspaceId: view.workspaceId,
          threadId: view.threadId,
          requestId: '33333333-3333-4333-8333-333333333333',
          terms: loginTerms,
          ...extra,
        }).success
      ).toBe(false);
    }
  });

  it('reads the same exact runtime-token request through the existing descriptive envelope', () => {
    const shared = {
      ...view,
      terms: loginTerms,
      handsOutSecretValue: true,
      valueDisclosure: GRANT_VALUE_HANDOUT_DISCLOSURE,
    };
    expect(VaultGrantRequestViewSchema.parse({ ...shared, displayHint: 'inert' })).toEqual(shared);
    expect(
      ListVaultGrantRequestsResponseSchema.parse({
        workspaceId: view.workspaceId,
        threadId: view.threadId,
        items: [shared],
      }).items
    ).toEqual([shared]);
  });
});
