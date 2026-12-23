import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { allocateEntityId, type PolicyPermissionV1Schema } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import type { z } from 'zod';
import { recordProductPermissionDecision } from '../policy/permission-decisions.js';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';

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

/** Turns one group of entries off for the whole server, as an administrator does. */
export function arrangeSwitchedOff(
  dataRoot: string,
  administratorId: string,
  group: string
): Promise<void> {
  const server = { owner: { kind: 'server' as const }, kind: 'server' as const, id: 'server' };
  return arrangePolicy(dataRoot, administratorId, [
    {
      id: `route-group-switch.${group}`,
      effect: 'prohibit',
      scope: {
        subjects: [personOf(administratorId)],
        actions: ['workspace.configure'],
        resources: [
          {
            kind: 'container',
            container: { owner: server.owner, kind: 'route-group-switch', id: group },
          },
        ],
      },
      lifetime: { anchor: server },
    },
  ]);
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

/** A rule about one right of one person in one Workspace. */
export interface ActionRule {
  readonly workspaceId: string;
  readonly userId: string;
  readonly right: 'action.discover' | 'action.execute' | 'knowledge.read';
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

type Permission = z.infer<typeof PolicyPermissionV1Schema>;

/**
 * Stores permissions that an administrator has written, on a stopped Core.
 *
 * A case about the administrator's own steps uses the public operations instead.
 */
async function arrangePolicy(
  dataRoot: string,
  administratorId: string,
  permissions: readonly Pick<Permission, 'id' | 'effect' | 'scope' | 'lifetime'>[],
  authoredAt = '2026-12-22T00:00:00.000Z'
): Promise<void> {
  const person = personOf(administratorId);
  const document = {
    schemaVersion: 1 as const,
    statements: permissions.map((permission) => ({
      ...permission,
      kind: 'permission' as const,
      state: 'active' as const,
      grant: { kind: 'ordinary' as const },
      author: person,
      authority: { kind: 'human' as const, userId: administratorId },
      authoredAt,
    })),
  };
  const path = join(dataRoot, 'config', 'server.jsonc');
  const config = JSON.parse(await readFile(path, 'utf8'));
  config.policy = { ...config.policy, mediation: document };
  await writeFile(path, JSON.stringify(config));
  const policyRevision = policyDigest(document);
  await recordProductPermissionDecision({
    coreDb: { dataRoot },
    decisionId: allocateEntityId('pd'),
    ownerScope: 'server',
    policyEngineVersion: 'openkit-policy-kernel:v1',
    policySnapshotId: policyRevision,
    subjectSummary: person,
    action: 'workspace.configure',
    resourceSummary: { kind: 'policy-document', policyRevision },
    contextSummary: { operation: 'policy.write' },
    result: 'allow',
    reasonCode: 'policy_write_admitted',
    enforcementPoint: 'administration.configuration.apply',
  } as Parameters<typeof recordProductPermissionDecision>[0]);
  await shutdownCoreStorageClient(dataRoot);
}
