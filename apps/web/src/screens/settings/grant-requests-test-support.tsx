import type { VaultGrantRequestTerms, VaultGrantRequestView } from '@openkit/app-api-schemas';
import type { CoreClient } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { renderForm as render } from '../../test/form-check';
import { approval, dashboard, ITEM } from '../chat/timeline/__fixtures__/tw57fix';
import { VaultGrantRequestsPanel } from './VaultGrantRequestsPanel';

export const WORKSPACE_ID = allocateEntityId('ws');
export const THREAD_ID = allocateEntityId('th');
export const TURN_ID = allocateEntityId('tu');
export const USER_ID = allocateEntityId('usr');
export const REFERENCE_ID = allocateEntityId('vault');
export const REQUESTED_REFERENCE_ID = allocateEntityId('vault');
export const GRANT_ID = allocateEntityId('grant');

export const references = [
  { referenceId: REFERENCE_ID, secretKind: 'github-token', currentVersion: 2, status: 'active' },
  {
    referenceId: REQUESTED_REFERENCE_ID,
    secretKind: 'service',
    currentVersion: 1,
    status: 'active',
  },
];
export const terms: VaultGrantRequestTerms = {
  referenceId: REFERENCE_ID,
  ownerScope: 'workspace',
  lifetime: 'workspace',
  injectionPath: 'gateway-only',
  targetAgentId: 'agent_review',
  targetCapabilityId: 'mcp.call-tool',
};
export const effectDetail = JSON.stringify({ operation: 'vault.grant-issue', terms });
export const request: VaultGrantRequestView = {
  approvalRequestId: 'apr_fixture',
  workspaceId: WORKSPACE_ID,
  threadId: THREAD_ID,
  raisingTurnId: TURN_ID,
  responsibleUserId: USER_ID,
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
  handsOutSecretValue: false,
  valueDisclosure: null,
  canApprove: true,
  canIssue: true,
  effect: { status: 'available', summary: 'Review credential-use authority', detail: effectDetail },
};

/** Observe production controls over the definition-derived client without browser storage or material inputs. */
export function setup(row: VaultGrantRequestView = request, beside?: ReactNode) {
  const operations = {
    'workspace.resources': vi.fn().mockResolvedValue({
      agents: [
        { id: 'agent_review', name: 'Reviewer', status: 'enabled' },
        { id: 'agent_selected', name: 'Selected reviewer', status: 'enabled' },
      ],
    }),
    'thread.list': vi
      .fn()
      .mockResolvedValue({ items: [{ id: THREAD_ID, name: 'Review', status: 'active' }] }),
    'vault.grant-request-list': vi
      .fn()
      .mockResolvedValue({ workspaceId: WORKSPACE_ID, threadId: THREAD_ID, items: [row] }),
    'vault.grant-request': vi.fn().mockResolvedValue(row),
    'thread.dashboard': vi.fn().mockResolvedValue({
      ...dashboard(),
      pendingRequests: [
        {
          requestId: row.approvalRequestId,
          state: 'pending',
          canRespond: true,
          approvalEffect: row.effect,
        },
      ],
    }),
    'attention.list': vi.fn().mockResolvedValue({
      items: [
        {
          workspaceId: WORKSPACE_ID,
          id: 'waiting',
          threadId: THREAD_ID,
          turnId: TURN_ID,
          itemId: ITEM,
          kind: 'approval',
          createdAt: row.createdAt,
          source: {
            workspaceId: WORKSPACE_ID,
            threadId: THREAD_ID,
            turnId: TURN_ID,
            type: 'approval',
            approvalRequestId: row.approvalRequestId,
            itemId: ITEM,
          },
          actions: [
            { kind: 'grant_approval' },
            { kind: 'deny_approval' },
            { kind: 'withdraw_request' },
          ],
        },
      ],
    }),
    'thread.item-body': vi.fn().mockResolvedValue({
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      turnId: TURN_ID,
      item: {
        ...approval(),
        owner: { kind: 'workspace', workspaceId: WORKSPACE_ID },
        threadId: THREAD_ID,
        turnId: TURN_ID,
        approvalRequestId: row.approvalRequestId,
      },
    }),
    'approval.respond': vi.fn().mockResolvedValue({}),
    'turn.interrupt': vi.fn().mockRejectedValue(new TypeError('Failed to fetch')),
    'pending-request.withdraw': vi.fn().mockResolvedValue({}),
    'vault.grant-issue': vi.fn().mockResolvedValue({ ...row, grantId: GRANT_ID }),
  };
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const mounted = render(
    <QueryClientProvider client={cache}>
      <CoreClientProvider
        client={
          { core: { meta: vi.fn().mockResolvedValue({}) }, operations } as unknown as CoreClient
        }
      >
        <VaultGrantRequestsPanel references={references} workspaceId={WORKSPACE_ID} />
        {beside}
      </CoreClientProvider>
    </QueryClientProvider>
  );
  return { operations, cache, ...mounted };
}
