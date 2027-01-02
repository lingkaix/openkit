import { PolicySubjectV1Schema } from '@openkit/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  authorityActorFromActor,
  withWorkerWorkspaceMembership,
} from '../auth/workspace-membership-worker-read.js';
import { readCatalogConfiguration } from '../config/configuration-candidate.js';
import { preparePolicyConfiguration } from '../policy/configuration.js';
import type { PolicyProposal } from '../policy/statements.js';
import { evaluatePolicyKernel } from '../policy/workspace-access.js';
import {
  createLocalWorkspaceFixture,
  type WorkspaceFixture,
} from '../test-support/workspace-fixture.js';

const allowed = [
  'administration.configuration.read',
  'administration.schema.read',
  'administration.configuration.propose',
  'worker-environment.list',
  'worker-environment.status',
  'nanohost.runtime-target',
] as const;
const forbidden = [
  'administration.configuration.dispatch',
  'worker-environment.prepare',
  'worker-environment.recover',
  'unknown.operation',
] as const;
const serverResource = {
  kind: 'container',
  container: { owner: { kind: 'server' }, kind: 'server', id: 'server' },
} as const;

type DomainGrant = NonNullable<
  Extract<Parameters<typeof evaluatePolicyKernel>[0], { readonly domain: unknown }>['domain']
>;

let fixture: WorkspaceFixture;
let adminUserId: string;
let serverPolicyRevision: string;
let producedDomain: DomainGrant;
let subject: PolicyProposal['subject'];

beforeAll(async () => {
  fixture = await createLocalWorkspaceFixture();
  adminUserId = fixture.memberIds[0]!;
  const localAdminActor = { kind: 'local' as const, userId: adminUserId };
  const active = await readCatalogConfiguration(
    { dataRoot: fixture.dataRoot, actor: localAdminActor },
    'policy',
    'server'
  );
  if (!('expectedRevision' in active)) {
    throw new Error('Expected initialized Server Policy revision.');
  }
  serverPolicyRevision = active.expectedRevision;
  const prepared = await withWorkerWorkspaceMembership(
    { dataRoot: fixture.dataRoot },
    { mode: 'all', actor: authorityActorFromActor(localAdminActor) },
    () =>
      preparePolicyConfiguration({
        request: {
          targetFamily: 'policy',
          targetId: 'server',
          expectedRevision: serverPolicyRevision,
          changes: {
            proposed: { schemaVersion: 1, statements: [] },
            rationale: 'Initialize Server Policy with fixed investigation grant.',
          },
        },
        actor: localAdminActor,
        mode: 'local',
        coreDb: { dataRoot: fixture.dataRoot },
      })
  );
  const statement = prepared.policyProposal.proposed.statements.find(
    (entry) => entry.kind === 'agent-principal' && entry.agentId === 'security-investigation'
  );
  if (!statement || statement.kind !== 'agent-principal') {
    throw new Error('Expected preparePolicyConfiguration to create security-investigation grant.');
  }
  expect(statement.responsibleHumanId).toBe(adminUserId);
  expect(statement.authority).toEqual({ kind: 'human', userId: adminUserId });
  producedDomain = { id: statement.id, scope: statement.scope };
  subject = PolicySubjectV1Schema.parse({
    principal: { kind: 'agent', id: 'security-investigation' },
    onBehalfOf: adminUserId,
    actor: {
      kind: 'agent',
      id: 'security-investigation',
      responsibleUserId: adminUserId,
    },
    process: {
      workspaceId: fixture.workspaceId,
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-7000-8000-000000000001',
    },
    credentialKind: 'session',
    responsibleHumanId: adminUserId,
  });
});

afterAll(async () => {
  await fixture.close();
});

describe('E7 fixed investigation grant (NEW-only)', () => {
  it.each(allowed)('allows %s only within current human authority', async (operation) => {
    const decision = evaluatePolicyKernel({
      subject,
      operation,
      resource: serverResource,
      domain: producedDomain,
    });
    expect(decision.effect).toBe('allow');

    const nonAdminActor = {
      kind: 'session' as const,
      userId: adminUserId,
      sessionId: 'auth_00000000-0000-7000-8000-000000000001',
    };
    await expect(
      withWorkerWorkspaceMembership(
        { dataRoot: fixture.dataRoot },
        { mode: 'all', actor: authorityActorFromActor(nonAdminActor) },
        () =>
          preparePolicyConfiguration({
            request: {
              targetFamily: 'policy',
              targetId: 'server',
              expectedRevision: serverPolicyRevision,
              changes: {
                proposed: { schemaVersion: 1, statements: [] },
                rationale: 'Unauthorized human cannot author investigation grant.',
              },
            },
            actor: nonAdminActor,
            mode: 'server',
            coreDb: { dataRoot: fixture.dataRoot },
          })
      )
    ).rejects.toMatchObject({
      name: 'DeploymentAdminRequiredError',
      message: 'Current deployment administrator authority is required.',
    });
  });

  it.each(forbidden)('does not borrow broad human authority for %s', (operation) => {
    const result = evaluatePolicyKernel({
      subject,
      operation,
      resource: serverResource,
      domain: producedDomain,
    });
    expect(result.effect).toBe('deny');
    // Kernel vocabulary is missing-privilege; the product refusal maps it to not_granted.
    expect(result.reasons.map((reason) => reason.code)).toContain('missing-privilege');
    expect(result.reasons.every((reason) => reason.code !== 'restriction')).toBe(true);
  });

  it.each([
    { kind: 'domain' as const, change: { principal: { kind: 'human' as const } } },
    { kind: 'domain' as const, change: { principal: { kind: 'agent' as const, id: 'assistant' } } },
    { kind: 'uninitiated' as const, change: { onBehalfOf: null } },
  ])('does not grant a different or uninitiated Subject: %j', (entry) => {
    const unrelated = PolicySubjectV1Schema.parse({
      ...subject,
      ...(entry.kind === 'domain' && entry.change.principal.kind === 'human'
        ? { principal: { kind: 'human', id: adminUserId } }
        : entry.change),
    });
    for (const operation of allowed) {
      if (entry.kind === 'domain') {
        expect(
          evaluatePolicyKernel({
            subject: unrelated,
            operation,
            resource: serverResource,
            domain: producedDomain,
          }).effect
        ).toBe('deny');
      } else {
        expect(
          evaluatePolicyKernel({
            operation,
            mutating: false,
            facts: {
              activeUser: true,
              userId: adminUserId,
              administrator: true,
              credential: {
                kind: 'session',
                current: true,
                workspaceBound: false,
                readOnly: false,
              },
            },
            target: { kind: 'server' },
            policy: {
              subject: { ...unrelated, credentialKind: 'worker-package' },
              document: { schemaVersion: 1, statements: [] },
              documentScope: 'server',
              authorCurrent: () => true,
              anchorCurrent: () => true,
              now: Date.now(),
            },
          }).effect
        ).toBe('deny');
      }
    }
  });
});
