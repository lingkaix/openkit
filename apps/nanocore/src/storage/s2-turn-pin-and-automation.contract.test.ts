// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  AgentConfigV2Schema,
  type ConfigEntityKey,
  GatewayConfigSchema,
  ProviderConfigV2Schema,
  WorkspaceSettingsConfigV2Schema,
} from '@openkit/config-schema';
import { allocateEntityId, writeRetainedV1 } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  agentKindDescriptor,
  gatewayKindDescriptor,
  providerKindDescriptor,
  serverRuntimeKindDescriptor,
  workspaceDataSourcesKindDescriptor,
  workspaceSettingsKindDescriptor,
} from '../config/config-kind-descriptors.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import {
  initializeConfigRevisionInTx,
  publishConfigRevisionInTx,
} from '../config/config-spine-sql.js';
import {
  type PinnedTurnConfigReader,
  readPinnedTurnConfigOffMain,
  resolvePinnedTurnConfigRevisions,
} from '../config/config-turn-continuity.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { StoredWorkspaceV1Schema } from '../history/retained-work-metadata-v1.js';
import { getTurnMetadata, workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn } from '../history/work-history-writes.js';
import { OperationError } from '../operation-error.js';
import {
  type AutomationSelectionOutcome,
  publishAutomationOccurrence,
} from '../runtime/automation-admission.js';
import { AutomationStore, type UserStorageCaller } from '../runtime/automation-store.js';
import { findSchedulerAdmissionForOccurrenceOffMain } from '../runtime/scheduler-storage-ops.js';
import { configStorageOperations } from '../storage-operations/config.js';
import { openRuntimeConfig } from '../test-support/runtime-config.js';
import { pinTurnConfigRefs } from '../turns/turn-admission.js';
import { ControlStoreBusyError } from './control-store-config.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import type { CoreDb } from './db.js';
import { coreDbPath, userDbPath, workspaceGenerationPath } from './fs-layout.js';
import { applyNativeScopeMigrations } from './migrate.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { StorageOperationRefusalError } from './storage-operation-refusal.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';
import { workspaceTarget } from './workspace-target.js';

// S2 §§4.7–4.8, 5.5; A-POL-75; Wave 2 Runner Findings 2 & 3.
// Proves off-Main pinned Turn lookup by (key, revisionId, documentDigest) with no silent
// substitution and explicit withdrawal/integrity refusals, plus Automation reservation->publication
// single-proved-selection preservation and mismatch refusal across restart.

const fixtures: StorageFixture[] = [];
const extraRoots: string[] = [];

afterEach(async () => {
  while (fixtures.length > 0) {
    await fixtures.pop()!.close();
  }
  await shutdownAllCoreStorageClients();
  while (extraRoots.length > 0) {
    rmSync(extraRoots.pop()!, { recursive: true, force: true });
  }
});

