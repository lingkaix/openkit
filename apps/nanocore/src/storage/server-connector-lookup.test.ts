import { randomBytes, randomUUID } from 'node:crypto';
import { SERVER_MCP_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import type { ConnectorDeclaration } from '@openkit/config-schema/action-declaration';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  authorityActorFromActor,
  withWorkerWorkspaceMembership,
} from '../auth/workspace-membership-worker-read.js';
import { createServerMcpOperationImplementations } from '../capability/server-mcp-operations.js';
import {
  compileConnectorDeclaration,
  computeConnectorProposalDigest,
} from '../catalog/connector-compiler.js';
import * as reviews from '../catalog/connector-review.js';
import { reviewConnectorProposal } from '../catalog/connector-review.js';
import type { CoreServices } from '../composition/core-module.js';
import { createGatewayModule } from '../composition/gateway.js';
import { createVaultModule } from '../composition/vault.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { openRuntimeConfig } from '../test-support/runtime-config.js';
import { connectorCapability } from '../vault/server-mcp-authority.js';
import { claimVaultValue } from '../vault/vault-claim.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import { coreDbPath } from './fs-layout.js';
import { expectZeroMainSqlitePrepares } from './test-support/main-sqlite-prepare-guard.js';
import {
  createStorageFixture,
  initializeFixturePolicy,
  readFixtureSupplySet,
  type StorageFixture,
  seedFixtureSession,
  seedFixtureUsers,
} from './test-support/storage-fixture.js';

const PLACEMENT_ENDPOINT = 'https://records.example.invalid/api';
const PLACEMENT_AUTH = {
  kind: 'header' as const,
  headerName: 'Authorization',
  scheme: 'bearer' as const,
};

function connectorDeclaration(summary: string): ConnectorDeclaration {
  return {
    kind: 'http-openapi',
    authentication: PLACEMENT_AUTH,
    connectionFields: [{ name: 'orgSlug', required: true, maxLength: 64 }],
    actions: [
      {
        id: 'records',
        purpose: summary,
        effect: 'read',
        objectType: 'Record',
        targets: ['orgSlug'],
        dataClass: 'workspace',
        openapi: {
          method: 'GET',
          path: '/orgs/{org}/records',
          parameters: [
            { name: 'org', in: 'path', required: true, schema: { connectionField: 'orgSlug' } },
          ],
          response: {
            successStatus: [200],
            schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
              },
              required: ['ok'],
            },
          },
        },
      },
    ],
  };
}

