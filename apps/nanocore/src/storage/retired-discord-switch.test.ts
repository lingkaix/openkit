import type { PolicyDocumentV1 } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { describe, expect, it } from 'vitest';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { preparePolicyConfiguration } from '../policy/configuration.js';
import { PolicyInterception } from '../policy/interception.js';
import { ensureInitialPolicyRevisionInTx } from '../policy/policy-revision-kind.js';
import {
  groupWithoutSwitch,
  retiredSwitchGroup,
  validatePolicyDocument,
} from '../policy/statements.js';
import { switchOf } from '../test-support/conversation-policy.js';
import { controlStoreFor } from './control-store.js';
import { createStorageFixture } from './test-support/storage-fixture.js';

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

const localActor = { kind: 'local' as const, userId: ADMIN_ID };

function policyWith(...groups: readonly string[]): PolicyDocumentV1 {
  return {
    schemaVersion: 1,
    statements: groups.map((group) => switchOf(ADMIN_ID, group)),
  };
}

/** Each installation has exactly one imported rc.7 document, including explicit empty. */
async function withStoredPolicy(
  document: PolicyDocumentV1,
  check: (owner: { dataRoot: string }, revision: string) => void | Promise<void>
) {
  const fixture = createStorageFixture([ADMIN_ID]);
  try {
    const nowMs = Date.now();
    fixture.core
      .prepare(`INSERT INTO users (id, display_name, email, email_verified, image, created_at, updated_at, kind, status, personal_workspace_id)
      VALUES (?, 'Local Admin', 'local@example.test', 1, NULL, ?, ?, 'local', 'active', ?)`)
      .run(ADMIN_ID, nowMs, nowMs, fixture.workspaceId);
    const head = controlStoreFor(fixture.core).write((tx) =>
      ensureInitialPolicyRevisionInTx(
        tx,
        { kind: 'server' },
        {
          origin: 'admitted-import',
          sourceFormat: 'legacy-server-jsonc-v1',
          sourceDigest: policyDigest(document),
          document,
        }
      )
    );
    controlStoreFor(fixture.workspace).write((tx) =>
      ensureInitialPolicyRevisionInTx(tx, { kind: 'workspace', workspaceId: fixture.workspaceId })
    );
    const owner = { dataRoot: fixture.dataRoot };
    await withWorkerWorkspaceMembership(owner, { mode: 'all', actor: localActor }, () =>
      check(owner, head.revisionId)
    );
  } finally {
    await fixture.close();
  }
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

    for (const closed of [onlyDiscord, onlyNotification, bothRetired]) {
      await withStoredPolicy(closed, (coreOwner) => {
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
      });
    }
    await withStoredPolicy(none, (coreOwner) => {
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
    for (const closed of combinations) {
      await withStoredPolicy(closed, (coreOwner) => {
        expect(
          PolicyInterception.isExposureAvailable({
            coreDb: coreOwner,
            policy: closed,
            exposure: CHANNEL_EXPOSURE,
          })
        ).toBe(false);
      });
    }
    await withStoredPolicy(none, (coreOwner) => {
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
    const failures: { readonly group: string; readonly error: string }[] = [];
    const check = async (group: (typeof V0_2_0_RC7_ROUTE_SWITCH_GROUPS)[number]) => {
      const stored = policyWith(group);
      const unrelatedGroup = group === 'thread' ? 'usage' : 'thread';
      const proposed: PolicyDocumentV1 = {
        schemaVersion: 1,
        statements: [...stored.statements, switchOf(ADMIN_ID, unrelatedGroup)],
      };
      try {
        await withStoredPolicy(stored, async (coreOwner, expectedRevision) => {
          expect(validatePolicyDocument(stored)).toEqual(stored);
          const prepared = await preparePolicyConfiguration({
            request: {
              targetFamily: 'policy',
              targetId: 'server',
              expectedRevision,
              changes: { proposed, rationale: `Edit unrelated switch alongside ${group}` },
            },
            actor: localActor,
            mode: 'local',
            coreDb: coreOwner,
          });
          expect(prepared.policyProposal.validation).toBe('valid');
        });
      } catch (error) {
        failures.push({
          group,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };
    // Each imported document owns a fresh installation and closes its own Storage Worker.
    for (let start = 0; start < V0_2_0_RC7_ROUTE_SWITCH_GROUPS.length; start += 3) {
      await Promise.all(V0_2_0_RC7_ROUTE_SWITCH_GROUPS.slice(start, start + 3).map(check));
    }

    expect(failures).toEqual([]);
  });
});
