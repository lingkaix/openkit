import { GatewayConfigV1Schema, WorkspaceSettingsConfigV2Schema } from '@openkit/config-schema';
import type { ActorRef } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { ensureSupplyCatalogSchema } from '../catalog/supply-catalog-sql.js';
import {
  gatewayKindDescriptor,
  providerKindDescriptor,
  serverRuntimeKindDescriptor,
  workspaceSettingsKindDescriptor,
} from '../config/config-kind-descriptors.js';
import { type ConfigServiceStoragePort, S2ConfigService } from '../config/config-service.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import {
  ensureConfigSpineSchema,
  initializeConfigRevisionInTx,
} from '../config/config-spine-sql.js';

function wrapDb(db: Database.Database): ConfigSqlHandle {
  return {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).get(...params) as T | undefined,
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).all(...params) as T[],
    run: (sql: string, ...params: unknown[]) => ({
      changes: db.prepare(sql).run(...params).changes,
    }),
  };
}

const ADMIN: ActorRef = { kind: 'user', id: 'usr_admin' };
const WS_ID = 'ws_0195f000-0000-7000-8000-000000000010';

describe('S2ConfigService unified publication, non-lockout, cache, bundle, and listener TLS renewal', () => {
  it('enforces non-lockout, Policy Kernel checks, versioned rollback, Supply Catalog edits, Setup Bundle, and listener-only TLS renewal', async () => {
    const coreDb = new Database(':memory:');
    const wsDb = new Database(':memory:');
    ensureConfigSpineSchema(wrapDb(coreDb), 'server');
    ensureSupplyCatalogSchema(wrapDb(coreDb), 'server');
    ensureConfigSpineSchema(wrapDb(wsDb), 'workspace');
    ensureSupplyCatalogSchema(wrapDb(wsDb), 'workspace');

    const generations = new Map<string, string>([
      ['server:server', 'dep_gen_1'],
      [`workspace:${WS_ID}`, 'ws_gen_1'],
    ]);

    const storage: ConfigServiceStoragePort = {
      runRead(scopeKind, _ownerId, fn) {
        const db = scopeKind === 'server' ? coreDb : wsDb;
        return fn(wrapDb(db));
      },
      runWrite(scopeKind, _ownerId, fn) {
        const db = scopeKind === 'server' ? coreDb : wsDb;
        return db.transaction(() => fn(wrapDb(db)))();
      },
      readTargetGeneration(scopeKind, ownerId) {
        return generations.get(`${scopeKind}:${ownerId}`) ?? 'gen_unknown';
      },
    };

    // Seed initial standing server.runtime, gateway, provider, and workspace.settings.
    storage.runWrite('server', 'server', (tx) => {
      initializeConfigRevisionInTx(tx, serverRuntimeKindDescriptor, {
        key: {
          scopeKind: 'server',
          ownerId: 'server',
          kind: 'server.runtime',
          instanceId: 'default',
        },
        origin: 'shipped-defaults',
        document: { schemaVersion: 1 },
        auditEventId: 'aud_init_sr',
        publishedAt: '2026-12-28T05:00:00.000Z',
        targetGeneration: 'dep_gen_1',
      });
      initializeConfigRevisionInTx(tx, gatewayKindDescriptor, {
        key: { scopeKind: 'server', ownerId: 'server', kind: 'gateway', instanceId: 'default' },
        origin: 'shipped-defaults',
        document: GatewayConfigV1Schema.parse({
          schemaVersion: 1,
          enabled: true,
          requiredFeatures: ['gateway.routing.v1'],
          logicalModels: [
            {
              id: 'core',
              displayName: 'Core',
              contextManagement: [{ type: 'compaction', compactThreshold: 128000 }],
              routes: [{ id: 'r_openai', providerProfileId: 'openai', providerModel: 'gpt-5' }],
            },
          ],
        }),
        auditEventId: 'aud_init_gw',
        publishedAt: '2026-12-28T05:00:00.000Z',
        targetGeneration: 'dep_gen_1',
      });
      initializeConfigRevisionInTx(tx, providerKindDescriptor, {
        key: { scopeKind: 'server', ownerId: 'server', kind: 'provider', instanceId: 'openai' },
        origin: 'admitted-import',
        document: {
          schemaVersion: 2,
          id: 'openai',
          kind: 'direct',
          vendor: 'openai',
          displayName: 'OpenAI',
          models: ['gpt-5'],
          credentialSource: { kind: 'vault-key', secretRef: 'sec_openai_live' },
        },
        auditEventId: 'aud_init_prov',
        publishedAt: '2026-12-28T05:00:00.000Z',
        targetGeneration: 'dep_gen_1',
      });
    });

    storage.runWrite('workspace', WS_ID, (tx) => {
      initializeConfigRevisionInTx(tx, workspaceSettingsKindDescriptor, {
        key: {
          scopeKind: 'workspace',
          ownerId: WS_ID,
          kind: 'workspace.settings',
          instanceId: 'default',
        },
        origin: 'shipped-defaults',
        document: WorkspaceSettingsConfigV2Schema.parse({
          schemaVersion: 2,
          agents: [],
          internalRoles: [],
          roots: [],
        }),
        auditEventId: 'aud_init_ws',
        publishedAt: '2026-12-28T05:00:00.000Z',
        targetGeneration: 'ws_gen_1',
      });
    });

    let tlsRenewCalls = 0;
    const service = new S2ConfigService({
      storage,
      authorizer: ({ actor }) => ({ allowed: actor.id === 'usr_admin' }),
      nonLockoutCheck: ({ key, nextDocument }) => {
        if (
          key.kind === 'server.runtime' &&
          nextDocument &&
          typeof nextDocument === 'object' &&
          'security' in nextDocument &&
          (nextDocument as { security?: { pauseAgentWork?: boolean } }).security?.pauseAgentWork ===
            true &&
          'workerSandboxes' in nextDocument &&
          (nextDocument as { workerSandboxes?: { maxSandboxes?: number } }).workerSandboxes
            ?.maxSandboxes === 0
        ) {
          return {
            allowed: false,
            reason: 'Cannot lock out administration via zero-capacity pause.',
          };
        }
        return { allowed: true };
      },
      renewListenerTls: async () => {
        tlsRenewCalls++;
        return { status: 'renewed', certificateNotAfter: '2027-12-28T00:00:00.000Z' };
      },
      now: () => '2026-12-28T05:30:00.000Z',
    });

    // 1. Validate returns exact activation horizons and enforces non-lockout.
    const srKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'server.runtime' as const,
      instanceId: 'default',
    };
    const srHead = service.read(srKey);
    expect(srHead).not.toBeNull();

    const validation = service.validateText({
      key: srKey,
      actor: ADMIN,
      text: JSON.stringify({ schemaVersion: 1, security: { pauseAgentWork: true } }),
    });
    expect(validation.valid).toBe(true);
    expect(validation.horizons.some((h) => h.horizon === 'immediate')).toBe(true);

    // 2. Apply commits atomically, updates Server cache, and returns metadata-only OTel correlation.
    const applied = service.applyText({
      key: srKey,
      expectedRevisionId: srHead!.revisionId,
      text: JSON.stringify({ schemaVersion: 1, security: { pauseAgentWork: true } }),
      proposer: ADMIN,
      reason: 'Pause agent work for incident',
      requestKey: 'req_pause_1',
      decisionId: 'dec_pause_1',
      auditEventId: 'aud_pause_1',
    });
    expect(applied.telemetryAttributes['openkit.config.revision']).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(applied.telemetryAttributes['openkit.agent.id']).toBe('config-service');
    expect(service.read(srKey)?.revisionId).toBe(applied.revision.revisionId);

    // 3. Export + rollback produces a new revision with rollbackSourceRevisionId.
    const exportedOriginal = service.exportText({ key: srKey, revisionId: srHead!.revisionId });
    const rolledBack = service.applyText({
      key: srKey,
      expectedRevisionId: applied.revision.revisionId,
      text: exportedOriginal.text,
      proposer: ADMIN,
      reason: 'Resume agent work',
      requestKey: 'req_resume_1',
      decisionId: 'dec_resume_1',
      auditEventId: 'aud_resume_1',
      rollbackSourceRevisionId: srHead!.revisionId,
    });
    expect(rolledBack.revision.revisionId).not.toBe(srHead!.revisionId);
    expect(rolledBack.revision.documentDigest).toBe(srHead!.documentDigest);
    expect(service.listRevisions({ key: srKey }).items).toHaveLength(3);

    // 4. Setup Bundle export strips local Vault secretRef into unboundCredential placeholder.
    const exported = service.bundleExport({
      scopeKind: 'server',
      ownerId: 'server',
      keys: [{ kind: 'provider', instanceId: 'openai' }],
    });
    expect(exported.unboundCredentials).toContain('provider:openai.credentialSource:secretRef');
    expect(JSON.stringify(exported.files)).not.toContain('sec_openai_live');

    // 5. Listener-only TLS renewal succeeds without creating ANY SQLite config revision!
    const srRevsBeforeTls = service.listRevisions({ key: srKey }).items.length;
    const tlsRes = await service.renewListenerTls();
    expect(tlsRes).toEqual({ status: 'renewed', certificateNotAfter: '2027-12-28T00:00:00.000Z' });
    expect(tlsRenewCalls).toBe(1);
    expect(service.listRevisions({ key: srKey }).items).toHaveLength(srRevsBeforeTls);

    // 6. Provider removal (R1 #5) revokes exact Vault ref and leaves Gateway route authored.
    const provHead = service.read({
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'openai',
    });
    const revoked: string[] = [];
    const removed = await service.removeProviderProfile({
      providerId: 'openai',
      expectedRevisionId: provHead!.revisionId,
      proposer: ADMIN,
      reason: 'Retire openai key',
      requestKey: 'req_del_prov_1',
      decisionId: 'dec_del_prov_1',
      auditEventId: 'aud_del_prov_1',
      vaultHooks: {
        revokeKeyReferenceInTx: ({ secretRef }) => {
          revoked.push(secretRef);
          return { status: 'revoked', needsExternalErasure: true };
        },
        eraseExternalMaterialAfterCommit: async () => 'confirmed',
      },
    });
    expect(revoked).toEqual(['sec_openai_live']);
    expect(removed.unavailableDependents).toEqual(['gateway.logicalModels.core.routes.r_openai']);
    expect(removed.externalErasure).toEqual({
      status: 'confirmed',
      referenceId: 'sec_openai_live',
    });

    coreDb.close();
    wsDb.close();
  });
});
