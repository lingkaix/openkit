// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import type { ConfigEntityKey, GatewayConfigV1, ProviderConfigV2 } from '@openkit/config-schema';
import type { ActorRef } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  agentKindDescriptor,
  applyTextConfigChangeInTx,
  gatewayKindDescriptor,
  modelPresetsKindDescriptor,
  providerKindDescriptor,
  removeProviderProfileAtomic,
  workspaceSettingsKindDescriptor,
} from '../config/config-kind-descriptors.js';
import type { ConfigPolicyAuthorizer, ConfigSqlHandle } from '../config/config-spine-contract.js';
import {
  ensureConfigSpineSchema,
  initializeConfigRevisionInTx,
  readConfigHeadInTx,
} from '../config/config-spine-sql.js';
import {
  disposeCores,
  fixtureRoot,
  ok,
  readStandingConfig,
  startCore,
} from '../test-support/core-process.js';
import { controlStoreFor } from './control-store.js';
import { coreDbPath } from './fs-layout.js';

afterEach(disposeCores);

it('refuses an unknown Gateway authority extension without changing the active revision', async () => {
  const core = await startCore({ dataRoot: await fixtureRoot(), mode: 'local' });
  const key = {
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'gateway',
    instanceId: 'default',
  } as const;
  const before = await readStandingConfig(core, {}, key);
  const candidate = {
    key,
    expectedRevisionId: before.currentRevisionId,
    text: JSON.stringify({
      ...before.document,
      extensions: { schemaVersion: 1, smuggledFlag: true },
    }),
    remove: false,
  };
  expect(ok(await core.call('config.validate', candidate))).toMatchObject({ valid: false });
  const requestId = randomUUID();
  const reply = await core.call(
    'config.apply',
    {
      ...candidate,
      requestId,
      targetGeneration: before.targetGeneration,
      expectedReadSet: before.readSet,
      reason: 'Attempt to introduce a new Gateway authority field.',
    },
    {},
    requestId
  );
  expect(reply.status).toBe(400);
  expect((await readStandingConfig(core, {}, key)).currentRevisionId).toBe(
    before.currentRevisionId
  );
}, 60_000);

it('requires recovery for stored Agent connector items without their feature marker', async () => {
  const dataRoot = await fixtureRoot();
  const core = await startCore({ dataRoot, mode: 'local' });
  const key = {
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'agent',
    instanceId: 'agent_codex_host',
  } as const;
  const before = await readStandingConfig(core, {}, key);
  expect(before.document.connectors).toBeUndefined();
  await core.stop();
  const db = new Database(coreDbPath(dataRoot), { fileMustExist: true });
  try {
    controlStoreFor(db).write((tx) => {
      tx.run(
        `INSERT INTO config_agent_items (
          scope_kind, owner_id, kind, instance_id, revision_id, item_kind, ordinal, item_id, detail_json
        ) VALUES ('server', 'server', 'agent', ?, ?, 'connector', 0, 'orders', NULL)`,
        key.instanceId,
        before.currentRevisionId
      ); // write-time-exception: damage a stopped Core by inserting a connector without its feature marker
      expect(() => readConfigHeadInTx(tx, agentKindDescriptor, key)).toThrow(
        expect.objectContaining({
          code: 'recovery_required',
          message: expect.stringMatching(/without required feature openkit\.agent-connectors\.v1/i),
        })
      );
    });
  } finally {
    db.close();
  }
}, 60_000);

function makeDb(scope: 'server' | 'workspace' | 'user'): ConfigSqlHandle {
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
  ensureConfigSpineSchema(tx, scope);
  return tx;
}

const ADMIN: ActorRef = { kind: 'user', id: 'usr_admin' };
const ALLOW_ALL: ConfigPolicyAuthorizer = () => ({ allowed: true });

