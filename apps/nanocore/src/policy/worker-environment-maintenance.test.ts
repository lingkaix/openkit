import { parseWorkspacePolicyDocument } from '@openkit/config-schema';
import { policyDigest } from '@openkit/protocol/digest';
import { describe, expect, it, vi } from 'vitest';
import * as identity from '../auth/identity-storage.js';
import {
  buildPolicySnapshotFromActiveServerPolicy,
  EMPTY_COMPILED_SERVER_POLICY,
  runWithAdmittedPolicySnapshot,
} from './admitted-document.js';
import { preparePolicyDocument, validatePolicyDocument } from './statements.js';
import { currentMaintenance, evaluateWorkerMaintenance } from './worker-environment-maintenance.js';
import { evaluatePolicyKernel } from './workspace-access.js';

const human = { kind: 'human' as const, id: 'usr_00000000-0000-7000-8000-000000000001' };
const other = 'usr_00000000-0000-7000-8000-000000000002';
const owner = { kind: 'server' as const };
const agent = { owner, kind: 'agent', id: 'worker-a' };
const server = { owner, kind: 'server', id: 'server' };
const resource = { kind: 'container' as const, container: agent };
const now = '2026-12-25T12:00:00.000Z';
const permission = {
  id: 'worker-a-upkeep',
  kind: 'permission',
  grant: { kind: 'worker-environment-maintenance' },
  state: 'active',
  effect: 'allow',
  author: human,
  authority: { kind: 'human', userId: human.id },
  authoredAt: '2026-12-24T00:00:00.000Z',
  lifetime: { anchor: agent },
  scope: {
    subjects: [human],
    actions: ['worker-environment.maintenance-apply'],
    resources: [resource],
  },
};
const prohibition = {
  ...permission,
  id: 'stop-api',
  author: { kind: 'human', id: other },
  authority: { kind: 'human', userId: other },
  effect: 'prohibit',
  grant: { kind: 'ordinary' },
  lifetime: { anchor: server },
  scope: {
    subjects: [human],
    actions: ['api.call'],
    resources: [{ kind: 'container', container: server }],
  },
};
const document = (...statements: unknown[]) => ({ schemaVersion: 1, statements });
const evaluate = (statements: unknown[], active = true, agentId = agent.id) =>
  evaluateWorkerMaintenance(
    validatePolicyDocument(document(...statements)),
    agentId,
    Date.parse(now),
    (id) => active && id === human.id
  );

