// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterAll, describe, expect, it } from 'vitest';
import { supplyCatalogKindDescriptor } from '../catalog/supply-catalog-sql.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { copyRoot, disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { createMcpHttpStub, type McpHttpStub } from '../test-support/mcp-http-stub.js';
import { openOperator, placeVaultKey } from '../test-support/stored-credentials.js';
import { coreDbPath, workspaceGenerationPath, workspaceLiveDir } from './fs-layout.js';

function mcpToolDef(name: string) {
  return {
    name,
    description: `Mock ${name}`,
    inputSchema: {
      type: 'object' as const,
      properties: { message: { type: 'string' } },
      required: ['message'],
    },
  };
}

function localMcp(stub?: McpHttpStub) {
  return {
    env: { OPENKIT_ALLOW_PRIVATE_MCP_ADDRESSES: '1' },
    endpoint: (target = stub!) => `${target.url}/mcp`,
  };
}

function activeWorkspaceDbPath(dataRoot: string, workspaceId: string): string {
  const coreDb = new Database(coreDbPath(dataRoot), { readonly: true });
  try {
    const row = coreDb
      .prepare('SELECT active_db_generation AS gen FROM workspace_registry WHERE workspace_id = ?')
      .get(workspaceId) as { readonly gen: number } | undefined;
    if (!row) throw new Error(`Workspace ${workspaceId} not found in registry.`);
    return workspaceGenerationPath(workspaceLiveDir(dataRoot, workspaceId), workspaceId, row.gen);
  } finally {
    coreDb.close();
  }
}

