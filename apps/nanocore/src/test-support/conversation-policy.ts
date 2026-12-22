import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { recordProductPermissionDecision } from '../policy/permission-decisions.js';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';

/**
 * Lets the Assistant answer in conversations, as an administrator does with the shipped defaults.
 *
 * It arranges the stored result on a stopped Core. A case about the administrator's own steps uses
 * the public operations instead.
 */
export async function arrangeConversationPolicy(
  dataRoot: string,
  administratorId: string
): Promise<void> {
  const person = { kind: 'human' as const, id: administratorId };
  const server = { owner: { kind: 'server' as const }, kind: 'server' as const, id: 'server' };
  const document = {
    schemaVersion: 1 as const,
    statements: ['owner-direct', 'workspace-members'].map((id) => ({
      id: `context-preset.${id}`,
      kind: 'permission' as const,
      state: 'active' as const,
      effect: 'allow' as const,
      grant: { kind: 'ordinary' as const },
      author: person,
      authority: { kind: 'human' as const, userId: administratorId },
      authoredAt: '2026-12-22T00:00:00.000Z',
      scope: {
        subjects: [person],
        actions: ['workspace.configure' as const],
        resources: [
          {
            kind: 'container' as const,
            container: { owner: server.owner, kind: 'context-preset' as const, id },
          },
        ],
      },
      lifetime: { anchor: server },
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
