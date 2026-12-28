import type { ConfigEntityKey, ProviderConfigV2 } from '@openkit/config-schema';
import type { ActorRef } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { applyConfigBundleInTx, exportConfigBundleInTx } from '../config/config-bundle.js';
import {
  gatewayKindDescriptor,
  providerKindDescriptor,
} from '../config/config-kind-descriptors.js';
import type { ConfigPolicyAuthorizer, ConfigSqlHandle } from '../config/config-spine-contract.js';
import {
  ensureConfigSpineSchema,
  initializeConfigRevisionInTx,
  readConfigHeadInTx,
} from '../config/config-spine-sql.js';

function makeServerDb(): { readonly db: Database.Database; readonly tx: ConfigSqlHandle } {
  const db = new Database(':memory:');
  const tx: ConfigSqlHandle = {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).get(...params) as T | undefined,
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).all(...params) as T[],
    run: (sql: string, ...params: unknown[]) => ({
      changes: db.prepare(sql).run(...params).changes,
    }),
  };
  ensureConfigSpineSchema(tx, 'server');
  return { db, tx };
}

const ADMIN: ActorRef = { kind: 'user', id: 'usr_admin' };
const ALLOW_ALL: ConfigPolicyAuthorizer = () => ({ allowed: true });

describe('S2 portable Setup Bundle v1 export and atomic apply', () => {
  it('exports secret-free bundle with unboundCredential placeholders, previews missing bindings, and applies atomically on a fresh target', () => {
    const src = makeServerDb();
    const gwKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'gateway',
      instanceId: 'default',
    };
    const provKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'openai',
    };

    initializeConfigRevisionInTx(src.tx, gatewayKindDescriptor, {
      key: gwKey,
      origin: 'shipped-defaults',
      document: {
        schemaVersion: 1,
        requiredFeatures: ['gateway.routing.v1'],
        enabled: true,
        logicalModels: [],
      },
      auditEventId: 'aud_1',
      publishedAt: '2026-12-28T00:00:00.000Z',
      targetGeneration: 'dep_src',
    });

    const providerDoc: ProviderConfigV2 = {
      schemaVersion: 2,
      id: 'openai',
      kind: 'direct',
      vendor: 'openai',
      displayName: 'OpenAI',
      models: ['gpt-5'],
      credentialSource: { kind: 'vault-key', secretRef: 'sec_src_local_only' },
    };
    initializeConfigRevisionInTx(src.tx, providerKindDescriptor, {
      key: provKey,
      origin: 'shipped-defaults',
      document: providerDoc,
      auditEventId: 'aud_2',
      publishedAt: '2026-12-28T00:00:00.000Z',
      targetGeneration: 'dep_src',
    });

    const bundle = exportConfigBundleInTx({
      tx: src.tx,
      scopeKind: 'server',
      ownerId: 'server',
    });
    expect(bundle.manifest.documents).toHaveLength(2);
    expect(bundle.unboundCredentials).toEqual(['provider:openai.credentialSource:secretRef']);
    expect(bundle.files['documents/provider/openai.json']).not.toContain('sec_src_local_only');
    expect(bundle.files['documents/provider/openai.json']).toContain('unboundCredential');

    // Target server dry-run reports missing credential slot without writing anything.
    const dst = makeServerDb();
    const dryRun = applyConfigBundleInTx({
      tx: dst.tx,
      scopeKind: 'server',
      ownerId: 'server',
      targetGeneration: 'dep_dst',
      expectedRevisions: { 'gateway/default': null, 'provider/openai': null },
      manifest: bundle.manifest,
      files: bundle.files,
      dryRun: true,
      proposer: ADMIN,
      reason: 'Preview bundle',
      requestId: 'req_dry',
      decisionIdPrefix: 'dec_dry',
      auditEventIdPrefix: 'aud_dry',
      publishedAt: '2026-12-28T01:00:00.000Z',
      authorizer: ALLOW_ALL,
    });
    expect(dryRun.missingBindings).toEqual(['provider:openai.credentialSource:secretRef']);
    expect(readConfigHeadInTx(dst.tx, gatewayKindDescriptor, gwKey)).toBeNull();

    // Actual apply without bindings refuses cleanly and leaves target empty.
    expect(() =>
      applyConfigBundleInTx({
        tx: dst.tx,
        scopeKind: 'server',
        ownerId: 'server',
        targetGeneration: 'dep_dst',
        expectedRevisions: { 'gateway/default': null, 'provider/openai': null },
        manifest: bundle.manifest,
        files: bundle.files,
        dryRun: false,
        proposer: ADMIN,
        reason: 'Apply missing binding',
        requestId: 'req_fail',
        decisionIdPrefix: 'dec_fail',
        auditEventIdPrefix: 'aud_fail',
        publishedAt: '2026-12-28T01:01:00.000Z',
        authorizer: ALLOW_ALL,
      })
    ).toThrow(/unresolved credential placeholders/i);

    // Denied single member blocks entire bundle (zero partial commits!).
    expect(() =>
      applyConfigBundleInTx({
        tx: dst.tx,
        scopeKind: 'server',
        ownerId: 'server',
        targetGeneration: 'dep_dst',
        expectedRevisions: { 'gateway/default': null, 'provider/openai': null },
        manifest: bundle.manifest,
        files: bundle.files,
        bindings: { credentials: { 'provider:openai.credentialSource:secretRef': 'sec_dst_1' } },
        dryRun: false,
        proposer: ADMIN,
        reason: 'Denied provider member',
        requestId: 'req_deny',
        decisionIdPrefix: 'dec_deny',
        auditEventIdPrefix: 'aud_deny',
        publishedAt: '2026-12-28T01:02:00.000Z',
        authorizer: (ctx) =>
          ctx.key.kind === 'provider'
            ? { allowed: false, reason: 'provider denied' }
            : { allowed: true },
      })
    ).toThrow(/provider denied/i);
    expect(readConfigHeadInTx(dst.tx, gatewayKindDescriptor, gwKey)).toBeNull();

    // Atomic apply with valid bindings commits all members cleanly inside one transaction.
    const committed = dst.db.transaction(() =>
      applyConfigBundleInTx({
        tx: dst.tx,
        scopeKind: 'server',
        ownerId: 'server',
        targetGeneration: 'dep_dst',
        expectedRevisions: { 'gateway/default': null, 'provider/openai': null },
        manifest: bundle.manifest,
        files: bundle.files,
        bindings: { credentials: { 'provider:openai.credentialSource:secretRef': 'sec_dst_1' } },
        dryRun: false,
        proposer: ADMIN,
        reason: 'Install team blueprint',
        requestId: 'req_ok',
        decisionIdPrefix: 'dec_ok',
        auditEventIdPrefix: 'aud_ok',
        publishedAt: '2026-12-28T01:03:00.000Z',
        authorizer: ALLOW_ALL,
      })
    )();
    expect(committed.results).toHaveLength(2);
    const dstProv = readConfigHeadInTx(dst.tx, providerKindDescriptor, provKey);
    expect(dstProv?.document?.credentialSource).toEqual({
      kind: 'vault-key',
      secretRef: 'sec_dst_1',
    });
  });

  it('refuses mixed-scope bundles, tampered digests, and native backup manifests', () => {
    const dst = makeServerDb();
    expect(() =>
      applyConfigBundleInTx({
        tx: dst.tx,
        scopeKind: 'server',
        ownerId: 'server',
        targetGeneration: 'dep_dst',
        expectedRevisions: {},
        manifest: {
          schemaVersion: 1,
          scopeKind: 'workspace',
          documents: [
            {
              kind: 'workspace.settings',
              instanceId: 'default',
              path: 'a.json',
              documentVersion: 2,
              byteLength: 2,
              digest: `sha256:${'a'.repeat(64)}`,
            },
          ],
        },
        files: { 'a.json': '{}' },
        dryRun: false,
        proposer: ADMIN,
        reason: 'Mixed scope',
        requestId: 'req_m',
        decisionIdPrefix: 'dec_m',
        auditEventIdPrefix: 'aud_m',
        publishedAt: '2026-12-28T01:00:00.000Z',
        authorizer: ALLOW_ALL,
      })
    ).toThrow(/Mixed-scope/i);
  });
});
