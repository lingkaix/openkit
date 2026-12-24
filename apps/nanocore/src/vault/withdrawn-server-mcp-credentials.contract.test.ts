import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { CoreServices } from '../composition/core-module.js';
import { createGatewayModule, type GatewayModule } from '../composition/gateway.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import type { CoreDb } from '../storage/db.js';
import { shutdownFileWorker } from '../storage/file-worker-client.js';
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID } from '../storage/test-support/local-user.js';
import {
  createStorageFixture,
  type StorageFixture,
} from '../storage/test-support/storage-fixture.js';
import { createMcpHttpStub, type McpHttpStub } from '../test-support/mcp-http-stub.js';
import { createServerMcpVaultOperationImplementations } from './server-mcp-vault-operations.js';
import * as vaultStorage from './vault-storage.js';
import { createVaultUnlockState, type VaultUnlockState } from './vault-unlock-state.js';

vi.mock('./vault-storage.js', { spy: true });

/*
 * A session with a withdrawn credential of a Server MCP, or with its material from before a rotation,
 * makes no further call, also when Core lost the answer of its storage and does not know whether the
 * change is stored. The anchor is A-VLT-13 in docs/core/vault.md, and for the rotation
 * legacy:docs/specs/20260704-worker_mcp_tool_supply.md. The storage, the Gateway and the MCP server are real.
 */

const writes = {
  'secret-rotate': 'advanceVaultReferenceOffMain',
  'secret-revoke': 'revokeVaultReferenceOffMain',
  'grant-revoke': 'revokeVaultGrantOffMain',
  'grant-narrow': 'narrowVaultGrantCommandOffMain',
} as const;
type Change = keyof typeof writes;

let fixture: StorageFixture;
let server: McpHttpStub;
let vault: VaultUnlockState;
let gateway: GatewayModule;
let received: string[];
let context: AdmittedOperationContext;
/** Runs a case with the authority that Core reads for the request of an administrator. */
let asAdministrator: (run: () => Promise<void>) => Promise<void>;

beforeEach(async () => {
  const userId = FIXTURE_LOCAL_USER_ID;
  fixture = createStorageFixture([userId]);
  const { dataRoot } = fixture;
  ensureLocalUser({ dataRoot, sqlite: fixture.core } as CoreDb);
  received = [];
  server = await createMcpHttpStub({ onCall: (message) => received.push(message) });
  vault = createVaultUnlockState({ backendKind: 'encrypted-file', dataRoot });
  await vault.unlock({ masterKey: Buffer.alloc(32, 7) });
  gateway = createGatewayModule({
    dataRoot,
    vault,
    shutdown: new AbortController().signal,
    runtimeConfig: createRuntimeConfigManager({ dataRoot }),
  } as unknown as CoreServices);
  const actor = { kind: 'local', userId } as const;
  asAdministrator = (run) =>
    withWorkerWorkspaceMembership({ dataRoot }, { mode: 'all', actor }, run);
  context = {
    kind: 'public',
    modelRole: null,
    actor,
    actorRef: { kind: 'user', id: userId },
    caller: { kind: 'user', userId, isDeploymentAdministrator: true },
    scope: { kind: 'server' },
  };
});

afterEach(async () => {
  vi.restoreAllMocks();
  await gateway.workerMcpGateway.close();
  await server.close();
  await shutdownFileWorker();
  await fixture.close();
});