describe('Worker environment maintenance in Server Policy', () => {
  it('accepts the author as the only subject and refuses Workspace Policy and a different writer', () => {
    const proposed = document(permission);
    expect(validatePolicyDocument(proposed)).toEqual(proposed);
    expect(() =>
      parseWorkspacePolicyDocument('ws_00000000-0000-7000-8000-000000000001', proposed)
    ).toThrow();
    const input = { current: validatePolicyDocument(document()), proposed, now };
    expect(preparePolicyDocument({ ...input, userId: human.id }).diff.added).toEqual([
      permission.id,
    ]);
    expect(() => preparePolicyDocument({ ...input, userId: other })).toThrow();
  });

  it('refuses wider or ambiguous scope, another subject and non-allow effects', () => {
    const { scope } = permission;
    const wildcard = { ...agent, id: '*' };
    for (const change of [
      { effect: 'prohibit' },
      { effect: 'require_approval' },
      { authority: { kind: 'human', userId: other } },
      { lifetime: { anchor: agent, uses: 1 } },
      { lifetime: { anchor: server } },
      { scope: { ...scope, subjects: [{ kind: 'human', id: other }] } },
      { scope: { ...scope, subjects: [{ kind: 'agent', id: agent.id }] } },
      { scope: { ...scope, subjects: [human, { kind: 'human', id: other }] } },
      { scope: { ...scope, resources: [resource, { ...resource, container: server }] } },
      { scope: { ...scope, actions: ['api.call'] } },
      {
        scope: { ...scope, resources: [{ ...resource, container: wildcard }] },
        lifetime: { anchor: wildcard },
      },
    ])
      expect(() => validatePolicyDocument(document({ ...permission, ...change }))).toThrow();
  });

  it('does not turn the maintenance grant into an ordinary authority', () => {
    const admitted = validatePolicyDocument(document(permission));
    for (const operation of ['api.call', 'worker-environment.maintenance-apply']) {
      expect(
        evaluatePolicyKernel({
          operation,
          subject: { principal: human, process: null },
          resource,
          domain: null,
          policy: {
            documentScope: 'server',
            document: admitted,
            authorCurrent: () => true,
            anchorCurrent: () => true,
            now: Date.parse(now),
          },
        }).effect
      ).toBe('deny');
    }
  });

  it('captures the bound permission author and refuses a replaced or missing head during membership capture', async () => {
    const dataRoot = '/maintenance-authority';
    const active = validatePolicyDocument(document(permission));
    const head = {
      headRevisionId: 'first',
      origin: 'publication' as const,
      installationAuditId: null,
      contentDigest: policyDigest(active),
      document: active,
      shippedDefaultsApply: false,
      writes: 1,
    };
    const bound = buildPolicySnapshotFromActiveServerPolicy(dataRoot, head);
    // A stale empty runtime view must neither hide the author nor vouch for an unchanged head.
    const source = {
      dataRoot,
      runtimeConfig: { current: () => ({ compiledServerPolicy: EMPTY_COMPILED_SERVER_POLICY }) },
    };
    const check = () =>
      runWithAdmittedPolicySnapshot(bound, () =>
        currentMaintenance(source, agent.id, ['worker-environment.maintenance-apply'])
      );
    const read = vi.spyOn(identity, 'readCoreAuthorityOffMain');
    try {
      const facts: identity.CoreAuthorityReadResult = {
        visibleWorkspaces: [],
        authority: {
          dataRoot,
          mode: 'none',
          workspaces: {},
          workspacesComplete: false,
          users: { [human.id]: { active: true, kind: 'local' } },
          tokensById: {},
        },
      };
      read.mockResolvedValueOnce({ ...facts, serverPolicy: head });
      await expect(check()).resolves.toMatchObject({
        effect: 'allow',
        responsibleUserId: human.id,
        policyRevision: head.contentDigest,
      });
      expect.soft(read).toHaveBeenCalledWith(
        dataRoot,
        expect.objectContaining({
          extraUserIds: [human.id],
          includeAdminTokensForUserIds: [human.id],
        })
      );
      read.mockResolvedValueOnce({
        ...facts,
        serverPolicy: { ...head, headRevisionId: 'second', writes: 2 },
      });
      await expect
        .soft(check())
        .resolves.toMatchObject({ effect: 'deny', reason: 'policy_changed' });
      read.mockResolvedValueOnce(facts);
      await expect(check()).resolves.toMatchObject({ effect: 'deny', reason: 'policy_unreadable' });
    } finally {
      read.mockRestore();
    }
  });

  it('requires a live permission for this Agent and a current administrator, with optional expiry', () => {
    expect(evaluate([permission])).toMatchObject({
      effect: 'allow',
      responsibleUserId: human.id,
      statementId: permission.id,
      statementDigest: policyDigest(permission),
      policyRevision: policyDigest(document(permission)),
    });
    expect(evaluate([permission], true, 'worker-b').effect).toBe('deny');
    expect(evaluate([]).effect).toBe('deny');
    expect(evaluate([{ ...permission, state: 'inactive' }]).effect).toBe('deny');
    expect(evaluate([permission], false)).toMatchObject({
      effect: 'deny',
      reason: 'permission_author_inactive',
    });
    expect(evaluate([{ ...permission, lifetime: { anchor: agent, notAfter: now } }])).toMatchObject(
      { effect: 'deny', reason: 'permission_expired' }
    );
    expect(
      evaluate([
        { ...permission, lifetime: { anchor: agent, notAfter: '2026-12-25T12:00:00.001Z' } },
      ]).effect
    ).toBe('allow');
  });

  it('honors a server API restriction after its author loses authority, and quarantine on the Agent or server', () => {
    expect(evaluate([permission, prohibition])).toMatchObject({
      effect: 'deny',
      reason: 'no_permission',
    });
    expect(evaluate([permission, { ...prohibition, state: 'inactive' }]).effect).toBe('allow');
    for (const container of [agent, server, { ...agent, id: 'worker-b' }]) {
      const quarantine = {
        ...prohibition,
        lifetime: {
          anchor: { owner, kind: 'quarantine', id: 'aud_00000000-0000-7000-8000-000000000001' },
        },
        scope: { ...prohibition.scope, resources: [{ ...resource, container }] },
      };
      expect(evaluate([permission, quarantine]).effect).toBe(
        container.id === 'worker-b' ? 'allow' : 'deny'
      );
    }
  });
});
