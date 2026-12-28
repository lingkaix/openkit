import { allocateEntityId, type PolicyDocumentV1 } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { afterEach, expect, it } from 'vitest';
import { insertOpenKitAccessTokenRecordInTx } from '../auth/identity-tx.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { PolicyInterception } from '../policy/interception.js';
import {
  ensureInitialPolicyRevisionInTx,
  readActiveCompiledPolicyInTx,
} from '../policy/policy-revision-kind.js';
import { publishServerPolicy, switchOf } from '../test-support/conversation-policy.js';
import { controlStoreFor } from './control-store.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';

const roots: StorageFixture[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await root.close();
});

function installation(groups: readonly string[]) {
  const userId = allocateEntityId('usr');
  const tokenId = allocateEntityId('tok');
  const root = createStorageFixture([userId]);
  roots.push(root);
  const { dataRoot, core, workspace, workspaceId } = root;
  core
    .prepare(
      `INSERT INTO users(id,display_name,email,status,kind,personal_workspace_id) VALUES (?,'Owner','owner@example.test','active','human',?)`
    )
    .run(userId, workspaceId);
  const statements = groups.map((group) => switchOf(userId, group));
  const document: PolicyDocumentV1 = { schemaVersion: 1, statements };
  const store = controlStoreFor(core);
  store.write((tx) => {
    insertOpenKitAccessTokenRecordInTx(tx, {
      tokenId,
      ownerUserId: userId,
      tokenHash: 'a'.repeat(64),
      scope: 'server-admin',
      workspaceIds: [],
      issuerRef: null,
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    ensureInitialPolicyRevisionInTx(
      tx,
      { kind: 'server' },
      {
        origin: 'admitted-import',
        sourceFormat: 'legacy-server-jsonc-v1',
        sourceDigest: policyDigest(document),
        document,
      }
    );
  });
  controlStoreFor(workspace).write((tx) =>
    ensureInitialPolicyRevisionInTx(tx, { kind: 'workspace', workspaceId })
  );
  const head = () =>
    store.read((tx) => readActiveCompiledPolicyInTx(tx, { kind: 'server' }).revision);
  const publish = (next: PolicyDocumentV1['statements']) =>
    publishServerPolicy(dataRoot, userId, { schemaVersion: 1, statements: next });
  const evidence = () => ({
    revision: head().revisionId,
    counts: core
      .prepare(
        `SELECT (SELECT count(*) FROM policy_revisions) AS revisions,(SELECT count(*) FROM permission_decisions) AS decisions,(SELECT count(*) FROM audit_events) AS audits,(SELECT count(*) FROM idempotency_requests) AS receipts`
      )
      .get(),
  });
  const channelOpen = () =>
    withWorkerWorkspaceMembership(
      { dataRoot },
      { mode: 'all', actor: { kind: 'token', userId, tokenId, tokenScope: 'server-admin' } },
      () =>
        PolicyInterception.isExposureAvailable({
          coreDb: { dataRoot },
          policy: head().document,
          exposure: { kind: 'switchable', owner: 'channel', group: 'channel' },
        })
    );
  return { userId, statements, head, publish, evidence, channelOpen };
}

// A-POL-33/34: the ordered publication service must enforce the same switch boundary as editing.
it.each(['discord', 'notification', 'worker-control', 'nanohost'])(
  'refuses a newly published %s switch without recording effects',
  async (group) => {
    const { userId, publish, evidence } = installation([]);
    const before = evidence();
    await expect(
      publish([{ ...switchOf(userId, group), id: 'quiet-hours' }])
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(evidence()).toEqual(before);
  }
);

it('preserves the ordinary self-widening denial for a supported switch', async () => {
  const { statements, publish, evidence } = installation(['thread']);
  const before = evidence();
  await expect(publish([{ ...statements[0]!, state: 'inactive' }])).rejects.toMatchObject({
    code: 'forbidden',
  });
  expect(evidence()).toEqual(before);
});

it.each(['discord', 'notification'])(
  'rejects a re-authored %s switch even when it does not widen access',
  async (group) => {
    const { statements, publish, evidence } = installation([group]);
    const before = evidence();
    await expect(
      publish([{ ...statements[0]!, authoredAt: '2026-12-23T00:00:00.000Z' }])
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(evidence()).toEqual(before);
  }
);

it.each(['discord', 'notification'])(
  'rejects edits of imported %s without blocking unrelated changes and removal',
  async (group) => {
    const other = group === 'discord' ? 'notification' : 'discord';
    const { userId, statements, publish, head, evidence, channelOpen } = installation([
      group,
      other,
    ]);
    expect(head().document.statements).toEqual(statements);
    expect(await channelOpen()).toBe(false);
    const before = evidence();
    await expect(
      publish([{ ...statements[0]!, state: 'inactive' }, statements[1]!])
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(evidence()).toEqual(before);
    const thread = switchOf(userId, 'thread');
    await publish([...statements, thread]);
    expect(head().document.statements).toEqual([...statements, thread]);
    await publish([statements[1]!, thread]);
    expect(await channelOpen()).toBe(false);
    await publish([thread]);
    expect(await channelOpen()).toBe(true);
  }
);