describe('S2 config kind descriptors, Policy Kernel per-key checks, and Provider removal (R1 #5)', () => {
  it('preserves unknown descriptive extensions with located warnings and refuses unknown authority extensions', () => {
    const tx = makeDb('server');
    const presetsKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'model-presets',
      instanceId: 'default',
    };

    const applied = applyTextConfigChangeInTx({
      tx,
      descriptor: modelPresetsKindDescriptor,
      key: presetsKey,
      expectedRevisionId: null,
      text: JSON.stringify({
        schemaVersion: 1,
        tiers: { pro: [{ provider: 'openai', model: 'gpt-5' }], core: [], flash: [], lite: [] },
        extensions: { schemaVersion: 1, teamTag: 'alpha' },
      }),
      proposer: ADMIN,
      reason: 'Seed presets with descriptive extension',
      decisionId: 'dec_p1',
      auditEventId: 'aud_p1',
      publishedAt: '2026-12-28T01:00:00.000Z',
      targetGeneration: 'dep_1',
      requestKey: 'req_p1',
      authorizer: ALLOW_ALL,
    });
    expect(applied.warnings).toHaveLength(1);
    expect(applied.warnings[0]?.path).toBe('extensions.teamTag');
    const roundTripped = readConfigHeadInTx(tx, modelPresetsKindDescriptor, presetsKey);
    expect(roundTripped?.document?.extensions?.teamTag).toBe('alpha');

    // Authority-bearing kind refuses unknown extension key.
    const gwKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'gateway',
      instanceId: 'default',
    };
    expect(() =>
      applyTextConfigChangeInTx({
        tx,
        descriptor: gatewayKindDescriptor,
        key: gwKey,
        expectedRevisionId: null,
        text: JSON.stringify({
          schemaVersion: 1,
          requiredFeatures: ['gateway.routing.v1'],
          enabled: true,
          logicalModels: [],
          extensions: { schemaVersion: 1, smuggledFlag: true },
        }),
        proposer: ADMIN,
        reason: 'Illegal authority extension',
        decisionId: 'dec_gw_bad',
        auditEventId: 'aud_gw_bad',
        publishedAt: '2026-12-28T01:01:00.000Z',
        targetGeneration: 'dep_1',
        requestKey: 'req_gw_bad',
        authorizer: ALLOW_ALL,
      })
    ).toThrow();
  });

  it('enforces Policy Kernel per (scope, kind) and requires explicit configure authority to lift Channel refusal', () => {
    const wsTx = makeDb('workspace');
    const wsKey: ConfigEntityKey = {
      scopeKind: 'workspace',
      ownerId: 'ws_0195f000-0000-7000-8000-000000000001',
      kind: 'workspace.settings',
      instanceId: 'default',
    };
    const init = initializeConfigRevisionInTx(wsTx, workspaceSettingsKindDescriptor, {
      key: wsKey,
      origin: 'shipped-defaults',
      document: {
        schemaVersion: 2,
        channels: 'off',
        agents: [],
        internalRoles: [],
        assistant: { repositoryInspection: { enabled: true, excludedPaths: [] } },
        roots: [],
      },
      auditEventId: 'aud_init',
      publishedAt: '2026-12-28T00:00:00.000Z',
      targetGeneration: 'gen_1',
    });

    // Authorizer denies removing channels: 'off' without explicit configure authority.
    const denyChannelAllow: ConfigPolicyAuthorizer = (ctx) =>
      ctx.removesChannelRefusal
        ? { allowed: false, reason: 'workspace.configure required to allow Channels' }
        : { allowed: true };

    expect(() =>
      applyTextConfigChangeInTx({
        tx: wsTx,
        descriptor: workspaceSettingsKindDescriptor,
        key: wsKey,
        expectedRevisionId: init.revisionId,
        text: JSON.stringify({
          schemaVersion: 2,
          agents: [],
          internalRoles: [],
          assistant: { repositoryInspection: { enabled: true, excludedPaths: [] } },
          roots: [],
        }),
        proposer: { kind: 'user', id: 'usr_member' },
        reason: 'Try clearing refusal',
        decisionId: 'dec_refused',
        auditEventId: 'aud_refused',
        publishedAt: '2026-12-28T00:05:00.000Z',
        targetGeneration: 'gen_1',
        requestKey: 'req_clear_refusal',
        authorizer: denyChannelAllow,
      })
    ).toThrow(/workspace\.configure required/i);
  });

  it('handles Provider removal (R1 #5): only winning key deletion revokes exact key, reports separate external erasure, leaves routes authored, and spares subscription/credentialless profiles', async () => {
    const tx = makeDb('server');
    const gwKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'gateway',
      instanceId: 'default',
    };
    const gatewayDoc: GatewayConfigV1 = {
      schemaVersion: 1,
      requiredFeatures: ['gateway.routing.v1'],
      enabled: true,
      defaultLogicalModelId: 'core',
      logicalModels: [
        {
          id: 'core',
          displayName: 'Core',
          contextManagement: [{ type: 'compaction', compactThreshold: 128000 }],
          routes: [{ id: 'r1', providerProfileId: 'openai-key', providerModel: 'gpt-5' }],
        },
      ],
    };
    initializeConfigRevisionInTx(tx, gatewayKindDescriptor, {
      key: gwKey,
      origin: 'shipped-defaults',
      document: gatewayDoc,
      auditEventId: 'aud_gw',
      publishedAt: '2026-12-28T00:00:00.000Z',
      targetGeneration: 'dep_1',
    });

    const keyProvider: ProviderConfigV2 = {
      schemaVersion: 2,
      id: 'openai-key',
      kind: 'direct',
      vendor: 'openai',
      displayName: 'OpenAI Key',
      models: ['gpt-5'],
      credentialSource: { kind: 'vault-key', secretRef: 'sec_openai_1' },
    };
    const subProvider: ProviderConfigV2 = {
      schemaVersion: 2,
      id: 'openai-codex',
      kind: 'oauth',
      vendor: 'openai-codex',
      displayName: 'Codex Sub',
      models: ['gpt-5-codex'],
      credentialSource: {
        kind: 'subscription',
        subscriptionProviderId: 'openai-codex',
        accountSlotId: 'main',
      },
    };
    const noneProvider: ProviderConfigV2 = {
      schemaVersion: 2,
      id: 'local-open',
      kind: 'local',
      displayName: 'Local Open',
      models: ['qwen'],
      credentialSource: { kind: 'none' },
    };

    const pKeyInit = initializeConfigRevisionInTx(tx, providerKindDescriptor, {
      key: { scopeKind: 'server', ownerId: 'server', kind: 'provider', instanceId: 'openai-key' },
      origin: 'shipped-defaults',
      document: keyProvider,
      auditEventId: 'aud_pk',
      publishedAt: '2026-12-28T00:00:00.000Z',
      targetGeneration: 'dep_1',
    });
    const pSubInit = initializeConfigRevisionInTx(tx, providerKindDescriptor, {
      key: { scopeKind: 'server', ownerId: 'server', kind: 'provider', instanceId: 'openai-codex' },
      origin: 'shipped-defaults',
      document: subProvider,
      auditEventId: 'aud_ps',
      publishedAt: '2026-12-28T00:00:00.000Z',
      targetGeneration: 'dep_1',
    });
    const pNoneInit = initializeConfigRevisionInTx(tx, providerKindDescriptor, {
      key: { scopeKind: 'server', ownerId: 'server', kind: 'provider', instanceId: 'local-open' },
      origin: 'shipped-defaults',
      document: noneProvider,
      auditEventId: 'aud_pn',
      publishedAt: '2026-12-28T00:00:00.000Z',
      targetGeneration: 'dep_1',
    });

    // 1. Stale deletion withdraws NOTHING!
    const revokeSpy = vi.fn(() => ({ status: 'revoked' as const, needsExternalErasure: true }));
    await expect(
      removeProviderProfileAtomic({
        tx,
        providerId: 'openai-key',
        expectedRevisionId: `sha256:${'f'.repeat(64)}`,
        proposer: ADMIN,
        reason: 'Stale delete',
        decisionId: 'dec_stale_del',
        auditEventId: 'aud_stale_del',
        publishedAt: '2026-12-28T00:01:00.000Z',
        targetGeneration: 'dep_1',
        requestKey: 'req_stale_del',
        vaultHooks: { revokeKeyReferenceInTx: revokeSpy },
        authorizer: ALLOW_ALL,
      })
    ).rejects.toThrow(/Stale Provider revision/i);
    expect(revokeSpy).not.toHaveBeenCalled();

    // 2. Winning key deletion revokes exact key, reports separate lost/unknown external erasure,
    //    and leaves Gateway route authored intact!
    const delKeyRes = await removeProviderProfileAtomic({
      tx,
      providerId: 'openai-key',
      expectedRevisionId: pKeyInit.revisionId,
      proposer: ADMIN,
      reason: 'Retire key provider',
      decisionId: 'dec_del_k',
      auditEventId: 'aud_del_k',
      publishedAt: '2026-12-28T00:02:00.000Z',
      targetGeneration: 'dep_1',
      requestKey: 'req_del_k',
      vaultHooks: {
        revokeKeyReferenceInTx: revokeSpy,
        eraseExternalMaterialAfterCommit: async () => {
          throw new Error('network timeout');
        },
      },
      authorizer: ALLOW_ALL,
    });
    expect(revokeSpy).toHaveBeenCalledTimes(1);
    expect(revokeSpy).toHaveBeenCalledWith({
      secretRef: 'sec_openai_1',
      expectedMaterialVersion: undefined,
    });
    expect(delKeyRes.externalErasure).toEqual({ status: 'unknown', referenceId: 'sec_openai_1' });
    expect(delKeyRes.unavailableDependents).toEqual(['gateway.logicalModels.core.routes.r1']);
    // Gateway route remains authored and untouched!
    expect(
      readConfigHeadInTx(tx, gatewayKindDescriptor, gwKey)?.document?.logicalModels[0]?.routes
    ).toEqual([{ id: 'r1', providerProfileId: 'openai-key', providerModel: 'gpt-5' }]);

    // 3. Subscription and credentialless profile deletions NEVER invoke Vault withdrawal!
    const subRevokeSpy = vi.fn(() => ({ status: 'revoked' as const, needsExternalErasure: false }));
    await removeProviderProfileAtomic({
      tx,
      providerId: 'openai-codex',
      expectedRevisionId: pSubInit.revisionId,
      proposer: ADMIN,
      reason: 'Remove subscription profile',
      decisionId: 'dec_del_sub',
      auditEventId: 'aud_del_sub',
      publishedAt: '2026-12-28T00:03:00.000Z',
      targetGeneration: 'dep_1',
      requestKey: 'req_del_sub',
      vaultHooks: { revokeKeyReferenceInTx: subRevokeSpy },
      authorizer: ALLOW_ALL,
    });
    await removeProviderProfileAtomic({
      tx,
      providerId: 'local-open',
      expectedRevisionId: pNoneInit.revisionId,
      proposer: ADMIN,
      reason: 'Remove credentialless profile',
      decisionId: 'dec_del_none',
      auditEventId: 'aud_del_none',
      publishedAt: '2026-12-28T00:04:00.000Z',
      targetGeneration: 'dep_1',
      requestKey: 'req_del_none',
      vaultHooks: { revokeKeyReferenceInTx: subRevokeSpy },
      authorizer: ALLOW_ALL,
    });
    expect(subRevokeSpy).not.toHaveBeenCalled();
  });

  it('persists Agent base connector selection in config_agent_items, distinguishes absent vs empty vs ordered IDs, reports widening and turn-admission horizon, and fails closed on unmarked stored connector items', () => {
    const tx = makeDb('server');
    const marker = 'openkit.agent-connectors.v1';
    const agentKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'agent',
      instanceId: 'orders-agent',
    };
    const baseAgent = {
      schemaVersion: 2,
      id: 'orders-agent',
      displayName: 'Orders Agent',
      models: { preferredLogicalModelId: 'core', allowedLogicalModelIds: ['core'] },
      runtime: {
        adapter: 'codex',
        kind: 'container',
        binaries: [{ id: 'codex', path: '/usr/local/bin/codex' }],
        image: { kind: 'reference', pullPolicy: 'if-not-present', ref: 'img:1' },
      },
      mcp: [{ id: 'orders' }],
    };

    // 1. No opt-in: connectors absent, 0 connector item rows.
    const rev1 = applyTextConfigChangeInTx({
      tx,
      descriptor: agentKindDescriptor,
      key: agentKey,
      expectedRevisionId: null,
      text: JSON.stringify(baseAgent),
      proposer: ADMIN,
      reason: 'Seed agent without connector opt-in',
      decisionId: 'dec_a1',
      auditEventId: 'aud_a1',
      publishedAt: '2026-12-28T18:45:00.000Z',
      targetGeneration: 'dep_1',
      requestKey: 'req_a1',
      authorizer: ALLOW_ALL,
    });
    const head1 = readConfigHeadInTx(tx, agentKindDescriptor, agentKey);
    expect(head1?.document?.connectors).toBeUndefined();
    expect(head1?.document?.requiredFeatures).toBeUndefined();
    expect(
      tx.all(
        `SELECT item_id FROM config_agent_items WHERE revision_id = ? AND item_kind = 'connector'`,
        rev1.revision.revisionId
      )
    ).toEqual([]);

    // 2. Explicitly empty opt-in: distinct digest from no opt-in, widening + turn-admission horizon.
    const rev2 = applyTextConfigChangeInTx({
      tx,
      descriptor: agentKindDescriptor,
      key: agentKey,
      expectedRevisionId: rev1.revision.revisionId,
      text: JSON.stringify({
        ...baseAgent,
        requiredFeatures: [marker],
        connectors: [],
      }),
      proposer: ADMIN,
      reason: 'Opt in to explicit empty Server connector selection',
      decisionId: 'dec_a2',
      auditEventId: 'aud_a2',
      publishedAt: '2026-12-28T18:46:00.000Z',
      targetGeneration: 'dep_1',
      requestKey: 'req_a2',
      authorizer: ALLOW_ALL,
    });
    expect(rev2.revision.documentDigest).not.toBe(rev1.revision.documentDigest);
    expect(rev2.diff.changedPaths).toEqual(
      expect.arrayContaining(['requiredFeatures', 'connectors'])
    );
    expect(rev2.diff.widening).toBe(true);
    expect(rev2.diff.horizons).toContainEqual({
      fieldPath: 'connectors',
      horizon: 'turn-admission',
    });
    const head2 = readConfigHeadInTx(tx, agentKindDescriptor, agentKey);
    expect(head2?.document?.requiredFeatures).toEqual([marker]);
    expect(head2?.document?.connectors).toEqual([]);

    // 3. Complete ordered distinct selection: stored in config_agent_items keeping order and MCP separate.
    const rev3 = applyTextConfigChangeInTx({
      tx,
      descriptor: agentKindDescriptor,
      key: agentKey,
      expectedRevisionId: rev2.revision.revisionId,
      text: JSON.stringify({
        ...baseAgent,
        requiredFeatures: [marker],
        connectors: ['issues', 'orders'],
      }),
      proposer: ADMIN,
      reason: 'Select ordered Server connectors',
      decisionId: 'dec_a3',
      auditEventId: 'aud_a3',
      publishedAt: '2026-12-28T18:47:00.000Z',
      targetGeneration: 'dep_1',
      requestKey: 'req_a3',
      authorizer: ALLOW_ALL,
    });
    expect(rev3.diff.changedPaths).toEqual(['connectors']);
    expect(rev3.diff.widening).toBe(true);
    expect(rev3.diff.horizons).toContainEqual({
      fieldPath: 'connectors',
      horizon: 'turn-admission',
    });
    expect(
      tx.all<{ ordinal: number; item_id: string }>(
        `SELECT ordinal, item_id FROM config_agent_items
         WHERE revision_id = ? AND item_kind = 'connector' ORDER BY ordinal ASC`,
        rev3.revision.revisionId
      )
    ).toEqual([
      { ordinal: 0, item_id: 'issues' },
      { ordinal: 1, item_id: 'orders' },
    ]);
    const head3 = readConfigHeadInTx(tx, agentKindDescriptor, agentKey);
    expect(head3?.document?.connectors).toEqual(['issues', 'orders']);
    expect(head3?.document?.mcp).toEqual([{ id: 'orders' }]);

    // 4. Tamper control: stray connector item row on an unmarked revision fails closed recovery_required.
    tx.run(
      `INSERT INTO config_agent_items (
         scope_kind, owner_id, kind, instance_id, revision_id, item_kind, ordinal, item_id, detail_json
       ) VALUES ('server', 'server', 'agent', 'orders-agent', ?, 'connector', 0, 'orders', NULL)`,
      rev1.revision.revisionId
    );
    expect(() => agentKindDescriptor.readBodyInTx(tx, agentKey, rev1.revision.revisionId)).toThrow(
      /without required feature openkit\.agent-connectors\.v1/i
    );
  });
});
