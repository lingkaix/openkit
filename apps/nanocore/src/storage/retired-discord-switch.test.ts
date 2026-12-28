import { allocateEntityId, type PolicyDocumentV1 } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { afterEach, describe, expect, it } from 'vitest';
import { recordServerAuditEvent } from '../audit-events.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { preparePolicyConfiguration } from '../policy/configuration.js';
import { PolicyInterception } from '../policy/interception.js';
import { recordProductPermissionDecision } from '../policy/permission-decisions.js';
import {
  groupWithoutSwitch,
  retiredSwitchGroup,
  validatePolicyDocument,
} from '../policy/statements.js';
import { switchOf } from '../test-support/conversation-policy.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';

const ADMIN_ID = 'usr_00000000-0000-7000-8000-000000000001';
const CHANNEL_EXPOSURE = { kind: 'switchable' as const, owner: 'channel', group: 'channel' };
const MCP_EXPOSURE = { kind: 'switchable' as const, owner: 'mcp', group: 'mcp' };
const RETIRED_CHANNEL_ALIASES = ['discord', 'notification'] as const;

/**
 * Every switchable route group offered by v0.2.0-rc.7 (`packages/protocol/src/operations.ts`).
 * A stored Policy naming any of these must remain readable and editable elsewhere after upgrade.
 */
const V0_2_0_RC7_ROUTE_SWITCH_GROUPS = [
  'action',
  'administration',
  'agent',
  'app',
  'artifact',
  'attention',
  'audit',
  'automation',
  'catalog',
  'channel',
  'composer',
  'conversation',
  'discord',
  'environment',
  'evaluation',
  'evidence',
  'generative-ui',
  'goal',
  'kernel',
  'knowledge',
  'llm-gateway',
  'local-ai',
  'material',
  'mcp',
  'memory',
  'nanohost',
  'notification',
  'permission',
  'provider-subscription',
  'scheduler',
  'sync',
  'task',
  'thread',
  'turn',
  'usage',
  'user',
  'vault',
  'worker',
  'worker-control',
  'worker-mcp',
  'workspace',
] as const;

let fixture: StorageFixture | undefined;

afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

function policyWith(...groups: readonly string[]): PolicyDocumentV1 {
  return {
    schemaVersion: 1,
    statements: groups.map((group) => switchOf(ADMIN_ID, group)),
  };
}

async function admitPolicy(target: StorageFixture, document: PolicyDocumentV1): Promise<void> {
  const admittedRevision = policyDigest(document);
  const decisionId = allocateEntityId('pd');
  await recordProductPermissionDecision({
    coreDb: { dataRoot: target.dataRoot },
    decisionId,
    ownerScope: 'server',
    policyEngineVersion: 'openkit-policy-kernel:v1',
    policySnapshotId: admittedRevision,
    subjectSummary: { kind: 'human', id: ADMIN_ID },
    action: 'workspace.configure',
    resourceSummary: { kind: 'policy-document', policyRevision: admittedRevision },
    contextSummary: { operation: 'policy.write' },
    result: 'allow',
    reasonCode: 'policy_write_admitted',
    enforcementPoint: 'administration.configuration.apply',
  });
  await recordServerAuditEvent(target.dataRoot, {
    action: 'policy.write',
    actor: { kind: 'user', id: ADMIN_ID },
    outcome: 'succeeded',
    permissionDecisionId: decisionId,
    resource: 'policy:server',
    summary: 'The write took effect.',
  });
}

