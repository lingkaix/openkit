// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { policyDigest } from '@openkit/protocol/digest';
import { afterEach, describe, expect, it } from 'vitest';
import { EMPTY_POLICY_DOCUMENT } from '../policy/statements.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { createTestCoreDb, createTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { closeWorkspaceProductReadHandles } from './control-store-product-records.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import type { CoreDb } from './db.js';
import { coreDbPath } from './fs-layout.js';

const resources: Array<{ root: string; core: CoreDb }> = [];

async function publish(
  client: ReturnType<typeof getControlStoreWorkerClient>,
  core: CoreDb,
  workspaceId: string
) {
  const initial = await client.runtimePolicyPublication(core, { kind: 'inspect' });
  const target = {
    openingId: initial.openingId,
    publisherId: initial.publisherId ?? randomUUID(),
    transitionId: randomUUID(),
  };
  await client.runtimePolicyPublication(core, {
    kind: 'close',
    ...target,
    expectedTransitionId: initial.transitionId,
  });
  return client.runtimePolicyPublication(core, {
    kind: 'activate',
    ...target,
    identity: {
      serverRevision: policyDigest(EMPTY_POLICY_DOCUMENT),
      workspaceRevisions: [{ workspaceId, revision: policyDigest(EMPTY_POLICY_DOCUMENT) }],
    },
  });
}

afterEach(async () => {
  await shutdownControlStoreWorkerClient();
  for (const { root, core } of resources.splice(0)) {
    if (core.sqlite.open) core.sqlite.close();
    closeWorkspaceProductReadHandles(root);
    rmSync(root, { recursive: true, force: true });
  }
});

describe('Policy reservation identities through captured original private frames', () => {
  it('keeps the same Policy identity across a same-inode reopen (B-5)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'policy-bridge-identity-p5-'));
    const core = createTestCoreDb(root);
    resources.push({ root, core });
    const client = getControlStoreWorkerClient();
    const userId = ensureLocalUser(core);
    const store = createTestStore({ dataRoot: root });
    const workspaceId = (await store.createWorkspace('Policy opening identity')).id;
    recordWorkspaceOwnerMembership({ coreDb: core, workspaceId, ownerUserId: userId });
    const first = await publish(client, core, workspaceId);
    const inode = statSync(coreDbPath(root)).ino;
    await client.close(`core:${coreDbPath(root)}`);
    const current = await publish(client, core, workspaceId);
    expect(statSync(coreDbPath(root)).ino).toBe(inode);
    expect(current.identity).toEqual(first.identity);
    expect(current.openingId).not.toBe(first.openingId);
  });
});