/** Stores a credential with a grant. The withdrawal that it gives back loses the answer of its storage. */
async function prepareChange(
  operation: Change,
  closeServerMcpSessions = gateway.closeServerMcpSessions
) {
  const vaultOps = createServerMcpVaultOperationImplementations({
    dataRoot: fixture.dataRoot,
    vaultUnlockState: vault,
    closeMcpCredentialGrants: gateway.closeMcpCredentialGrants,
    closeServerMcpSessions,
  });
  const requestId = randomUUID();
  const { referenceId } = await vaultOps['vault.server-mcp-secret-create'](
    { requestId: randomUUID(), material: 'FAKE-token' },
    context
  );
  const { grantId } = await vaultOps['vault.server-mcp-grant-create'](
    { requestId: randomUUID(), referenceId },
    context
  );
  const ask = async (): Promise<unknown> => {
    if (operation === 'secret-rotate')
      return vaultOps['vault.server-mcp-secret-rotate'](
        { requestId, referenceId, material: 'FAKE-new-token' },
        context
      );
    if (operation === 'secret-revoke')
      return vaultOps['vault.server-mcp-secret-revoke']({ requestId, referenceId }, context);
    if (operation === 'grant-revoke')
      return vaultOps['vault.server-mcp-grant-revoke']({ requestId, grantId }, context);
    const constraints = { targetCapabilityId: 'mcp.list-tools' } as const;
    return vaultOps['vault.server-mcp-grant-narrow']({ requestId, grantId, constraints }, context);
  };
  const lost = new ControlStoreWorkerError('commit-unknown', 'unknown');
  const askWithLostAnswer = async (): Promise<unknown> => {
    type Write = (...input: never[]) => Promise<unknown>;
    const write = writes[operation];
    const real = await vi.importActual<Record<typeof write, Write>>('./vault-storage.js');
    const spies: Record<typeof write, unknown> = vaultStorage;
    vi.mocked(spies[write] as Write).mockImplementationOnce(async (...input) => {
      await real[write](...input);
      throw lost;
    });
    return ask();
  };
  return { grantId, ask, askWithLostAnswer, lost };
}

it.each<Change>(['secret-rotate', 'secret-revoke', 'grant-revoke', 'grant-narrow'])(
  '%s: an open session makes no further call when nobody knows whether the change is stored',
  (operation) =>
    asAdministrator(async () => {
      const { grantId, ask, askWithLostAnswer } = await prepareChange(operation);
      const call = (message: string, recheckAdmission?: () => Promise<void>) =>
        gateway.workerMcpGateway.callTool({
          workspaceId: fixture.workspaceId,
          server: {
            id: 'shared',
            scope: 'server',
            transport: { kind: 'http', endpoint: server.url, headers: {} },
            timeoutMs: 5_000,
            packageRootDigest: 'package',
            catalogDigest: 'catalog',
          },
          credentials: { bearer: 'FAKE-token' },
          credentialGrantIds: [grantId],
          toolName: 'echo',
          arguments: { message },
          ...(recheckAdmission ? { recheckAdmission } : {}),
        });
      await call('before');

      // The next call holds the same session when the withdrawal comes.
      let enter = () => {};
      let goOn = () => {};
      const isInSession = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const isWithdrawn = new Promise<void>((resolve) => {
        goOn = resolve;
      });
      const next = call('after', () => {
        enter();
        return isWithdrawn;
      }).then(
        () => 'done',
        () => 'refused'
      );
      await isInSession;
      await expect(askWithLostAnswer()).rejects.toMatchObject({
        code: 'recovery_required',
        status: 409,
        message: expect.stringContaining(
          operation === 'secret-rotate' ? 'Inspect the inventory' : 'Send the same request again'
        ),
      });
      goOn();
      expect(await next).toBe('refused');
      expect(received).toEqual(['before']);

      // The advice holds: the same request makes sure of the change. A replaced secret needs an unlock first.
      if (operation === 'secret-rotate') {
        await expect(ask()).rejects.toMatchObject({ code: 'vault_unlock_required' });
        await vault.unlock({ masterKey: Buffer.alloc(32, 7) });
      }
      await expect(ask()).resolves.toBeDefined();
    })
);

it('keeps both causes for the operator when the sessions cannot be closed either', () =>
  asAdministrator(async () => {
    const unclosed = new Error('The session cannot be closed.');
    const { askWithLostAnswer, lost } = await prepareChange('secret-revoke', () =>
      Promise.reject(unclosed)
    );
    const failure = await askWithLostAnswer().then(
      () => null,
      (error: unknown) => error
    );
    expect(failure).toMatchObject({ code: 'recovery_required', status: 409 });
    expect(((failure as Error).cause as AggregateError).errors).toEqual([lost, unclosed]);
  }));