function wrapDbSql(db: Database.Database): ConfigSqlHandle {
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

function makeAgentDoc(id: string, displayName: string, imageRef: string) {
  return agentKindDescriptor.parseDocument(
    AgentConfigV2Schema.parse({
      schemaVersion: 2,
      id,
      displayName,
      models: {
        preferredLogicalModelId: 'fast',
        allowedLogicalModelIds: ['fast'],
      },
      runtime: {
        adapter: 'codex',
        kind: 'codex',
        binaries: [
          { id: 'openkit-worker-shim', path: '/usr/local/bin/openkit-worker-shim' },
          { id: 'node', path: '/usr/local/bin/node' },
        ],
        image: {
          kind: 'reference',
          ref: imageRef,
          pullPolicy: 'if-not-present',
        },
      },
      skills: [],
      mcp: [],
      workspace: { root: '.' },
    }),
    { scopeKind: 'server', ownerId: 'server', kind: 'agent', instanceId: id }
  ).document;
}

describe('Wave 2 Runner Finding 2: off-Main pinned Turn config lookup by (key, revisionId, documentDigest)', () => {
  it('resolves Turn 1 at pinned revision A after edit to B and restart, serves B to later Turn 2, and blocks missing, tampered, or withdrawn references without substituting current settings', async () => {
    const adminId = allocateEntityId('usr');
    const fixture = createStorageFixture([adminId]);
    fixtures.push(fixture);
    const { dataRoot, workspaceId } = fixture;

    const coreSql = wrapDbSql(fixture.core);
    const wsSql = wrapDbSql(fixture.workspace);
    const wsRow = StoredWorkspaceV1Schema.parse(
      writeRetainedV1({
        id: workspaceId,
        kind: 'general',
        name: 'Pinned Turn WS',
        createdAt: '2026-12-28T11:00:00.000Z',
        updatedAt: '2026-12-28T11:00:00.000Z',
      })
    );
    fixture.workspace
      .prepare(`UPDATE control_workspaces SET record_json = ? WHERE id = ?`)
      .run(JSON.stringify(wsRow), workspaceId);
    const historyScope = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
    const seedTurnRow = async (turnId: string) => {
      const threadId = allocateEntityId('th');
      await createThread(historyScope, {
        id: threadId,
        owner: { kind: 'workspace', workspaceId },
        name: `Pin Thread ${turnId}`,
        preview: 'Pin Thread',
        status: 'active',
        entryPath: 'conversation',
        threadSource: 'conversation',
        visibility: 'workspace',
        createdAt: '2026-12-28T11:00:00.000Z',
        updatedAt: '2026-12-28T11:00:00.000Z',
      });
      await createTurn(historyScope, {
        turn: {
          id: turnId,
          owner: { kind: 'workspace', workspaceId },
          threadId,
          triggerActor: { kind: 'user', id: adminId },
          error: null,
          agentId: 'worker-codex',
          agentProfileId: null,
          configVersion: null,
          startedAt: null,
          completedAt: null,
          durationMs: null,
        },
        preview: 'Queued turn',
      });
    };
    const agentKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'agent',
      instanceId: 'worker-codex',
    };
    const providerKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'openai',
    };
    const gatewayKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'gateway',
      instanceId: 'default',
    };
    const wsSettingsKey: ConfigEntityKey = {
      scopeKind: 'workspace',
      ownerId: workspaceId,
      kind: 'workspace.settings',
      instanceId: 'default',
    };

    const agentRevA = initializeConfigRevisionInTx(coreSql, agentKindDescriptor, {
      key: agentKey,
      origin: 'shipped-defaults',
      document: makeAgentDoc(
        'worker-codex',
        'Codex Rev A',
        'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
      ),
      auditEventId: allocateEntityId('aud'),
      publishedAt: '2026-12-28T11:00:00.000Z',
      targetGeneration: '1',
    });
    const providerRevA = initializeConfigRevisionInTx(coreSql, providerKindDescriptor, {
      key: providerKey,
      origin: 'shipped-defaults',
      document: providerKindDescriptor.parseDocument(
        ProviderConfigV2Schema.parse({
          schemaVersion: 2,
          id: 'openai',
          kind: 'direct',
          vendor: 'openai',
          displayName: 'OpenAI Rev A',
          baseUrl: 'https://api.openai.example/v1',
          models: ['gpt-5'],
          credentialSource: { kind: 'vault-key', secretRef: 'vault:openai-a' },
        }),
        providerKey
      ).document,
      auditEventId: allocateEntityId('aud'),
      publishedAt: '2026-12-28T11:00:00.000Z',
      targetGeneration: '1',
    });
    const gatewayRevA = initializeConfigRevisionInTx(coreSql, gatewayKindDescriptor, {
      key: gatewayKey,
      origin: 'shipped-defaults',
      document: gatewayKindDescriptor.parseDocument(
        GatewayConfigSchema.parse({
          schemaVersion: 1,
          requiredFeatures: ['gateway.routing.v1'],
          enabled: true,
          logicalModels: [
            {
              id: 'fast',
              displayName: 'Fast',
              contextManagement: [{ type: 'compaction', compactThreshold: 64000 }],
              routes: [{ id: 'r1', providerProfileId: 'openai', providerModel: 'gpt-5' }],
            },
          ],
        }),
        gatewayKey
      ).document,
      auditEventId: allocateEntityId('aud'),
      publishedAt: '2026-12-28T11:00:00.000Z',
      targetGeneration: '1',
    });
    const wsRevA = initializeConfigRevisionInTx(wsSql, workspaceSettingsKindDescriptor, {
      key: wsSettingsKey,
      origin: 'shipped-defaults',
      document: workspaceSettingsKindDescriptor.parseDocument(
        WorkspaceSettingsConfigV2Schema.parse({
          schemaVersion: 2,
          defaultAgentId: 'worker-codex',
          agents: [],
          internalRoles: [],
          roots: [],
        }),
        wsSettingsKey
      ).document,
      auditEventId: allocateEntityId('aud'),
      publishedAt: '2026-12-28T11:00:00.000Z',
      targetGeneration: '1',
    });

    // 1. Queue Turn 1 under revision A.
    const turn1Id = allocateEntityId('tu');
    await seedTurnRow(turn1Id);
    await pinTurnConfigRefs(dataRoot, workspaceId, turn1Id, [
      {
        key: agentKey,
        revisionId: agentRevA.revisionId,
        documentDigest: agentRevA.documentDigest,
      },
      {
        key: providerKey,
        revisionId: providerRevA.revisionId,
        documentDigest: providerRevA.documentDigest,
      },
      {
        key: gatewayKey,
        revisionId: gatewayRevA.revisionId,
        documentDigest: gatewayRevA.documentDigest,
      },
      {
        key: wsSettingsKey,
        revisionId: wsRevA.revisionId,
        documentDigest: wsRevA.documentDigest,
      },
    ]);

    // 2. Edit Agent to revision B and simulate restart into a fresh RuntimeConfigManager.
    const agentRevB = publishConfigRevisionInTx(coreSql, agentKindDescriptor, {
      key: agentKey,
      expectedReadSet: {
        expectedRevision: agentRevA.revisionId,
        targetGeneration: '1',
        dependencies: [],
      },
      resolvedDependencies: [],
      document: makeAgentDoc(
        'worker-codex',
        'Codex Rev B',
        'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
      ),
      proposer: { kind: 'user', id: adminId },
      reason: 'Upgrade agent to rev B',
      recordDecision: () => ({
        decisionId: allocateEntityId('pd'),
        auditEventId: allocateEntityId('aud'),
      }),
      publishedAt: '2026-12-28T11:05:00.000Z',
      targetGeneration: '1',
      requestKey: 'req_agent_rev_b',
      inputHash: `sha256:${'b'.repeat(64)}`,
    }).revision;

    const restarted = await openRuntimeConfig({ dataRoot, mode: 'local' });
    expect(
      restarted.current().agentManifests.find((a) => a.id === 'worker-codex')?.displayName
    ).toBe('Codex Rev B');

    // 3. Resolving queued Turn 1 after restart returns rev A onto an isolated overlay without
    // mutating live RuntimeConfig (which stays at rev B).
    const resolved1 = await readPinnedTurnConfigOffMain({
      dataRoot,
      workspaceId,
      turnId: turn1Id,
    });
    expect(resolved1.kind).toBe('resolved');
    if (resolved1.kind !== 'resolved') throw new Error('expected resolved');
    const overlay1 = createRuntimeConfigManager({
      dataRoot,
      initialSnapshot: restarted.current(),
      s2ConfigActive: true,
    });
    resolved1.applyTo(overlay1);
    const agentForTurn1 = overlay1.current().agentManifests.find((a) => a.id === 'worker-codex');
    expect(agentForTurn1?.displayName).toBe('Codex Rev A');
    expect(agentForTurn1?.runtime.image).toEqual({
      kind: 'reference',
      ref: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      pullPolicy: 'if-not-present',
    });
    expect(
      restarted.current().agentManifests.find((a) => a.id === 'worker-codex')?.displayName
    ).toBe('Codex Rev B');

    // 4. Later Turn 2 pinned after the edit sees rev B.
    const turn2Id = allocateEntityId('tu');
    await seedTurnRow(turn2Id);
    await pinTurnConfigRefs(dataRoot, workspaceId, turn2Id, [
      {
        key: agentKey,
        revisionId: agentRevB.revisionId,
        documentDigest: agentRevB.documentDigest,
      },
      {
        key: providerKey,
        revisionId: providerRevA.revisionId,
        documentDigest: providerRevA.documentDigest,
      },
    ]);
    const resolved2 = await readPinnedTurnConfigOffMain({
      dataRoot,
      workspaceId,
      turnId: turn2Id,
    });
    expect(resolved2.kind).toBe('resolved');
    if (resolved2.kind !== 'resolved') throw new Error('expected resolved');
    const overlay2 = createRuntimeConfigManager({
      dataRoot,
      initialSnapshot: restarted.current(),
      s2ConfigActive: true,
    });
    resolved2.applyTo(overlay2);
    expect(
      overlay2.current().agentManifests.find((a) => a.id === 'worker-codex')?.displayName
    ).toBe('Codex Rev B');

    // 5. Missing pinned revision -> BLOCKS explicitly (NEVER substitutes current rev B!).
    const missingTurnId = allocateEntityId('tu');
    await seedTurnRow(missingTurnId);
    await pinTurnConfigRefs(dataRoot, workspaceId, missingTurnId, [
      {
        key: agentKey,
        revisionId: `sha256:${'9'.repeat(64)}`,
        documentDigest: `sha256:${'8'.repeat(64)}`,
      },
    ]);
    const missingResult = await readPinnedTurnConfigOffMain({
      dataRoot,
      workspaceId,
      turnId: missingTurnId,
    });
    expect(missingResult).toMatchObject({
      kind: 'blocked',
      code: 'turn_config_ref_missing',
    });

    // 6. Tampered/mismatched documentDigest -> BLOCKS explicitly.
    const tamperedTurnId = allocateEntityId('tu');
    await seedTurnRow(tamperedTurnId);
    await pinTurnConfigRefs(dataRoot, workspaceId, tamperedTurnId, [
      {
        key: agentKey,
        revisionId: agentRevA.revisionId,
        documentDigest: `sha256:${'f'.repeat(64)}`,
      },
    ]);
    const tamperedResult = await readPinnedTurnConfigOffMain({
      dataRoot,
      workspaceId,
      turnId: tamperedTurnId,
    });
    expect(tamperedResult).toMatchObject({
      kind: 'blocked',
      code: 'turn_config_ref_integrity_mismatch',
    });

    // 7. Withdrawn Agent (removed at head) -> BLOCKS queued Turn 1 with explicit safety refusal!
    publishConfigRevisionInTx(coreSql, agentKindDescriptor, {
      key: agentKey,
      expectedReadSet: {
        expectedRevision: agentRevB.revisionId,
        targetGeneration: '1',
        dependencies: [],
      },
      resolvedDependencies: [],
      document: null,
      remove: true,
      proposer: { kind: 'user', id: adminId },
      reason: 'Withdraw worker-codex agent',
      recordDecision: () => ({
        decisionId: allocateEntityId('pd'),
        auditEventId: allocateEntityId('aud'),
      }),
      publishedAt: '2026-12-28T11:10:00.000Z',
      targetGeneration: '1',
      requestKey: 'req_agent_remove',
      inputHash: `sha256:${'c'.repeat(64)}`,
    });
    const withdrawnResult = await readPinnedTurnConfigOffMain({
      dataRoot,
      workspaceId,
      turnId: turn1Id,
    });
    expect(withdrawnResult).toMatchObject({
      kind: 'blocked',
      code: 'turn_config_ref_withdrawn',
    });

    // 8. Unpinned Turn returns kind='unpinned', and transient >=500 read faults propagate for retry.
    const unpinnedResult = await readPinnedTurnConfigOffMain({
      dataRoot,
      workspaceId,
      turnId: allocateEntityId('tu'),
    });
    expect(unpinnedResult).toEqual({ kind: 'unpinned', refs: [] });

    const transientReader: PinnedTurnConfigReader = {
      readTurnConfigRefs: async () => [
        {
          key: agentKey,
          revisionId: agentRevA.revisionId,
          documentDigest: agentRevA.documentDigest,
        },
      ],
      readConfigRevision: async () => {
        throw new OperationError('storage_busy', 'Transient storage timeout.', 503);
      },
    };
    await expect(
      resolvePinnedTurnConfigRevisions({
        workspaceId,
        turnId: turn1Id,
        reader: transientReader,
      })
    ).rejects.toMatchObject({ status: 503, code: 'storage_busy' });

    // 9. e28a0265 Finding 1: real statusless ControlStoreWorkerError('busy'|'unavailable'),
    // ControlStoreBusyError, and aborted reads through the real client ALL rethrow (never blocked),
    // while typed <500 refusals return kind='blocked' with turn_config_ref_unreadable.
    for (const err of [
      new ControlStoreWorkerError('busy', 'not-committed'),
      new ControlStoreWorkerError('unavailable', 'not-committed'),
      new ControlStoreBusyError(),
    ]) {
      await expect(
        resolvePinnedTurnConfigRevisions({
          workspaceId,
          turnId: turn1Id,
          reader: {
            readTurnConfigRefs: async () => [
              {
                key: agentKey,
                revisionId: agentRevA.revisionId,
                documentDigest: agentRevA.documentDigest,
              },
            ],
            readConfigRevision: async () => {
              throw err;
            },
          },
        })
      ).rejects.toBe(err);
    }

    const abortController = new AbortController();
    abortController.abort(new Error('caller_cancelled'));
    await expect(
      readPinnedTurnConfigOffMain({
        dataRoot,
        workspaceId,
        turnId: turn1Id,
        signal: abortController.signal,
      })
    ).rejects.toThrow(/caller_cancelled|aborted/i);

    const typedRefusal = await resolvePinnedTurnConfigRevisions({
      workspaceId,
      turnId: turn1Id,
      reader: {
        readTurnConfigRefs: async () => [
          {
            key: agentKey,
            revisionId: agentRevA.revisionId,
            documentDigest: agentRevA.documentDigest,
          },
        ],
        readConfigRevision: async () => {
          throw new StorageOperationRefusalError('forbidden');
        },
      },
    });
    expect(typedRefusal).toMatchObject({
      kind: 'blocked',
      code: 'turn_config_ref_unreadable',
    });
  });

  it('projects pinned workspace.data-sources A and clears absent workspace.settings and server.runtime fields on the overlay while leaving live ambient B unchanged (e28a0265 Finding 2)', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 's2-pin-overlay-ds-'));
    extraRoots.push(dataRoot);
    const workspaceId = allocateEntityId('ws');
    const userId = allocateEntityId('usr');
    const threadId = allocateEntityId('th');
    const turnId = allocateEntityId('tu');

    const cPath = coreDbPath(dataRoot);
    mkdirSync(dirname(cPath), { recursive: true });
    const core = new Database(cPath);
    applyNativeScopeMigrations(core, 'core');
    core
      .prepare(`INSERT INTO users (id, display_name, email, status) VALUES (?, ?, ?, 'active')`)
      .run(userId, 'Owner', `${userId}@example.invalid`);
    core
      .prepare(
        `INSERT INTO workspace_registry
           (workspace_id, owner_user_id, status, lifecycle_state, active_db_generation, revision, created_at, updated_at)
         VALUES (?, ?, 'active', 'active', 1, 1, '2026-12-28T00:00:00.000Z', '2026-12-28T00:00:00.000Z')`
      )
      .run(workspaceId, userId);

    const serverRuntimeKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'server.runtime' as const,
      instanceId: 'default',
    };
    const coreSql = wrapDbSql(core);
    const srRevA = initializeConfigRevisionInTx(coreSql, serverRuntimeKindDescriptor, {
      key: serverRuntimeKey,
      origin: 'admitted-import',
      document: serverRuntimeKindDescriptor.parseDocument({ schemaVersion: 1 }, serverRuntimeKey)
        .document,
      auditEventId: allocateEntityId('aud'),
      publishedAt: '2026-12-28T00:00:00.000Z',
      targetGeneration: 'dep_0195f000-0000-7000-8000-000000000002',
    });
    const srRevB = publishConfigRevisionInTx(coreSql, serverRuntimeKindDescriptor, {
      key: serverRuntimeKey,
      expectedReadSet: {
        expectedRevision: srRevA.revisionId,
        targetGeneration: 'dep_0195f000-0000-7000-8000-000000000002',
        dependencies: [],
      },
      resolvedDependencies: [],
      document: serverRuntimeKindDescriptor.parseDocument(
        {
          schemaVersion: 1,
          defaults: { defaultAgentId: 'agent-b' },
          knowledgeMounts: [
            {
              name: 'kb-b',
              backend: 'local',
              root: 'knowledge/main',
              default: true,
              knowledgeBaseId: allocateEntityId('kb'),
            },
          ],
        },
        serverRuntimeKey
      ).document,
      proposer: { kind: 'user', id: userId },
      reason: 'publish server.runtime B with defaults and knowledgeMounts',
      requestKey: `req_sr_b_${randomUUID()}`,
      inputHash: `sha256:${'1'.repeat(64)}`,
      recordDecision: () => ({
        decisionId: allocateEntityId('pd'),
        auditEventId: allocateEntityId('aud'),
      }),
      publishedAt: '2026-12-28T00:05:00.000Z',
      targetGeneration: 'dep_0195f000-0000-7000-8000-000000000002',
    }).revision;
    core.close();

    const wsPath = workspaceGenerationPath(
      join(dataRoot, 'workspaces', workspaceId),
      workspaceId,
      1
    );
    mkdirSync(dirname(wsPath), { recursive: true });
    const ws = new Database(wsPath);
    applyNativeScopeMigrations(ws, 'workspace');
    ws.prepare(
      `INSERT INTO control_workspaces (id, schema_version, revision, record_json) VALUES (?, 1, 1, '{"kind":"shared"}')`
    ).run(workspaceId);
    ws.prepare(
      `INSERT INTO workspace_members (workspace_id, user_id, status, joined_at, revision, created_at, updated_at)
       VALUES (?, ?, 'active', '2026-12-28T00:00:00.000Z', 1, '2026-12-28T00:00:00.000Z', '2026-12-28T00:00:00.000Z')`
    ).run(workspaceId, userId);

    const wsSettingsKey = {
      scopeKind: 'workspace' as const,
      ownerId: workspaceId,
      kind: 'workspace.settings' as const,
      instanceId: 'default',
    };
    const wsDataSourcesKey = {
      scopeKind: 'workspace' as const,
      ownerId: workspaceId,
      kind: 'workspace.data-sources' as const,
      instanceId: 'default',
    };
    const wsSql = wrapDbSql(ws);
    const settingsRevA = initializeConfigRevisionInTx(wsSql, workspaceSettingsKindDescriptor, {
      key: wsSettingsKey,
      origin: 'admitted-import',
      document: workspaceSettingsKindDescriptor.parseDocument({ schemaVersion: 2 }, wsSettingsKey)
        .document,
      auditEventId: allocateEntityId('aud'),
      publishedAt: '2026-12-28T00:00:00.000Z',
      targetGeneration: '1',
    });
    const settingsRevB = publishConfigRevisionInTx(wsSql, workspaceSettingsKindDescriptor, {
      key: wsSettingsKey,
      expectedReadSet: {
        expectedRevision: settingsRevA.revisionId,
        targetGeneration: '1',
        dependencies: [],
      },
      resolvedDependencies: [],
      document: workspaceSettingsKindDescriptor.parseDocument(
        {
          schemaVersion: 2,
          defaultAgentId: 'agent-b',
          knowledgeMounts: [
            {
              name: 'ws-kb-b',
              backend: 'local',
              root: 'knowledge/ws',
              default: true,
              knowledgeBaseId: allocateEntityId('kb'),
            },
          ],
        },
        wsSettingsKey
      ).document,
      proposer: { kind: 'user', id: userId },
      reason: 'publish workspace.settings B with defaultAgentId and knowledgeMounts',
      requestKey: `req_ws_b_${randomUUID()}`,
      inputHash: `sha256:${'2'.repeat(64)}`,
      recordDecision: () => ({
        decisionId: allocateEntityId('pd'),
        auditEventId: allocateEntityId('aud'),
      }),
      publishedAt: '2026-12-28T00:05:00.000Z',
      targetGeneration: '1',
    }).revision;

    const dsRevA = initializeConfigRevisionInTx(wsSql, workspaceDataSourcesKindDescriptor, {
      key: wsDataSourcesKey,
      origin: 'admitted-import',
      document: workspaceDataSourcesKindDescriptor.parseDocument(
        {
          schemaVersion: 2,
          sources: [
            {
              id: 'repo-a',
              kind: 'git',
              displayName: 'Repo A',
              locator: {
                kind: 'git',
                url: 'https://example.invalid/org/repo-a.git',
                commit: 'a'.repeat(40),
              },
              access: 'read-only',
              sensitivity: 'public',
              allowedSlotKinds: ['worktree'],
              status: 'active',
            },
          ],
        },
        wsDataSourcesKey
      ).document,
      auditEventId: allocateEntityId('aud'),
      publishedAt: '2026-12-28T00:00:00.000Z',
      targetGeneration: '1',
    });
    const dsRevB = publishConfigRevisionInTx(wsSql, workspaceDataSourcesKindDescriptor, {
      key: wsDataSourcesKey,
      expectedReadSet: {
        expectedRevision: dsRevA.revisionId,
        targetGeneration: '1',
        dependencies: [],
      },
      resolvedDependencies: [],
      document: workspaceDataSourcesKindDescriptor.parseDocument(
        {
          schemaVersion: 2,
          sources: [
            {
              id: 'repo-b',
              kind: 'git',
              displayName: 'Repo B',
              locator: {
                kind: 'git',
                url: 'https://example.invalid/org/repo-b.git',
                commit: 'b'.repeat(40),
              },
              access: 'read-only',
              sensitivity: 'public',
              allowedSlotKinds: ['worktree'],
              status: 'active',
            },
          ],
        },
        wsDataSourcesKey
      ).document,
      proposer: { kind: 'user', id: userId },
      reason: 'publish workspace.data-sources B',
      requestKey: `req_ds_b_${randomUUID()}`,
      inputHash: `sha256:${'3'.repeat(64)}`,
      recordDecision: () => ({
        decisionId: allocateEntityId('pd'),
        auditEventId: allocateEntityId('aud'),
      }),
      publishedAt: '2026-12-28T00:05:00.000Z',
      targetGeneration: '1',
    }).revision;

    ws.close();

    const historyScope = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
    await createThread(historyScope, {
      id: threadId,
      owner: { kind: 'workspace', workspaceId },
      name: `Pin Overlay Thread ${turnId}`,
      preview: 'Pin Overlay Thread',
      status: 'active',
      entryPath: 'conversation',
      threadSource: 'conversation',
      visibility: 'workspace',
      createdAt: '2026-12-28T00:01:00.000Z',
      updatedAt: '2026-12-28T00:01:00.000Z',
    });
    await createTurn(historyScope, {
      turn: {
        id: turnId,
        owner: { kind: 'workspace', workspaceId },
        threadId,
        triggerActor: { kind: 'user', id: userId },
        error: null,
        agentId: 'agent-a',
        agentProfileId: null,
        configVersion: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Queued turn under A',
    });
    await pinTurnConfigRefs(dataRoot, workspaceId, turnId, [
      {
        key: serverRuntimeKey,
        revisionId: srRevA.revisionId,
        documentDigest: srRevA.documentDigest,
      },
      {
        key: wsSettingsKey,
        revisionId: settingsRevA.revisionId,
        documentDigest: settingsRevA.documentDigest,
      },
      {
        key: wsDataSourcesKey,
        revisionId: dsRevA.revisionId,
        documentDigest: dsRevA.documentDigest,
      },
    ]);

    // Live ambient RuntimeConfig holds B for all three kinds.
    const liveManager = await openRuntimeConfig({ dataRoot, mode: 'local', hydrate: false });
    liveManager.publishCommittedConfigRevision(serverRuntimeKey, srRevB.document, false, {
      revisionId: srRevB.revisionId,
      documentDigest: srRevB.documentDigest,
    });
    liveManager.publishCommittedConfigRevision(wsSettingsKey, settingsRevB.document, false, {
      revisionId: settingsRevB.revisionId,
      documentDigest: settingsRevB.documentDigest,
      workspaceName: 'Pinned Overlay Team WS',
    });
    liveManager.publishCommittedConfigRevision(wsDataSourcesKey, dsRevB.document, false, {
      revisionId: dsRevB.revisionId,
      documentDigest: dsRevB.documentDigest,
    });

    const liveBefore = liveManager.current();
    expect(liveBefore.openKitConfig.defaults?.defaultAgentId).toBe('agent-b');
    expect(liveBefore.openKitConfig.knowledgeMounts).toHaveLength(1);
    expect(
      liveBefore.workspaceConfigs.find((entry) => entry.workspaceId === workspaceId)?.config
        .workspace.defaultAgentId
    ).toBe('agent-b');
    expect(
      liveBefore.workspaceConfigs.find((entry) => entry.workspaceId === workspaceId)?.config
        .workspace.knowledgeMounts
    ).toHaveLength(1);
    expect(
      liveBefore.workspaceDataSourceCatalogs
        .find((entry) => entry.workspaceId === workspaceId)
        ?.catalog.sources.map((s) => s.id)
    ).toEqual(['repo-b']);

    // Resolve pinned A off-Main and apply to an isolated overlay starting from ambient B.
    const resolved = await readPinnedTurnConfigOffMain({
      dataRoot,
      workspaceId,
      turnId,
    });
    expect(resolved.kind).toBe('resolved');
    if (resolved.kind !== 'resolved') throw new Error('Expected resolved pinned Turn config');

    const overlay = createRuntimeConfigManager({
      dataRoot,
      initialSnapshot: liveBefore,
      s2ConfigActive: true,
    });
    resolved.applyTo(overlay);
    const overlaySnapshot = overlay.current();

    // Overlay has exact data sources A, cleared absent defaults & knowledgeMounts, and rev A refs.
    expect(
      overlaySnapshot.workspaceDataSourceCatalogs
        .find((entry) => entry.workspaceId === workspaceId)
        ?.catalog.sources.map((s) => s.id)
    ).toEqual(['repo-a']);
    const overlayWs = overlaySnapshot.workspaceConfigs.find(
      (entry) => entry.workspaceId === workspaceId
    )?.config.workspace;
    expect(overlayWs?.name).toBe('Pinned Overlay Team WS');
    expect(overlayWs?.defaultAgentId).toBeUndefined();
    expect(overlayWs?.knowledgeMounts).toBeUndefined();
    expect(overlaySnapshot.openKitConfig.defaults).toBeUndefined();
    expect(overlaySnapshot.openKitConfig.knowledgeMounts).toBeUndefined();
    expect(
      overlaySnapshot.committedConfigRefs.get(
        `workspace:${workspaceId}:workspace.data-sources:default`
      )?.revisionId
    ).toBe(dsRevA.revisionId);

    // Ambient live B remains completely untouched!
    const liveAfter = liveManager.current();
    expect(liveAfter.openKitConfig.defaults?.defaultAgentId).toBe('agent-b');
    expect(liveAfter.openKitConfig.knowledgeMounts).toHaveLength(1);
    expect(
      liveAfter.workspaceConfigs.find((entry) => entry.workspaceId === workspaceId)?.config
        .workspace.defaultAgentId
    ).toBe('agent-b');
    expect(
      liveAfter.workspaceDataSourceCatalogs
        .find((entry) => entry.workspaceId === workspaceId)
        ?.catalog.sources.map((s) => s.id)
    ).toEqual(['repo-b']);
  });
});