describe('Supply v2 retained unknown-authority isolation (external-actions tolerant reader)', () => {
  afterAll(disposeCores);

  it('hides an unknown future person-action effect in the Supply v2 retained store while keeping healthy sibling and peer tools visible', async () => {
    const team = await seedTeam();
    const dataRoot = await copyRoot(team.dataRoot);
    await placeVaultKey(dataRoot);
    const stub = await createMcpHttpStub({ toolNames: ['read_note', 'future_tool'] });
    const local = localMcp(stub);
    const core = await startCore({ dataRoot, mode: 'server', env: local.env });
    try {
      const operator = await openOperator(core, team.administrator);
      const createNotesReqId = randomUUID();
      const notesCreated = ok(
        await core.call(
          'catalog.mcp-create',
          {
            workspaceId: team.workspaceId,
            id: 'notes',
            displayName: 'Notes Server',
            allowedTools: ['read_note'],
            declaration: { kind: 'http', endpoint: local.endpoint(stub), headers: {} },
            expectedRevision: 0,
            requestId: createNotesReqId,
          },
          operator,
          createNotesReqId
        )
      ) as { readonly revision: number };
      const bindNotesReqId = randomUUID();
      const notesBound = ok(
        await core.call(
          'catalog.mcp-binding',
          {
            workspaceId: team.workspaceId,
            mcpId: 'notes',
            enabled: true,
            allowedTools: ['read_note'],
            bindingRevision: 1,
            schemaPolicy: 'tracking',
            personActions: {
              tools: [{ name: 'read_note', effect: 'read', definition: mcpToolDef('read_note') }],
              credentialBindings: [],
            },
            expectedRevision: notesCreated.revision,
            requestId: bindNotesReqId,
          },
          operator,
          bindNotesReqId
        )
      ) as { readonly revision: number };

      const createFutureReqId = randomUUID();
      const futureCreated = ok(
        await core.call(
          'catalog.mcp-create',
          {
            workspaceId: team.workspaceId,
            id: 'future-srv',
            displayName: 'Future Server',
            allowedTools: ['read_note', 'future_tool'],
            declaration: { kind: 'http', endpoint: local.endpoint(stub), headers: {} },
            expectedRevision: notesBound.revision,
            requestId: createFutureReqId,
          },
          operator,
          createFutureReqId
        )
      ) as { readonly revision: number };
      const bindFutureReqId = randomUUID();
      ok(
        await core.call(
          'catalog.mcp-binding',
          {
            workspaceId: team.workspaceId,
            mcpId: 'future-srv',
            enabled: true,
            allowedTools: ['read_note', 'future_tool'],
            bindingRevision: 1,
            schemaPolicy: 'tracking',
            personActions: {
              tools: [{ name: 'read_note', effect: 'read', definition: mcpToolDef('read_note') }],
              credentialBindings: [],
            },
            expectedRevision: futureCreated.revision,
            requestId: bindFutureReqId,
          },
          operator,
          bindFutureReqId
        )
      );

      const beforeSearch = ok(
        await core.call(
          'action.search',
          { workspaceId: team.workspaceId, query: '', limit: 100 },
          team.owner.session
        )
      );
      expect(
        (beforeSearch.items as Array<{ key: { serverId?: string; toolName?: string } }>).some(
          (item) => item.key.serverId === 'notes' && item.key.toolName === 'read_note'
        )
      ).toBe(true);
    } finally {
      await core.stop();
    }

    // Mutate only the retained person_actions_json of future-srv in Supply v2 SQLite to add an
    // unknown future_authority tool alongside valid read_note, and re-seal document_digest.
    const wsDb = new Database(activeWorkspaceDbPath(dataRoot, team.workspaceId));
    try {
      const head = wsDb
        .prepare(
          `SELECT revision_id AS revisionId
           FROM config_heads
           WHERE scope_kind = 'workspace' AND owner_id = ? AND kind = 'supply.catalog' AND instance_id = 'default'`
        )
        .get(team.workspaceId) as { readonly revisionId: string } | undefined;
      expect(head?.revisionId).toBeTruthy();
      const revisionId = head!.revisionId;

      const tx: ConfigSqlHandle = {
        get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
          wsDb.prepare(sql).get(...params) as T | undefined,
        all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
          wsDb.prepare(sql).all(...params) as T[],
        run: (sql: string, ...params: unknown[]) => ({
          changes: wsDb.prepare(sql).run(...params).changes,
        }),
      };
      const futurePersonActions = {
        futureSection: 'kept-on-read',
        tools: [
          { name: 'read_note', effect: 'read', definition: mcpToolDef('read_note') },
          {
            name: 'future_tool',
            effect: 'future_authority',
            definition: mcpToolDef('future_tool'),
          },
        ],
        credentialBindings: [],
      };
      const baseBody = supplyCatalogKindDescriptor.readBodyInTx(
        tx,
        {
          scopeKind: 'workspace',
          ownerId: team.workspaceId,
          kind: 'supply.catalog',
          instanceId: 'default',
        },
        revisionId
      );
      const mutatedBody = {
        ...baseBody,
        mcp: {
          ...baseBody.mcp,
          bindings: baseBody.mcp.bindings.map((binding) =>
            binding.entryId === 'future-srv'
              ? { ...binding, personActions: futurePersonActions }
              : binding
          ),
        },
      };
      const updatedDigest = `sha256:${sha256CanonicalJson(mutatedBody)}`;
      const currentRev = wsDb
        .prepare(
          `SELECT * FROM config_revisions
           WHERE scope_kind = 'workspace' AND owner_id = ? AND kind = 'supply.catalog' AND instance_id = 'default' AND revision_id = ?`
        )
        .get(team.workspaceId, revisionId) as Record<string, unknown>;
      const newRevisionId = `sha256:${sha256CanonicalJson({
        predecessorId: revisionId,
        documentDigest: updatedDigest,
        kind: 'supply.catalog',
      })}`;
      wsDb
        .prepare(
          `INSERT INTO config_revisions (
             scope_kind, owner_id, kind, instance_id, revision_id, predecessor_id,
             document_digest, document_version, schema_version, origin,
             proposer_kind, proposer_id, proposer_responsible_user_id, reason,
             decision_id, audit_event_id, published_at, target_generation,
             request_key, input_hash, approved_candidate_id, rollback_source_revision_id,
             removed, extensions_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, NULL, NULL, NULL, 0, NULL)`
        )
        .run(
          currentRev.scope_kind,
          currentRev.owner_id,
          currentRev.kind,
          currentRev.instance_id,
          newRevisionId,
          revisionId,
          updatedDigest,
          Number(currentRev.document_version) + 1,
          currentRev.schema_version,
          currentRev.origin,
          currentRev.proposer_kind,
          currentRev.proposer_id,
          currentRev.proposer_responsible_user_id,
          'Simulated future-release Supply v2 revision carrying unknown person-action effect.',
          currentRev.audit_event_id,
          new Date().toISOString(),
          currentRev.target_generation
        );

      // Copy standing Supply v2 rows into the new revision, replacing only future-srv's person_actions_json.
      for (const stmt of [
        `INSERT INTO supply_entries (revision_id, family, entry_id, ordinal, availability, selected_digest, display_name, description)
         SELECT ?, family, entry_id, ordinal, availability, selected_digest, display_name, description
         FROM supply_entries WHERE revision_id = ?`,
        `INSERT INTO supply_revision_versions (revision_id, family, entry_id, digest, ordinal)
         SELECT ?, family, entry_id, digest, ordinal
         FROM supply_revision_versions WHERE revision_id = ?`,
        `INSERT INTO supply_mcp_bindings (revision_id, entry_id, enabled, timeout_ms, schema_policy, pinned_schema_snapshot_id, package_data_key, binding_revision, allowed_tools_json, credential_bindings_json, person_actions_json)
         SELECT ?, entry_id, enabled, timeout_ms, schema_policy, pinned_schema_snapshot_id, package_data_key, binding_revision, allowed_tools_json, credential_bindings_json,
           CASE WHEN entry_id = 'future-srv' THEN ? ELSE person_actions_json END
         FROM supply_mcp_bindings WHERE revision_id = ?`,
      ]) {
        if (stmt.includes('CASE WHEN')) {
          wsDb.prepare(stmt).run(newRevisionId, JSON.stringify(futurePersonActions), revisionId);
        } else {
          wsDb.prepare(stmt).run(newRevisionId, revisionId);
        }
      }
      wsDb
        .prepare(
          `UPDATE config_heads
           SET revision_id = ?
           WHERE scope_kind = 'workspace' AND owner_id = ? AND kind = 'supply.catalog' AND instance_id = 'default'`
        )
        .run(newRevisionId, team.workspaceId);
    } finally {
      wsDb.close();
    }

    const restarted = await startCore({ dataRoot, mode: 'server', env: local.env });
    try {
      const searchedAfter = ok(
        await restarted.call(
          'action.search',
          { workspaceId: team.workspaceId, query: '', limit: 100 },
          team.owner.session
        )
      );
      const itemsAfter = searchedAfter.items as Array<{
        readonly key: {
          readonly origin: string;
          readonly serverId?: string;
          readonly toolName?: string;
        };
      }>;
      expect(
        itemsAfter.some(
          (item) => item.key.serverId === 'notes' && item.key.toolName === 'read_note'
        )
      ).toBe(true);
      expect(
        itemsAfter.some(
          (item) => item.key.serverId === 'future-srv' && item.key.toolName === 'read_note'
        )
      ).toBe(true);
      expect(itemsAfter.some((item) => item.key.toolName === 'future_tool')).toBe(false);
    } finally {
      await restarted.stop();
      await stub.close();
    }
  }, 120_000);
});
