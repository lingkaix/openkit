import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { CoreServices } from '../composition/core-module.js';
import { createGatewayModule, type GatewayModule } from '../composition/gateway.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { openBoundMcpCredentials } from '../runtime/team-tool-credentials.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { shutdownFileWorker } from '../storage/file-worker-client.js';
import { createMcpHttpStub, type McpHttpStub } from '../test-support/mcp-http-stub.js';
import { openRuntimeConfig } from '../test-support/runtime-config.js';
import {
  createLocalWorkspaceFixture,
  type WorkspaceFixture,
} from '../test-support/workspace-fixture.js';
import { createServerMcpVaultOperationImplementations } from './server-mcp-vault-operations.js';
import * as vaultStorage from './vault-storage.js';
import { getGrantedReferenceOffMain, getVaultGrantOffMain } from './vault-storage.js';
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

let fixture: WorkspaceFixture;
let server: McpHttpStub;
let vault: VaultUnlockState;
let gateway: GatewayModule;
let received: string[];
let context: AdmittedOperationContext;
/** Runs a case with the authority that Core reads for the request of an administrator. */
let asAdministrator: (run: () => Promise<void>) => Promise<void>;

beforeEach(async () => {
  fixture = await createLocalWorkspaceFixture();
  const userId = fixture.memberIds[0]!;
  const { dataRoot } = fixture;
  received = [];
  server = await createMcpHttpStub({ onCall: (message) => received.push(message) });
  vault = createVaultUnlockState({ dataRoot });
  await vault.unlock({ masterKey: Buffer.alloc(32, 7) });
  gateway = createGatewayModule({
    dataRoot,
    vault,
    shutdown: new AbortController().signal,
    runtimeConfig: await openRuntimeConfig({ dataRoot, mode: 'local' }),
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
  const { referenceId, currentVersion } = await vaultOps['vault.server-mcp-secret-create'](
    { requestId: randomUUID(), material: 'FAKE-token' },
    context
  );
  const { grantId } = await vaultOps['vault.server-mcp-grant-create'](
    { requestId: randomUUID(), referenceId, destination: new URL(server.url).origin },
    context
  );
  const ask = async (): Promise<unknown> => {
    if (operation === 'secret-rotate')
      return vaultOps['vault.server-mcp-secret-rotate'](
        { requestId, referenceId, expectedVersion: currentVersion, material: 'FAKE-new-token' },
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

async function openGrantCredentials(grantId: string) {
  return openBoundMcpCredentials(fixture.dataRoot, {
    actor: context.actorRef,
    requireCurrent: async (_slot, currentGrantId) => {
      const grant = await getVaultGrantOffMain(
        fixture.dataRoot,
        { ownerScope: 'server' },
        currentGrantId
      );
      const reference =
        grant && (await getGrantedReferenceOffMain(fixture.dataRoot, grant, fixture.memberIds[0]));
      if (!grant || !reference) throw new Error('Server MCP grant is unavailable.');
      return { grant, reference, backend: vault.backend() };
    },
    callId: allocateEntityId('cap'),
    workspaceId: fixture.workspaceId,
    isShared: true,
    agentId: null,
    launchId: null,
    logEvent: 'test.server-mcp',
    refusalCode: 'forbidden',
    refusalStatus: 403,
    refusalMessage: 'MCP credential is unavailable.',
    bindings: [
      {
        slot: 'token',
        vaultGrantId: grantId,
        sink: { kind: 'header', name: 'Authorization' },
        presentation: 'bearer',
      },
    ],
    endpoint: server.url,
    operation: 'mcp.call-tool',
  });
}

async function credentialedServer(grantId: string) {
  const opened = await openGrantCredentials(grantId);
  if (!opened.material) throw new Error('Missing MCP credential.');
  return {
    workspaceId: fixture.workspaceId,
    server: {
      id: 'shared',
      scope: 'server' as const,
      transport: { kind: 'http' as const, endpoint: server.url, headers: {} },
      timeoutMs: 5_000,
      packageRootDigest: 'package',
      catalogDigest: 'catalog',
    },
    credentials: opened.material,
    credentialGrantIds: opened.grantIds,
    credentialVersions: opened.credentialVersions,
    recheckCredentials: opened.recheckCredentials,
    toolName: 'echo',
  };
}

it.each<Change>(['secret-rotate', 'secret-revoke', 'grant-revoke', 'grant-narrow'])(
  '%s: an open session makes no further call when nobody knows whether the change is stored',
  (operation) =>
    asAdministrator(async () => {
      const { grantId, ask, askWithLostAnswer } = await prepareChange(operation);
      const input = await credentialedServer(grantId);
      const call = (message: string, recheckAdmission?: () => Promise<void>) =>
        gateway.workerMcpGateway.callTool({
          ...input,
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

      // A repeat can use the committed version immediately.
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

it('refuses a credentialed MCP send that has no Vault check', () =>
  asAdministrator(async () => {
    const { grantId } = await prepareChange('grant-revoke');
    const input = await credentialedServer(grantId);
    await expect(
      gateway.workerMcpGateway.callTool({
        ...input,
        recheckCredentials: undefined,
        arguments: { message: 'unchecked' },
      })
    ).rejects.toMatchObject({ upstreamEffect: 'not-contacted', credentialsMaterialized: false });
    expect(server.observed).toHaveLength(0);
    expect(received).toEqual([]);
  }));

it('attributes authenticated initialization to the opener alone when both Tool calls are refused', () =>
  asAdministrator(async () => {
    const { grantId } = await prepareChange('grant-revoke');
    const first = await credentialedServer(grantId);
    const waiting = await credentialedServer(grantId);
    const refuseAfterOpening = async () => {
      if (server.observed.some((entry) => entry.endsWith('|POST|initialize'))) {
        throw new Error('Tool admission withdrawn.');
      }
    };
    const calls = [first, waiting].map((input) =>
      gateway.workerMcpGateway.callTool({
        ...input,
        arguments: { message: 'refused' },
        recheckAdmission: refuseAfterOpening,
      })
    );
    const results = await Promise.allSettled(calls);
    expect(
      server.observed.filter(
        (entry) => entry.endsWith('|POST|initialize') && entry.startsWith('Bearer ')
      )
    ).toHaveLength(1);
    expect(results).toMatchObject(
      [true, false].map((credentialsMaterialized) => ({
        status: 'rejected',
        reason: { upstreamEffect: 'not-contacted', credentialsMaterialized },
      }))
    );
    expect(received).toEqual([]);
  }));

it('refuses a cached Tool send and its credentialed DELETE after withdrawal at admission', () =>
  asAdministrator(async () => {
    const { grantId } = await prepareChange('grant-revoke');
    const input = await credentialedServer(grantId);
    await gateway.workerMcpGateway.callTool({
      ...input,
      arguments: { message: 'before-delete' },
    });
    expect(received).toEqual(['before-delete']);
    const beforeClose = server.observed.length;
    await expect(
      gateway.workerMcpGateway.callTool({
        ...input,
        arguments: { message: 'after-withdrawal' },
        recheckAdmission: async () => {
          // Commit the withdrawal after admission, before the cached transport sends.
          const grant = await vaultStorage.revokeVaultGrantOffMain(fixture.dataRoot, {
            grantId,
            actor: context.actorRef,
            owner: { ownerScope: 'server' },
          });
          expect(grant.status).toBe('revoked');
        },
      })
    ).rejects.toMatchObject({
      upstreamEffect: 'not-contacted',
      credentialsMaterialized: false,
      credentialRefused: true,
    });
    await gateway.workerMcpGateway.close();
    expect(received).toEqual(['before-delete']);
    expect(
      server.observed
        .slice(beforeClose)
        .filter((entry) => entry.includes('|DELETE|') && entry.startsWith('Bearer '))
    ).toEqual([]);
  }));