describe('Wave 2 Runner Finding 3: Automation reservation->publication single-proved-selection across restart', () => {
  function createAutomationTestRoot() {
    const dataRoot = mkdtempSync(join(tmpdir(), 's2-auto-pin-'));
    extraRoots.push(dataRoot);
    const workspaceId = allocateEntityId('ws');
    const userId = allocateEntityId('usr');
    const threadId = allocateEntityId('th');

    const cPath = coreDbPath(dataRoot);
    mkdirSync(dirname(cPath), { recursive: true });
    const core = new Database(cPath);
    applyNativeScopeMigrations(core, 'core');
    core
      .prepare(`INSERT INTO users (id, display_name, email, status) VALUES (?, ?, ?, 'active')`)
      .run(userId, 'Member', `${userId}@example.invalid`);
    core
      .prepare(
        `INSERT INTO workspace_registry
           (workspace_id, owner_user_id, status, lifecycle_state, active_db_generation, revision, created_at, updated_at)
         VALUES (?, ?, 'active', 'active', 1, 1, '2026-12-28T00:00:00.000Z', '2026-12-28T00:00:00.000Z')`
      )
      .run(workspaceId, userId);
    core.close();

    const wsPath = workspaceGenerationPath(
      join(dataRoot, 'workspaces', workspaceId),
      workspaceId,
      1
    );
    mkdirSync(dirname(wsPath), { recursive: true });
    const ws = new Database(wsPath);
    applyNativeScopeMigrations(ws, 'workspace');
    ws.prepare(
      `INSERT INTO control_workspaces (id, schema_version, revision, record_json) VALUES (?, 1, 1, '{"kind":"shared"}')`
    ).run(workspaceId);
    ws.prepare(
      `INSERT INTO workspace_members (workspace_id, user_id, status, joined_at, revision, created_at, updated_at)
       VALUES (?, ?, 'active', '2026-12-28T00:00:00.000Z', 1, '2026-12-28T00:00:00.000Z', '2026-12-28T00:00:00.000Z')`
    ).run(workspaceId, userId);
    ws.close();

    const uPath = userDbPath(dataRoot, userId);
    mkdirSync(dirname(uPath), { recursive: true });
    const udb = new Database(uPath);
    applyNativeScopeMigrations(udb, 'user');
    udb.close();

    const memberCaller: UserStorageCaller = {
      kind: 'user',
      userId,
      isDeploymentAdministrator: false,
      closed: EMPTY_CLOSED_THREADS,
    };
    return {
      dataRoot,
      workspaceId,
      userId,
      threadId,
      coreDb: { dataRoot } as CoreDb,
      memberAuth: { caller: memberCaller },
    };
  }

  it('preserves reserved Agent A, profile, capture coverage, and configRefs on resume after default Agent switches A -> B, and stops closed on mismatch', async () => {
    const root = createAutomationTestRoot();
    const { dataRoot, workspaceId, threadId, coreDb, memberAuth } = root;
    await createThread(workspaceHistory(dataRoot, workspaceId, CORE_CALLER), {
      id: threadId,
      owner: { kind: 'workspace', workspaceId },
      name: 'Automation Thread',
      preview: 'Default agent thread',
      status: 'active',
      entryPath: 'conversation',
      threadSource: 'conversation',
      visibility: 'workspace',
      createdAt: '2026-12-28T00:00:00.000Z',
      updatedAt: '2026-12-28T00:00:00.000Z',
    });

    const store = new AutomationStore(coreDb, () => '2026-12-28T01:00:00.000Z');
    const created = await store.createAutomation(memberAuth, {
      workspaceId,
      name: 'Default-agent schedule',
      threadId,
      intervalSeconds: 300,
      prompt: 'Run default agent check.',
    });
    await store.updateAutomation(memberAuth, workspaceId, created.id, {
      expectedRevision: 1,
      status: 'active',
      scheduledAt: '2026-12-28T01:00:00.000Z',
    });

    const candidates = await store.collectScanCandidates('2026-12-28T01:05:00.000Z');
    const occ1 = candidates[0]!;
    expect(occ1.snapshot.agentId).toBeUndefined();
    expect(occ1.snapshot.profileId).toBeUndefined();

    const revA = `sha256:${'a'.repeat(64)}`;
    const digA = `sha256:${'1'.repeat(64)}`;
    const revB = `sha256:${'b'.repeat(64)}`;
    const digB = `sha256:${'2'.repeat(64)}`;

    let defaultAgent: 'agent-a' | 'agent-b' = 'agent-a';
    const selectionFor = (agentId: 'agent-a' | 'agent-b'): AutomationSelectionOutcome =>
      agentId === 'agent-a'
        ? {
            kind: 'ready',
            agentId: 'agent-a',
            profileRef: null,
            modelId: null,
            reasoningEffort: 'medium',
            captureCoverage: { scope: 'workspace', value: 'on' },
            configRefs: [
              {
                key: {
                  scopeKind: 'server',
                  ownerId: 'server',
                  kind: 'agent',
                  instanceId: 'agent-a',
                },
                revisionId: revA,
                documentDigest: digA,
              },
            ],
          }
        : {
            kind: 'ready',
            agentId: 'agent-b',
            profileRef: null,
            modelId: null,
            reasoningEffort: 'high',
            captureCoverage: { scope: 'server', value: 'off' },
            configRefs: [
              {
                key: {
                  scopeKind: 'server',
                  ownerId: 'server',
                  kind: 'agent',
                  instanceId: 'agent-b',
                },
                revisionId: revB,
                documentDigest: digB,
              },
            ],
          };

    // Mirrors composition/execution.ts: honors occurrence.snapshot.agentId when pinned, else defaultAgent.
    const resolveLikeExecution = (occ: typeof occ1): AutomationSelectionOutcome => {
      const chosen = (occ.snapshot.agentId ?? defaultAgent) as 'agent-a' | 'agent-b';
      return selectionFor(chosen);
    };

    const alone = <T>(fn: (othersWaiting: number) => Promise<T>) => fn(0);

    // 1. Stop AFTER scheduler reservation (for agent-a) and BEFORE Turn publication commits!
    const crashBeforePublish = new Error('Simulated Core stop between reservation and publication');
    const interrupted1 = await publishAutomationOccurrence(
      {
        schedules: store,
        resolveSelection: resolveLikeExecution,
        whileAdmitting: alone,
        now: () => '2026-12-28T01:05:01.000Z',
        createTurn: async () => {
          throw crashBeforePublish;
        },
      },
      occ1
    );
    expect(interrupted1).toMatchObject({
      status: 'held',
      decision: {
        kind: 'undecided',
        state: 'publish_turn',
        reason: 'turn_missing',
      },
    });

    // Confirm reservation exists for agent-a / prof-a, and Turn does NOT exist yet.
    const reserved = await findSchedulerAdmissionForOccurrenceOffMain(dataRoot, {
      queueEntryId: occ1.queueEntryId,
      turnId: occ1.turnId,
    });
    expect(reserved.kind).toBe('one');
    if (reserved.kind !== 'one') throw new Error('expected one reservation');
    expect(reserved.entry.requestedAgentId).toBe('agent-a');
    expect(reserved.entry.profileRef).toBeNull();
    expect(reserved.entry.reasoningEffort).toBe('medium');

    // 2. While stopped, change the default Agent from agent-a to agent-b!
    defaultAgent = 'agent-b';

    // 3. Resume publication: must keep agent-a, profile, reasoningEffort, agent-a captureCoverage, AND agent-a configRefs!
    const resumed = await publishAutomationOccurrence(
      {
        schedules: store,
        resolveSelection: resolveLikeExecution,
        whileAdmitting: alone,
        now: () => '2026-12-28T01:05:05.000Z',
      },
      occ1
    );
    expect(resumed.status).toBe('accepted');
    if (resumed.status !== 'accepted') throw new Error('expected accepted');
    expect(resumed.turn.agentId).toBe('agent-a');
    expect(resumed.turn.agentProfileId).toBeNull();
    const storedTurn = await getTurnMetadata(
      workspaceHistory(dataRoot, workspaceId, CORE_CALLER),
      occ1.turnId
    );
    expect(storedTurn.agentId).toBe('agent-a');
    expect(storedTurn.agentProfileId).toBeNull();
    const wsInspectDb = new Database(
      workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1),
      { readonly: true }
    );
    try {
      const turnRow = wsInspectDb
        .prepare('SELECT record_json FROM control_turns WHERE id = ?')
        .get(occ1.turnId) as { readonly record_json: string };
      const parsedTurn = JSON.parse(turnRow.record_json) as {
        readonly captureCoverage?: unknown;
      };
      expect(parsedTurn.captureCoverage).toEqual({ scope: 'workspace', value: 'on' });
    } finally {
      wsInspectDb.close();
    }

    const client = getCoreStorageClient(dataRoot);
    const wsTarget = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
    const pinnedRefs = await client.read(wsTarget, configStorageOperations.ops.readTurnConfigRefs, {
      workspaceId,
      turnId: occ1.turnId,
    });
    expect(pinnedRefs).toEqual([
      {
        key: { scopeKind: 'server', ownerId: 'server', kind: 'agent', instanceId: 'agent-a' },
        revisionId: revA,
        documentDigest: digA,
      },
    ]);

    // 4. Replay after acceptance returns the exact same Turn with unchanged configRefs.
    const replayed = await publishAutomationOccurrence(
      {
        schedules: store,
        resolveSelection: resolveLikeExecution,
        whileAdmitting: alone,
        now: () => '2026-12-28T01:05:10.000Z',
      },
      occ1
    );
    expect(replayed.status).toBe('accepted');
    if (replayed.status !== 'accepted') throw new Error('expected accepted replay');
    expect(replayed.turn.id).toBe(resumed.turn.id);

    // 5. Explicit mismatch refusal: if a resolver ignores the pinned snapshot and returns agent-b
    // (or mismatched configRefs) for a reservation held by agent-a, stop closed with zero Turn written!
    const moreCandidates = await store.collectScanCandidates('2026-12-28T01:10:00.000Z');
    const occ2 = moreCandidates.find((c) => c.id !== occ1.id)!;
    expect(occ2).toBeDefined();

    defaultAgent = 'agent-a';
    const interrupted2 = await publishAutomationOccurrence(
      {
        schedules: store,
        resolveSelection: resolveLikeExecution,
        whileAdmitting: alone,
        now: () => '2026-12-28T01:10:01.000Z',
        createTurn: async () => {
          throw crashBeforePublish;
        },
      },
      occ2
    );
    expect(interrupted2).toMatchObject({
      status: 'held',
      decision: {
        kind: 'undecided',
        state: 'publish_turn',
        reason: 'turn_missing',
      },
    });

    let createTurnCalledOnMismatch = false;
    const mismatched = await publishAutomationOccurrence(
      {
        schedules: store,
        resolveSelection: () => selectionFor('agent-b'),
        whileAdmitting: alone,
        now: () => '2026-12-28T01:10:05.000Z',
        createTurn: async () => {
          createTurnCalledOnMismatch = true;
          throw new Error('must not be called on mismatch');
        },
      },
      occ2
    );
    expect(createTurnCalledOnMismatch).toBe(false);
    expect(mismatched).toMatchObject({
      status: 'held',
      decision: {
        kind: 'undecided',
        state: 'recovery_required',
        reason: 'reserved_selection_mismatch',
        publicationIssue: 'turn_contradictory',
      },
    });
    const strayRefs = await client.read(wsTarget, configStorageOperations.ops.readTurnConfigRefs, {
      workspaceId,
      turnId: occ2.turnId,
    });
    expect(strayRefs).toEqual([]);
  });
});
