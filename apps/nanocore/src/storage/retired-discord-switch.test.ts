import { allocateEntityId, type PolicyDocumentV1 } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { afterEach, describe, expect, it } from 'vitest';
import { recordServerAuditEvent } from '../audit-events.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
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

describe('a stored retired discord route-group switch', () => {
  it('stays readable, is not in GROUPS_WITHOUT_SWITCH, and closes the whole channel group', async () => {
    const discordSwitch = switchOf(ADMIN_ID, 'discord');
    expect(groupWithoutSwitch(discordSwitch)).toBeNull();
    expect(retiredSwitchGroup(discordSwitch)).toEqual({ group: 'discord', closes: 'channel' });

    const document = policyWith('discord');
    expect(validatePolicyDocument(document)).toEqual(document);

    fixture = createStorageFixture([ADMIN_ID]);
    await admitPolicy(fixture, document);
    const localActor = { kind: 'local' as const, userId: ADMIN_ID };
    const coreOwner = { dataRoot: fixture.dataRoot };
    await withWorkerWorkspaceMembership(coreOwner, { mode: 'all', actor: localActor }, () => {
      expect(
        PolicyInterception.isExposureAvailable({
          coreDb: coreOwner,
          policy: document,
          exposure: CHANNEL_EXPOSURE,
        })
      ).toBe(false);
      expect(
        PolicyInterception.isExposureAvailable({
          coreDb: coreOwner,
          policy: document,
          exposure: MCP_EXPOSURE,
        })
      ).toBe(true);
    });
  });

  // Needs a switchable `channel` operation or route from CONNECT-CHANNELS before `channel` is
  // admitted by serverControl without an empty-group special case.
  it('keeps channel closed while both discord and channel switches are stored until both are removed', async () => {
    const both = policyWith('discord', 'channel');
    const onlyChannel = policyWith('channel');
    const onlyDiscord = policyWith('discord');
    const none: PolicyDocumentV1 = { schemaVersion: 1, statements: [] };

    expect(validatePolicyDocument(both)).toEqual(both);
    fixture = createStorageFixture([ADMIN_ID]);
    for (const document of [both, onlyChannel, onlyDiscord, none])
      await admitPolicy(fixture, document);

    const localActor = { kind: 'local' as const, userId: ADMIN_ID };
    const coreOwner = { dataRoot: fixture.dataRoot };
    await withWorkerWorkspaceMembership(coreOwner, { mode: 'all', actor: localActor }, () => {
      for (const closed of [both, onlyChannel, onlyDiscord])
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
});
