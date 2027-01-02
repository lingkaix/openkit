import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { listWorkspaceAuditEvents } from '../audit-events.js';
import type { Actor } from '../auth/identity.js';
import {
  insertOpenKitAccessTokenRecordInTx,
  revokeOpenKitAccessTokenRecordInTx,
  setOperationsDelegationInTx,
} from '../auth/identity-tx.js';
import { loadStartupBootAndConfig } from '../config/runtime-config.js';
import type { OperationInvocationContext } from '../operation-contract.js';
import { createOperationEngine } from '../operation-invocation.js';
import { PolicyInterception } from '../policy/interception.js';
import * as executionStorage from '../runtime/execution-turn-storage-ops.js';
import {
  createLocalWorkspaceFixture,
  type WorkspaceFixture,
} from '../test-support/workspace-fixture.js';
import { createVaultOperationImplementations } from '../vault/vault-operation-implementations.js';
import {
  createVaultReferenceOffMain,
  getVaultReferenceOffMain,
  listVaultReferencesOffMain,
} from '../vault/vault-storage.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { controlStoreFor } from './control-store.js';
import type { StorageWriteTx } from './core-write-operation-table.js';
import { shutdownFileWorker } from './file-worker-client.js';
import { coreDbPath, ensureLayout, workspaceGenerationPath } from './fs-layout.js';
import { CORE_CALLER } from './storage-caller.js';

vi.mock('../runtime/execution-turn-storage-ops.js', { spy: true });

/*
 * Who can do the emergency withdrawal of a Workspace secret, decided by the real admission over the real
 * storage. `../contract/two-kinds-of-credential-withdrawal.test.ts` asks a running Core. These cases need
 * a moment that no public operation can hold: the call was admitted, and nothing is stored yet.
 */

const ISSUED = '2026-12-22T00:00:00.000Z';
let fixture: WorkspaceFixture;
let vault: ReturnType<typeof createVaultUnlockState>;
let tokenId: string;
let referenceId: string;

function inIdentityTx(write: (tx: StorageWriteTx) => void): void {
  const db = new Database(coreDbPath(fixture.dataRoot), { fileMustExist: true });
  try {
    db.pragma('busy_timeout = 5000');
    controlStoreFor(db).write(write);
  } finally {
    db.close();
  }
}

