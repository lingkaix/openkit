import { randomUUID } from 'node:crypto';
import type {
  PolicyBindingV1Schema,
  PolicyDocumentV1,
  PolicyPermissionV1Schema,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import type { z } from 'zod';
import { resolveSessionDeploymentAdminTokenIdOffMain } from '../auth/identity-storage.js';
import {
  createConfigurationRevisionRegistry,
  createConfigurationRevisionService,
} from '../config/configuration-revisions.js';
import { policyRevisionKind } from '../policy/policy-revision-kind.js';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';

const personOf = (id: string) => ({ kind: 'human' as const, id });

/** Lets the Assistant answer in conversations, as an administrator does with the shipped defaults. */
export function arrangeConversationPolicy(
  dataRoot: string,
  administratorId: string
): Promise<void> {
  const server = { owner: { kind: 'server' as const }, kind: 'server' as const, id: 'server' };
  return arrangePolicy(
    dataRoot,
    administratorId,
    ['owner-direct', 'workspace-members'].map((id) => ({
      id: `context-preset.${id}`,
      effect: 'allow',
      scope: {
        subjects: [personOf(administratorId)],
        actions: ['workspace.configure'],
        resources: [
          { kind: 'container', container: { owner: server.owner, kind: 'context-preset', id } },
        ],
      },
      lifetime: { anchor: server },
    }))
  );
}

/** Turns groups of entries off for the whole server, as an administrator does. */
export function arrangeSwitchedOff(
  dataRoot: string,
  administratorId: string,
  ...groups: readonly string[]
): Promise<void> {
  return arrangePolicy(
    dataRoot,
    administratorId,
    groups.map((group) => switchOf(administratorId, group))
  );
}

/** The statement of an administrator that turns one group of entries off. */
export function switchOf(administratorId: string, group: string) {
  const owner = { kind: 'server' as const };
  return {
    id: `route-group-switch.${group}`,
    kind: 'permission' as const,
    state: 'active' as const,
    effect: 'prohibit' as const,
    grant: { kind: 'ordinary' as const },
    author: personOf(administratorId),
    authority: { kind: 'human' as const, userId: administratorId },
    authoredAt: '2026-12-22T00:00:00.000Z',
    scope: {
      subjects: [personOf(administratorId)],
      actions: ['workspace.configure' as const],
      resources: [
        {
          kind: 'container' as const,
          container: { owner, kind: 'route-group-switch' as const, id: group },
        },
      ],
    },
    lifetime: { anchor: { owner, kind: 'server' as const, id: 'server' } },
  };
}

/** Restricts one Tool for the work of one person in one Workspace. */
export function arrangeToolRestriction(
  dataRoot: string,
  administratorId: string,
  restriction: {
    readonly workspaceId: string;
    readonly userId: string;
    readonly serverId: string;
    readonly toolName: string;
    readonly effect: 'prohibit' | 'require_approval';
  }
): Promise<void> {
  const { workspaceId, userId, serverId, toolName, effect } = restriction;
  const anchor = {
    owner: { kind: 'workspace' as const, workspaceId },
    kind: 'workspace' as const,
    id: workspaceId,
  };
  return arrangePolicy(dataRoot, administratorId, [
    {
      id: 'restricted-tool',
      effect,
      scope: {
        subjects: [personOf(userId)],
        actions: ['tool.use'],
        resources: [{ kind: 'mcp-tool', workspaceId, serverId, toolName }],
      },
      lifetime: { anchor },
    },
  ]);
}

/** The statement that takes rights from one person in the whole server. */
export function restrictionOf(userId: string, actions: Written<Permission>['scope']['actions']) {
  const server = { owner: { kind: 'server' as const }, kind: 'server' as const, id: 'server' };
  return {
    id: 'restricted-person',
    effect: 'prohibit' as const,
    scope: {
      subjects: [personOf(userId)],
      actions,
      resources: [{ kind: 'container' as const, container: server }],
    },
    lifetime: { anchor: server },
  };
}

/** Takes rights from one person in the whole server. */
export function arrangePersonRestriction(
  dataRoot: string,
  administratorId: string,
  userId: string,
  actions: Written<Permission>['scope']['actions']
): Promise<void> {
  return arrangePolicy(dataRoot, administratorId, [restrictionOf(userId, actions)]);
}

/** A rule about the Actions of one Workspace for the calls of one person. */
export interface ActionRule {
  readonly workspaceId: string;
  readonly userId: string;
  readonly right: 'action.discover' | 'action.execute';
  readonly effect: 'prohibit' | 'require_approval';
}

/** Sets the rules about Actions. The administrator writes each of them at `authoredAt`. */
export function arrangeActionRules(
  dataRoot: string,
  administratorId: string,
  rules: readonly ActionRule[],
  authoredAt?: string
): Promise<void> {
  return arrangePolicy(
    dataRoot,
    administratorId,
    rules.map(({ workspaceId, userId, right, effect }, index) => {
      const place = {
        owner: { kind: 'workspace' as const, workspaceId },
        kind: 'workspace' as const,
        id: workspaceId,
      };
      return {
        id: `action-rule-${index}`,
        effect,
        scope: {
          subjects: [personOf(userId)],
          actions: [right],
          resources: [{ kind: 'container' as const, container: place }],
        },
        lifetime: { anchor: place },
      };
    }),
    authoredAt
  );
}

/**
 * Makes one operation in one Workspace wait for the check of a program that this Core does not have. A
 * check that cannot run refuses the operation.
 */
export function arrangeMissingCheck(
  dataRoot: string,
  administratorId: string,
  {
    workspaceId,
    operation,
    right,
    userId = administratorId,
  }: {
    readonly workspaceId: string;
    readonly operation: string;
    readonly right: string;
    /** The person whose work asks for the operation. */
    readonly userId?: string;
  }
): Promise<void> {
  const place = {
    owner: { kind: 'workspace' as const, workspaceId },
    kind: 'workspace' as const,
    id: workspaceId,
  };
  const scope = {
    subjects: [personOf(userId)],
    actions: [right],
    resources: [{ kind: 'container' as const, container: place }],
  };
  return arrangePolicy(dataRoot, administratorId, [
    {
      ...{ id: 'missing-check', kind: 'binding', operation, scope, inputDisclosure: scope },
      ...{ stage: 'decide', mode: 'gate', failure: 'error', order: 0, timeoutMs: 1000 },
      participant: { kind: 'deterministic', id: 'missing', version: `sha256:${'1'.repeat(64)}` },
      circuit: { failures: 2, recoveryAfterMs: 100 },
      lifetime: { anchor: place },
    },
  ]);
}

type Permission = z.infer<typeof PolicyPermissionV1Schema>;
type Binding = z.infer<typeof PolicyBindingV1Schema>;
type Written<T> = Omit<T, 'state' | 'grant' | 'author' | 'authority' | 'authoredAt'>;

/** Records the statements as an administrator's admitted Policy, and returns the Policy document. */
export async function admitPolicy(
  dataRoot: string,
  administratorId: string,
  written: readonly (Omit<Written<Permission>, 'kind'> | Written<Binding>)[],
  authoredAt = '2026-12-22T00:00:00.000Z'
) {
  const person = personOf(administratorId);
  const document = {
    schemaVersion: 1 as const,
    statements: written.map((statement) => ({
      ...('kind' in statement
        ? statement
        : { ...statement, kind: 'permission' as const, grant: { kind: 'ordinary' as const } }),
      state: 'active' as const,
      author: person,
      authority: { kind: 'human' as const, userId: administratorId },
      authoredAt,
    })),
  };
  await publishServerPolicy(dataRoot, administratorId, document);
  return document;
}

/** Publish through the real owner and check the active body before exercising a Policy consumer. */
export async function publishServerPolicy(
  dataRoot: string,
  administratorId: string,
  document: PolicyDocumentV1
): Promise<void> {
  const revisions = createConfigurationRevisionService(
    createConfigurationRevisionRegistry([policyRevisionKind])
  );
  const scope = { kind: 'server' } as const;
  const tokenId = await resolveSessionDeploymentAdminTokenIdOffMain(dataRoot, administratorId);
  if (!tokenId) throw new Error('Policy setup requires a current administrator credential.');
  const head = await revisions.readHead<PolicyDocumentV1>(dataRoot, 'policy', scope, CORE_CALLER);
  const edit = {
    expectedHeadRevisionId: head.headRevisionId,
    proposed: document,
    rationale: 'Arrange the Server Policy for the scenario.',
    proposer: personOf(administratorId),
    serverMode: true,
  };
  const preview = await revisions.preview(dataRoot, 'policy', scope, edit, CORE_CALLER);
  const published = await revisions.publish(
    dataRoot,
    'policy',
    scope,
    {
      ...edit,
      requestId: randomUUID(),
      actor: { kind: 'token', userId: administratorId, tokenId, tokenScope: 'server-admin' },
      reviewContextDigest: preview.reviewContextDigest,
    },
    CORE_CALLER
  );
  const active = await revisions.readHead<PolicyDocumentV1>(dataRoot, 'policy', scope, CORE_CALLER);
  if (
    active.headRevisionId !== published.revisionId ||
    active.revision.contentDigest !== policyDigest(document) ||
    active.revision.document.statements.length !== document.statements.length
  ) {
    throw new Error('Policy setup did not activate the requested statements.');
  }
}

/**
 * Stores statements that an administrator has written, on a stopped Core.
 *
 * A case about the administrator's own steps uses the public operations instead.
 */
export async function arrangePolicy(
  dataRoot: string,
  administratorId: string,
  written: Parameters<typeof admitPolicy>[2],
  authoredAt?: string
): Promise<void> {
  try {
    await admitPolicy(dataRoot, administratorId, written, authoredAt);
  } finally {
    await shutdownCoreStorageClient(dataRoot);
  }
}