describe('stored retired discord and notification route-group switches', () => {
  it('stay readable, are not in GROUPS_WITHOUT_SWITCH, and keep channel closed until all retired switches are removed', async () => {
    for (const group of RETIRED_CHANNEL_ALIASES) {
      const statement = switchOf(ADMIN_ID, group);
      expect(groupWithoutSwitch(statement)).toBeNull();
      expect(retiredSwitchGroup(statement)).toEqual({ group, closes: 'channel' });
    }

    const onlyDiscord = policyWith('discord');
    const onlyNotification = policyWith('notification');
    const bothRetired = policyWith('discord', 'notification');
    const none: PolicyDocumentV1 = { schemaVersion: 1, statements: [] };

    for (const document of [onlyDiscord, onlyNotification, bothRetired])
      expect(validatePolicyDocument(document)).toEqual(document);

    fixture = createStorageFixture([ADMIN_ID]);
    for (const document of [onlyDiscord, onlyNotification, bothRetired, none])
      await admitPolicy(fixture, document);

    const localActor = { kind: 'local' as const, userId: ADMIN_ID };
    const coreOwner = { dataRoot: fixture.dataRoot };
    await withWorkerWorkspaceMembership(coreOwner, { mode: 'all', actor: localActor }, () => {
      for (const closed of [onlyDiscord, onlyNotification, bothRetired]) {
        expect(
          PolicyInterception.isExposureAvailable({
            coreDb: coreOwner,
            policy: closed,
            exposure: CHANNEL_EXPOSURE,
          })
        ).toBe(false);
        expect(
          PolicyInterception.isExposureAvailable({
            coreDb: coreOwner,
            policy: closed,
            exposure: MCP_EXPOSURE,
          })
        ).toBe(true);
      }
      expect(
        PolicyInterception.isExposureAvailable({
          coreDb: coreOwner,
          policy: none,
          exposure: CHANNEL_EXPOSURE,
        })
      ).toBe(true);
    });
  });

  // Needs a switchable `channel` operation or route from CONNECT-CHANNELS before `channel` is
  // admitted by serverControl without an empty-group special case.
  it('keeps channel closed while any combination of discord, notification, and channel switches is stored until all are removed', async () => {
    const combinations = [
      policyWith('discord', 'notification', 'channel'),
      policyWith('discord', 'channel'),
      policyWith('notification', 'channel'),
      policyWith('discord', 'notification'),
      policyWith('channel'),
      policyWith('discord'),
      policyWith('notification'),
    ];
    const none: PolicyDocumentV1 = { schemaVersion: 1, statements: [] };

    for (const document of combinations) expect(validatePolicyDocument(document)).toEqual(document);
    fixture = createStorageFixture([ADMIN_ID]);
    for (const document of [...combinations, none]) await admitPolicy(fixture, document);

    const localActor = { kind: 'local' as const, userId: ADMIN_ID };
    const coreOwner = { dataRoot: fixture.dataRoot };
    await withWorkerWorkspaceMembership(coreOwner, { mode: 'all', actor: localActor }, () => {
      for (const closed of combinations)
        expect(
          PolicyInterception.isExposureAvailable({
            coreDb: coreOwner,
            policy: closed,
            exposure: CHANNEL_EXPOSURE,
          })
        ).toBe(false);
      expect(
        PolicyInterception.isExposureAvailable({
          coreDb: coreOwner,
          policy: none,
          exposure: CHANNEL_EXPOSURE,
        })
      ).toBe(true);
    });
  });

  // Evaluates every literal v0.2.0-rc.7 route-group switch without short-circuiting so any
  // forgotten retired switch is reported immediately. Only `channel` fails before CONNECT-CHANNELS
  // joins `channel.*`.
  it('accepts every v0.2.0-rc.7 switch group when reading a stored Policy and allows editing elsewhere', async () => {
    fixture = createStorageFixture([ADMIN_ID]);
    const nowMs = Date.now();
    fixture.core
      .prepare(
        `INSERT INTO users (
           id, display_name, email, email_verified, image, created_at, updated_at,
           kind, status, personal_workspace_id
         ) VALUES (?, 'Local Admin', 'local@example.test', 1, NULL, ?, ?, 'local', 'active', ?)`
      )
      .run(ADMIN_ID, nowMs, nowMs, fixture.workspaceId);
    const localActor = { kind: 'local' as const, userId: ADMIN_ID };
    const coreOwner = { dataRoot: fixture.dataRoot };
    const failures: { readonly group: string; readonly error: string }[] = [];

    await withWorkerWorkspaceMembership(coreOwner, { mode: 'all', actor: localActor }, async () => {
      for (const group of V0_2_0_RC7_ROUTE_SWITCH_GROUPS) {
        const stored = policyWith(group);
        const unrelatedGroup = group === 'thread' ? 'usage' : 'thread';
        const proposed: PolicyDocumentV1 = {
          schemaVersion: 1,
          statements: [...stored.statements, switchOf(ADMIN_ID, unrelatedGroup)],
        };
        const serverConfigJson = JSON.stringify({
          schemaVersion: 1,
          policy: { mediation: stored },
        });
        const fakeFiles = {
          readFile: () => ({
            file: {
              id: 'server.jsonc',
              kind: 'server' as const,
              path: 'server.jsonc',
              revision: 'rev-1',
            },
            content: serverConfigJson,
          }),
          validate: () => ({
            valid: true,
            plan: {
              warnings: [],
              requiresRestart: [],
              restartRequired: false,
              changes: [],
              effectiveConfig: {},
            },
          }),
        };

        try {
          expect(validatePolicyDocument(stored)).toEqual(stored);
          const prepared = await preparePolicyConfiguration({
            request: {
              targetFamily: 'policy',
              targetId: 'server',
              expectedRevision: 'rev-1',
              changes: { proposed, rationale: `Edit unrelated switch alongside ${group}` },
            },
            actor: localActor,
            mode: 'local',
            coreDb: coreOwner,
            files: fakeFiles as never,
            loadedPolicy: stored,
          });
          expect(prepared.policyProposal.validation).toBe('valid');
        } catch (error) {
          failures.push({
            group,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    });

    expect(failures).toEqual([]);
  });
});