beforeEach(async () => {
  fixture = await createLocalWorkspaceFixture();
  const { dataRoot, workspaceId, memberIds } = fixture;
  ensureLayout(dataRoot);
  vault = createVaultUnlockState({ dataRoot });
  await vault.unlock({ masterKey: Buffer.alloc(32, 7) });
  tokenId = allocateEntityId('tok');
  inIdentityTx((tx) => {
    insertOpenKitAccessTokenRecordInTx(tx, {
      tokenId,
      ownerUserId: memberIds[0]!,
      tokenHash: randomBytes(32).toString('hex'),
      scope: 'server-admin',
      workspaceIds: [],
      issuerRef: null,
      issuedAt: ISSUED,
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    expect(
      setOperationsDelegationInTx(tx, { kind: 'session', userId: memberIds[0]! }, tokenId, true)
    ).toBe(true);
  });
  referenceId = allocateEntityId('vault');
  const backend = vault.backend();
  await backend.store(
    { referenceId, material: 'FAKE-value', metadata: { ownerScope: 'workspace', workspaceId } },
    async (_version, sealed) =>
      (
        await createVaultReferenceOffMain(dataRoot, {
          referenceId,
          ownerScope: 'workspace',
          workspaceId,
          actor: { kind: 'user', id: memberIds[0]! },
          displayName: 'Stored token',
          secretKind: 'github-token',
          sealed,
        })
      ).reference
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  await shutdownFileWorker();
  await fixture.close();
});

const administratorToken = (): Actor => ({
  kind: 'token',
  userId: fixture.memberIds[0]!,
  tokenId,
  tokenScope: 'server-admin',
});

function withdraw(entry: OperationInvocationContext) {
  const { dataRoot, workspaceId } = fixture;
  const startup = loadStartupBootAndConfig({ dataRoot, env: { OPENKIT_CORE_MODE: 'local' } });
  const invoke = createOperationEngine(
    createVaultOperationImplementations({
      runtimeConfigManager: startup.runtimeConfig,
      coreDb: { dataRoot },
      dataRoot,
      vaultUnlockState: vault,
      policyInterception: new PolicyInterception(),
      stopWorkersOf: async (ids) => new Map(ids.map((id) => [id, 'proved' as const])),
      closeMcpCredentialGrants: async () => {},
    }),
    {
      dataRoot,
      runtimeConfig: { current: () => ({ openKitConfig: {}, workspaceConfigs: [] }) as never },
      readers: {
        vaultCreator: async (targetWorkspaceId, targetReferenceId) => {
          const item = await getVaultReferenceOffMain(
            dataRoot,
            { ownerScope: 'workspace', workspaceId: targetWorkspaceId },
            targetReferenceId
          );
          return item?.createdBy?.kind === 'user' ? item.createdBy.id : null;
        },
      },
    }
  );
  return invoke('vault.secret-emergency-revoke', { workspaceId, referenceId }, entry);
}

async function secretStatus(): Promise<string | undefined> {
  const { dataRoot, workspaceId } = fixture;
  const references = await listVaultReferencesOffMain(dataRoot, {
    ownerScope: 'workspace',
    workspaceId,
  });
  return references.find((reference) => reference.referenceId === referenceId)?.status;
}

async function withdrawalEvents() {
  const { dataRoot, workspaceId } = fixture;
  return (await listWorkspaceAuditEvents(dataRoot, workspaceId, CORE_CALLER)).filter(
    ({ action }) => action === 'vault.secret-emergency-revoke'
  );
}

const namesTheToken = () => ({
  actor: { kind: 'integration', id: tokenId, responsibleUserId: fixture.memberIds[0] },
  authentication: { credentialKind: 'token', credentialId: tokenId },
});

/** Runs `change` after the withdrawal was admitted and before it stores anything. */
function beforeTheLastStep(change: () => void) {
  const { listOpenExecutionSandboxesOffMain: list } = executionStorage;
  const real = vi.mocked(list).getMockImplementation();
  let ran = 0;
  vi.mocked(list).mockImplementationOnce(async (...args) => {
    ran += 1;
    change();
    return real ? await real(...args) : [];
  });
  return () => ran;
}

// A-VLT-13
it.each([
  { change: 'nothing', mutate: null, code: null },
  {
    change: 'its delegation',
    mutate: (tx: StorageWriteTx, ownerUserId: string, targetTokenId: string) => {
      expect(
        setOperationsDelegationInTx(
          tx,
          { kind: 'session', userId: ownerUserId },
          targetTokenId,
          false
        )
      ).toBe(true);
    },
    code: 'workspace_access_denied',
  },
  {
    change: 'the Token itself',
    mutate: (tx: StorageWriteTx, _ownerUserId: string, targetTokenId: string) => {
      expect(revokeOpenKitAccessTokenRecordInTx(tx, targetTokenId)?.status).toBe('revoked');
    },
    code: expect.stringMatching(/./),
  },
])(
  'withdraws with an administrator Token only while the right stands: $change ended before the last step',
  async ({ mutate, code }) => {
    const ran = beforeTheLastStep(() => {
      if (mutate) inIdentityTx((tx) => mutate(tx, fixture.memberIds[0]!, tokenId));
    });
    const call = withdraw({ kind: 'public', delivery: 'human', actor: administratorToken() });
    if (code === null) await expect(call).resolves.toMatchObject({ status: 'revoked' });
    else await expect(call).rejects.toMatchObject({ code });
    expect(ran()).toBeGreaterThan(0);
    expect(await secretStatus()).toBe(code === null ? 'revoked' : 'active');

    // A refusal of the admission is no attempt that the Audit records as a withdrawal.
    expect(await withdrawalEvents()).toMatchObject(
      code === null ? [{ outcome: 'succeeded', ...namesTheToken() }] : []
    );
  }
);

// A-VLT-13
it('names the administrator Token in the Audit event of a withdrawal that could not be stored', async () => {
  const { dataRoot, workspaceId } = fixture;
  const db = new Database(
    workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1)
  );
  try {
    db.exec(
      "CREATE TRIGGER unwritable BEFORE UPDATE ON vault_references BEGIN SELECT RAISE(ABORT, 'unwritable'); END"
    );
  } finally {
    db.close();
  }
  await expect(
    withdraw({ kind: 'public', delivery: 'human', actor: administratorToken() })
  ).rejects.toThrow();
  expect(await secretStatus()).toBe('active');
  expect(await withdrawalEvents()).toMatchObject([{ outcome: 'failed', ...namesTheToken() }]);
});

// A-VLT-13
it('is refused for a Worker, a coordinator and a model whose person is an administrator', async () => {
  const { workspaceId, memberIds } = fixture;
  const userId = memberIds[0]!;
  const requestId = '00000000-0000-4000-8000-000000000001';
  const lineage = {
    workspaceId,
    threadId: allocateEntityId('th'),
    turnId: allocateEntityId('tu'),
  };
  const entries = {
    worker: {
      kind: 'worker',
      actor: { kind: 'agent', id: 'agent', responsibleUserId: userId },
      lineage,
      requestId,
      bindings: { workspaceId },
    },
    coordinator: {
      kind: 'coordinator',
      actor: administratorToken(),
      ...lineage,
      goalId: '00000000-0000-4000-8000-000000000002',
      requestId,
    },
    model: { kind: 'public', delivery: 'model', actor: administratorToken() },
    'model of a session': { kind: 'public', delivery: 'model', actor: { kind: 'session', userId } },
  };
  for (const [name, entry] of Object.entries(entries))
    await expect(
      withdraw(entry as unknown as OperationInvocationContext),
      name
    ).rejects.toMatchObject({ code: 'workspace_access_denied', status: 403 });
  expect(await secretStatus()).toBe('active');
});