describe('Server connector version lookup off-Main placement (internal)', () => {
  const fixtures: StorageFixture[] = [];

  afterEach(async () => {
    while (fixtures.length > 0) {
      await fixtures.pop()?.close();
    }
  });

  async function setup(fixture: StorageFixture, adminA: string) {
    seedFixtureUsers(fixture, [adminA]);
    initializeFixturePolicy(fixture);
    const adminContext = seedFixtureSession(fixture.dataRoot, adminA, 'administrator');

    const serverOps = createServerMcpOperationImplementations({
      dataRoot: fixture.dataRoot,
      vaultUnlockState: { backend: () => null } as never,
      authorizeConnectorSelection: () => true,
      closeServerMcpSessions: async () => {},
    });

    const unlockState = createVaultUnlockState({
      dataRoot: fixture.dataRoot,
    });
    await unlockState.unlock({ masterKey: randomBytes(32) });

    const services = {
      dataRoot: fixture.dataRoot,
      vault: unlockState,
      runtimeConfig: {
        current: () => ({ version: 1, openKitConfig: {} }),
        reload: async () => ({ status: 'applied' as const }),
        matchesWorkspaceMcpEntry: () => true,
      },
    } as unknown as CoreServices;
    const gateway = createGatewayModule(services);
    const vaultModule = createVaultModule(services, gateway);
    const vaultOps = vaultModule.operations;
    if (!vaultOps) throw new Error('Vault module did not supply operations.');
    const secretCreate = vaultOps['vault.server-mcp-secret-create'];
    const grantCreate = vaultOps['vault.server-mcp-grant-create'];
    if (!secretCreate || !grantCreate) {
      throw new Error('Vault module did not supply Server MCP operations.');
    }

    const runVaultServer = <T>(fn: (ctx: AdmittedOperationContext) => T | Promise<T>) => {
      return withWorkerWorkspaceMembership(
        { dataRoot: fixture.dataRoot },
        { mode: 'all', actor: authorityActorFromActor(adminContext.actor) },
        async () => await fn(adminContext)
      );
    };

    return {
      adminContext,
      serverOps,
      vaultOps,
      gateway,
      secretCreate,
      grantCreate,
      runVaultServer,
      unlockState,
    };
  }

  async function stageAudienceGrant(
    fixture: StorageFixture,
    {
      adminContext,
      serverOps,
      secretCreate,
      runVaultServer,
      unlockState,
    }: Pick<
      Awaited<ReturnType<typeof setup>>,
      'adminContext' | 'serverOps' | 'secretCreate' | 'runVaultServer' | 'unlockState'
    >
  ) {
    const scope = { kind: 'server' } as const;
    const entryId = 'issues';
    const authentication = {
      kind: 'header',
      headerName: 'Authorization',
      scheme: 'bearer',
    } as const;
    const destination = 'https://issues.example.org';
    const endpoint = `${destination}/api`;
    const declaration: ConnectorDeclaration = {
      kind: 'http-openapi',
      authentication,
      connectionFields: [{ name: 'org', required: true, maxLength: 64 }],
      actions: [
        {
          id: 'list_issues',
          purpose: 'List issues',
          effect: 'read',
          objectType: 'Issue',
          targets: ['org'],
          dataClass: 'workspace',
          openapi: {
            method: 'GET',
            path: '/orgs/{org}/issues',
            parameters: [
              { name: 'org', in: 'path', required: true, schema: { connectionField: 'org' } },
            ],
            response: {
              successStatus: [200],
              schema: {
                type: 'object',
                properties: { ok: { type: 'boolean' } },
                required: ['ok'],
              },
            },
          },
        },
      ],
    };
    await openRuntimeConfig({ dataRoot: fixture.dataRoot, mode: 'local', hydrate: false });
    const review = await runVaultServer((ctx) =>
      reviewConnectorProposal(
        fixture.dataRoot,
        ctx,
        { entryId, endpoint, workspaceId: fixture.workspaceId, declaration },
        unlockState
      )
    );
    if (review.catalogRevision === null || review.policyWrites === null)
      throw new Error('Server review unavailable.');
    const { versionDigest } = await serverOps['administration.connector-stage'](
      {
        catalogScope: scope,
        entryId,
        declaration,
        requestId: randomUUID(),
        expectedReadSet: review.readSet!,
        expectedProposalDigest: review.proposalDigest,
        proposedEndpoint: endpoint,
      },
      adminContext
    );
    const { referenceId, currentVersion } = await runVaultServer((ctx) =>
      secretCreate(
        { requestId: randomUUID(), material: randomUUID(), destinations: [destination] },
        ctx
      )
    );
    const connection = {
      kind: 'http-openapi' as const,
      connectionId: 'team',
      endpoint: `${destination}/api`,
      accountId: 'account',
      connectionValues: { org: 'team' },
      workspaceIds: [fixture.workspaceId],
    };
    const target = {
      entryId,
      versionDigest,
      slot: 'secret' as const,
      connection,
      authentication,
      audience: 'people' as const,
    };
    return {
      scope,
      entryId,
      authentication,
      destination,
      endpoint,
      declaration,
      versionDigest,
      referenceId,
      currentVersion,
      connection,
      target,
    };
  }
  it.each(['before', 'between', 'after'] as const)(
    'A-VLT-32: revocation %s the selection checks and publication',
    async (ordering) => {
      const admin = allocateEntityId('usr');
      const fixture = createStorageFixture([admin]);
      fixtures.push(fixture);
      const {
        adminContext,
        vaultOps,
        gateway,
        secretCreate,
        grantCreate,
        runVaultServer,
        unlockState,
      } = await setup(fixture, admin);
      const serverOps = createServerMcpOperationImplementations({
        dataRoot: fixture.dataRoot,
        vaultUnlockState: unlockState,
      });
      try {
        const {
          scope,
          entryId,
          endpoint,
          declaration,
          versionDigest,
          referenceId,
          currentVersion,
          connection,
          target,
        } = await stageAudienceGrant(fixture, {
          adminContext,
          serverOps,
          secretCreate,
          runVaultServer,
          unlockState,
        });
        const people = await runVaultServer((ctx) =>
          grantCreate(
            {
              requestId: randomUUID(),
              referenceId,
              connectorTarget: { ...target, expectedVersion: currentVersion },
            },
            ctx
          )
        );
        const binding = {
          ...connection,
          audiences: { people: true, workers: false },
          grants: { people: { secret: people.grantId } },
        };
        const recheck = () =>
          serverOps['administration.connector-inspect'](
            { catalogScope: scope, entryId },
            adminContext
          );
        const before = await recheck();
        expect(before.entry.binding == null).toBe(true);
        const proposal = () =>
          runVaultServer((ctx) =>
            reviewConnectorProposal(
              fixture.dataRoot,
              ctx,
              {
                entryId,
                endpoint,
                workspaceId: fixture.workspaceId,
                declaration,
                connection: binding,
              },
              unlockState
            )
          );
        const checked = await proposal();
        expect(checked.usableGrants[0]?.usable).toBe(true);
        const revoke = async () => {
          await runVaultServer((ctx) =>
            vaultOps['vault.server-mcp-grant-revoke']!(
              { requestId: randomUUID(), grantId: people.grantId },
              ctx
            )
          );
          expect((await proposal()).usableGrants[0]?.usable).toBe(false);
        };
        const select = async () =>
          serverOps['administration.connector-select'](
            {
              catalogScope: scope,
              entryId,
              expectedReadSet: checked.readSet!,
              expectedProposalDigest: checked.proposalDigest,
              requestId: randomUUID(),
              versionDigest,
              connection: binding,
              confirmedVersionHeaders: [],
            },
            adminContext
          );
        let crossed = false;
        if (ordering === 'before') await revoke();
        if (ordering === 'between') {
          const read = reviews.readSupplyPolicy;
          vi.spyOn(reviews, 'readSupplyPolicy').mockImplementationOnce(async (root) => {
            const reviewed = await read(root);
            await revoke();
            crossed = true;
            return reviewed;
          });
        }
        const result = await select().then(
          () => 200,
          (e) => e.status ?? e.code
        );
        vi.restoreAllMocks();
        if (ordering === 'after') await revoke();
        const after = await recheck();
        if (ordering !== 'after') {
          expect.soft(after.entry.binding).toEqual(before.entry.binding);
          expect.soft(after.entry.currentDigest).toEqual(before.entry.currentDigest);
        } else {
          expect(after.entry.binding?.connection).toEqual(binding);
        }
        const facts = {
          crossed,
          result,
          revisionDelta: after.revision - before.revision,
          published: after.entry.binding?.enabled === true,
        };
        expect(facts, JSON.stringify(facts)).toEqual({
          crossed: ordering === 'between',
          result: ordering === 'after' ? 200 : 403,
          revisionDelta: ordering === 'after' ? 1 : 0,
          published: ordering === 'after',
        });
      } finally {
        vi.restoreAllMocks();
        await gateway.stop?.();
      }
    }
  );

  it('issues distinct people and Worker grants only for the staged header and exact connection (A-VLT-3/32/33)', async () => {
    const admin = allocateEntityId('usr');
    const fixture = createStorageFixture([admin]);
    fixtures.push(fixture);
    const {
      adminContext,
      serverOps,
      vaultOps,
      gateway,
      secretCreate,
      grantCreate,
      runVaultServer,
      unlockState,
    } = await setup(fixture, admin);
    try {
      const {
        scope,
        entryId,
        authentication,
        destination,
        versionDigest,
        referenceId,
        currentVersion,
        connection,
        target,
      } = await stageAudienceGrant(fixture, {
        adminContext,
        serverOps,
        secretCreate,
        runVaultServer,
        unlockState,
      });
      const schema = SERVER_MCP_OPERATION_DEFINITIONS['vault.server-mcp-grant-create'].inputSchema;
      const request = {
        requestId: randomUUID(),
        referenceId,
        connectorTarget: { ...target, expectedVersion: currentVersion },
      };
      const issue = (input: unknown) =>
        runVaultServer((ctx) => grantCreate(schema.parse(input), ctx));
      const people = await issue(request);
      const worker = await issue({
        ...request,
        requestId: randomUUID(),
        connectorTarget: { ...request.connectorTarget, audience: 'workers' },
      });
      expect((await issue(request)).grantId).toBe(people.grantId);
      const facts = {
        scope,
        entryId,
        versionDigest,
        ...connection,
        ...authentication,
        audience: 'people' as const,
      };
      const capabilityId = connectorCapability(facts);
      expect(people).toMatchObject({
        targetCapabilityId: capabilityId,
        destination,
        allowedInjectionPaths: ['gateway-only'],
        targetLaunchId: null,
        targetAgentId: null,
      });
      expect(worker.targetCapabilityId).toBe(
        connectorCapability({ ...facts, audience: 'workers' })
      );
      expect(worker.targetCapabilityId).not.toBe(capabilityId);
      for (const extra of [
        { destination },
        { targetCapabilityId: 'mcp.call-tool' },
        { targetAgentId: 'agent' },
      ]) {
        expect(schema.safeParse({ ...request, ...extra }).success).toBe(false);
      }
      for (const change of [
        { authentication: { kind: 'header', scheme: 'raw', headerName: 'X-Auth' } },
        { versionDigest: `sha256:${'0'.repeat(64)}` },
      ]) {
        await expect(
          issue({
            ...request,
            requestId: randomUUID(),
            connectorTarget: { ...request.connectorTarget, ...change },
          })
        ).rejects.toMatchObject({ code: 'not_found' });
      }
      await expect(
        issue({
          ...request,
          requestId: randomUUID(),
          connectorTarget: {
            ...request.connectorTarget,
            connection: { ...connection, endpoint: 'https://other.example.org/api' },
          },
        })
      ).rejects.toMatchObject({ code: 'invalid_request' });
      const claim = async (grantId: string, capabilityId: string, expectedVersion: number) => {
        const result = await claimVaultValue({
          dataRoot: fixture.dataRoot,
          backend: unlockState.backend()!,
          owner: { ownerScope: 'server' },
          consumerWorkspaceId: fixture.workspaceId,
          grantOwnerScope: 'server',
          referenceId,
          resolvingPath: 'grant',
          grantId,
          injectionPath: 'gateway-only',
          destination,
          capabilityId,
          expectedVersion,
          responsibleUserId: admin,
        });
        result.value.fill(0);
        return result.reference.currentVersion;
      };
      expect(await claim(people.grantId, capabilityId, 1)).toBe(1);
      for (const change of [
        { audience: 'workers' as const },
        { accountId: 'other' },
        { endpoint: `${destination}/other` },
        { connectionId: 'other' },
        { connectionValues: { org: 'other' } },
        { workspaceIds: [] },
        { versionDigest: `sha256:${'1'.repeat(64)}` },
      ]) {
        await expect(
          claim(people.grantId, connectorCapability({ ...facts, ...change }), 1)
        ).rejects.toMatchObject({ refusalCode: 'grant-inactive' });
      }
      await runVaultServer((ctx) =>
        vaultOps['vault.server-mcp-secret-rotate']!(
          {
            requestId: randomUUID(),
            referenceId,
            expectedVersion: currentVersion,
            confirmedAccounts: [
              { grantId: people.grantId, connectorTarget: target },
              { grantId: worker.grantId, connectorTarget: { ...target, audience: 'workers' } },
            ],
            material: randomUUID(),
          },
          ctx
        )
      );
      await expect(claim(people.grantId, capabilityId, 1)).rejects.toMatchObject({
        refusalCode: 'version-expired',
      });
      expect(await claim(people.grantId, capabilityId, 2)).toBe(2);
      await runVaultServer((ctx) =>
        vaultOps['vault.server-mcp-grant-revoke']!(
          { requestId: randomUUID(), grantId: people.grantId },
          ctx
        )
      );
      await expect(claim(people.grantId, capabilityId, 2)).rejects.toMatchObject({
        refusalCode: 'grant-inactive',
      });
      expect(await claim(worker.grantId, worker.targetCapabilityId!, 2)).toBe(2);
    } finally {
      await gateway.stop?.();
    }
  });

  it('wires createGatewayModule -> createVaultModule to read confirmed Server connector versions off Main without calling loadResourceCatalog on Main', async () => {
    const adminA = allocateEntityId('usr');
    const fixture = createStorageFixture([adminA]);
    let coreDb: Database.Database = fixture.core;
    const originalClose = fixture.close;
    fixtures.push({
      ...fixture,
      close: async () => {
        if (fixture.workspace.open) fixture.workspace.close();
        if (coreDb.open) coreDb.close();
        await originalClose();
      },
    });
    const { adminContext, serverOps, gateway, secretCreate, grantCreate, runVaultServer } =
      await setup(fixture, adminA);
    await openRuntimeConfig({ dataRoot: fixture.dataRoot, mode: 'local', hydrate: false });
    const declA1 = connectorDeclaration('Version 1 of A');
    const initialReadSet = await readFixtureSupplySet(fixture, 'server');
    const { stagedA1, stagedB1, secretRef } = await expectZeroMainSqlitePrepares(
      [coreDb, fixture.workspace],
      async () => {
        const firstStage = await serverOps['administration.connector-stage'](
          {
            catalogScope: { kind: 'server' },
            entryId: 'srv-conn-a',
            expectedReadSet: initialReadSet,
            expectedProposalDigest: computeConnectorProposalDigest({
              entryId: 'srv-conn-a',
              endpoint: PLACEMENT_ENDPOINT,
              declaration: declA1,
            }),
            proposedEndpoint: PLACEMENT_ENDPOINT,
            requestId: randomUUID(),
            declaration: declA1,
          },
          adminContext
        );
        const declB1 = connectorDeclaration('Version 1 of B');
        const secondStage = await serverOps['administration.connector-stage'](
          {
            catalogScope: { kind: 'server' },
            entryId: 'srv-conn-b',
            expectedReadSet: firstStage.readSet,
            expectedProposalDigest: computeConnectorProposalDigest({
              entryId: 'srv-conn-b',
              endpoint: PLACEMENT_ENDPOINT,
              declaration: declB1,
            }),
            proposedEndpoint: PLACEMENT_ENDPOINT,
            requestId: randomUUID(),
            declaration: declB1,
          },
          adminContext
        );
        const createdSecret = (await runVaultServer((ctx) =>
          secretCreate(
            { requestId: randomUUID(), material: 'connector-placement-secret-material' },
            ctx
          )
        )) as { referenceId: string };
        return { stagedA1: firstStage, stagedB1: secondStage, secretRef: createdSecret };
      }
    );

    try {
      const createdA1 = await expectZeroMainSqlitePrepares(
        [coreDb, fixture.workspace],
        async () =>
          (await runVaultServer((ctx) =>
            grantCreate(
              {
                requestId: randomUUID(),
                referenceId: secretRef.referenceId,
                connectorTarget: {
                  entryId: 'srv-conn-a',
                  versionDigest: stagedA1.versionDigest,
                  slot: 'secret',
                  audience: 'people',
                  authentication: PLACEMENT_AUTH,
                  expectedVersion: 1,
                  connection: {
                    kind: 'http-openapi',
                    connectionId: 'conn-primary',
                    endpoint: PLACEMENT_ENDPOINT,
                    accountId: 'acct-1',
                    connectionValues: { orgSlug: 'org-1' },
                    workspaceIds: [fixture.workspaceId],
                  },
                },
              },
              ctx
            )
          )) as { grantId: string }
      );
      expect(createdA1.grantId).toBeTruthy();

      // write-time-exception: block completion Audit insert to simulate interrupted Server connector staging
      coreDb.exec(`
        CREATE TRIGGER fail_srv_conn_a_v2_complete
        BEFORE INSERT ON audit_events
        WHEN NEW.action = 'administration.connector-stage'
        BEGIN
          SELECT RAISE(ABORT, 'simulated commit 2 failure during server connector SQLite publish');
        END;
      `);
      const declA2 = connectorDeclaration('Version 2 unconfirmed');
      const v2Digest = compileConnectorDeclaration(declA2).digest;
      const failedA2ReqId = randomUUID();
      const stageA2Input = {
        catalogScope: { kind: 'server' as const },
        entryId: 'srv-conn-a',
        expectedReadSet: stagedB1.readSet,
        expectedProposalDigest: computeConnectorProposalDigest({
          entryId: 'srv-conn-a',
          endpoint: PLACEMENT_ENDPOINT,
          declaration: declA2,
        }),
        proposedEndpoint: PLACEMENT_ENDPOINT,
        requestId: failedA2ReqId,
        declaration: declA2,
      };
      await expectZeroMainSqlitePrepares([coreDb, fixture.workspace], async () => {
        await expect(
          serverOps['administration.connector-stage'](stageA2Input, adminContext)
        ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
      });
      coreDb.exec('DROP TRIGGER fail_srv_conn_a_v2_complete;');
      if (fixture.workspace.open) fixture.workspace.close();
      coreDb.close();
      await shutdownCoreStorageClient(fixture.dataRoot);
      coreDb = new Database(coreDbPath(fixture.dataRoot));

      // Retrying the interrupted staging command stays fail-closed (recovery_required), while
      // atomic single-tx rollback means v2 was never published and cannot be granted.
      await expectZeroMainSqlitePrepares([coreDb], async () => {
        await expect(
          serverOps['administration.connector-stage'](stageA2Input, adminContext)
        ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

        await expect(
          runVaultServer((ctx) =>
            grantCreate(
              {
                requestId: randomUUID(),
                referenceId: secretRef.referenceId,
                connectorTarget: {
                  entryId: 'srv-conn-a',
                  versionDigest: v2Digest,
                  slot: 'secret',
                  audience: 'workers',
                  authentication: PLACEMENT_AUTH,
                  expectedVersion: 1,
                  connection: {
                    kind: 'http-openapi',
                    connectionId: 'conn-primary',
                    endpoint: PLACEMENT_ENDPOINT,
                    accountId: 'acct-1',
                    connectionValues: { orgSlug: 'org-1' },
                    workspaceIds: [fixture.workspaceId],
                  },
                },
              },
              ctx
            )
          )
        ).rejects.toMatchObject({ code: 'not_found' });

        const createdB1 = (await runVaultServer((ctx) =>
          grantCreate(
            {
              requestId: randomUUID(),
              referenceId: secretRef.referenceId,
              connectorTarget: {
                entryId: 'srv-conn-b',
                versionDigest: stagedB1.versionDigest,
                slot: 'secret',
                audience: 'people',
                authentication: PLACEMENT_AUTH,
                expectedVersion: 1,
                connection: {
                  kind: 'http-openapi',
                  connectionId: 'conn-primary',
                  endpoint: PLACEMENT_ENDPOINT,
                  accountId: 'acct-1',
                  connectionValues: { orgSlug: 'org-1' },
                  workspaceIds: [fixture.workspaceId],
                },
              },
            },
            ctx
          )
        )) as { grantId: string };
        expect(createdB1.grantId).toBeTruthy();
      });
    } finally {
      await gateway.stop?.();
    }
  });
});
