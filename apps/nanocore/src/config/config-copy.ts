import { ConfigEntityKeySchema } from '@openkit/config-schema';
import type { WorkspaceCopy, WorkspaceRecords } from '../storage/workspace-copy.js';
import { ALL_S2_CONFIG_KIND_DESCRIPTORS } from './config-service.js';
import type { ConfigSqlHandle } from './config-spine-contract.js';
import { readConfigRevisionInTx } from './config-spine-sql.js';

/**
 * Workspace backup, restore, and export owner for the S2 standing configuration spine tables
 * (`config_heads`, `config_revisions`, `turn_config_refs`, and the four Workspace typed body tables).
 *
 * Ready to join into `WORKSPACE_RECORDS` alongside the Workspace SQLite migration
 * (`drizzle/workspace/0014_s2_runtime_config_spine.sql`).
 */
export const standingConfigRecords: WorkspaceRecords = {
  name: 'standing configuration',
  tables: [
    'config_heads',
    'config_revisions',
    'turn_config_refs',
    'config_knowledge_mounts',
    'config_workspace_settings_bodies',
    'config_workspace_settings_items',
    'config_workspace_data_sources',
  ],
  paths: [],
  verify: (copy: WorkspaceCopy) => {
    const readSql: ConfigSqlHandle = {
      get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
        copy.tx.get<T>(sql, ...params),
      all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
        copy.tx.all<T>(sql, ...params),
      run: () => {
        throw new Error('configCopy.verify is read-only.');
      },
    };

    const seenRevisions = new Set<string>();
    for (const row of copy.rows<{
      readonly revision_id: string;
      readonly scope_kind: string;
      readonly owner_id: string;
      readonly kind: string;
      readonly instance_id: string;
      readonly removed: number;
      readonly document_digest: string;
    }>(
      'config_revisions',
      'revision_id, scope_kind, owner_id, kind, instance_id, removed, document_digest'
    )) {
      const key = ConfigEntityKeySchema.parse({
        scopeKind: row.scope_kind,
        ownerId: row.owner_id,
        kind: row.kind,
        instanceId: row.instance_id,
      });
      if (key.scopeKind !== 'workspace' || key.ownerId !== copy.workspaceId) {
        throw new Error(`config_revisions row ${row.revision_id} belongs to another scope.`);
      }
      const descriptor = ALL_S2_CONFIG_KIND_DESCRIPTORS.get(key.kind);
      if (!descriptor) {
        throw new Error(`Unknown configuration kind ${key.kind} in config_revisions.`);
      }
      const hydrated = readConfigRevisionInTx(readSql, descriptor, key, row.revision_id);
      if (!hydrated) {
        throw new Error(`config_revisions row ${row.revision_id} could not be hydrated.`);
      }
      if (row.removed === 0) {
        if (hydrated.document === null) {
          throw new Error(`Active config_revisions row ${row.revision_id} is missing typed body.`);
        }
        const computed = descriptor.computeDocumentDigest(hydrated.document);
        if (computed !== row.document_digest) {
          throw new Error(`config_revisions row ${row.revision_id} digest mismatch.`);
        }
      }
      seenRevisions.add(row.revision_id);
    }

    for (const head of copy.rows<{
      readonly scope_kind: string;
      readonly owner_id: string;
      readonly kind: string;
      readonly instance_id: string;
      readonly revision_id: string;
    }>('config_heads', 'scope_kind, owner_id, kind, instance_id, revision_id')) {
      if (head.scope_kind !== 'workspace' || head.owner_id !== copy.workspaceId) {
        throw new Error(
          `config_heads row ${head.kind}/${head.instance_id} belongs to another scope.`
        );
      }
      if (!seenRevisions.has(head.revision_id)) {
        throw new Error(
          `config_heads row ${head.kind}/${head.instance_id} points to missing revision ${head.revision_id}.`
        );
      }
    }

    for (const ref of copy.rows<{
      readonly turn_id: string;
      readonly scope_kind: string;
      readonly owner_id: string;
      readonly kind: string;
      readonly instance_id: string;
      readonly revision_id: string;
    }>('turn_config_refs', 'turn_id, scope_kind, owner_id, kind, instance_id, revision_id')) {
      ConfigEntityKeySchema.parse({
        scopeKind: ref.scope_kind,
        ownerId: ref.owner_id,
        kind: ref.kind,
        instanceId: ref.instance_id,
      });
      if (!ref.turn_id || !ref.revision_id) {
        throw new Error('turn_config_refs row has empty turn_id or revision_id.');
      }
    }
  },
  exports: {
    rows: [
      'config_heads',
      'config_revisions',
      'turn_config_refs',
      'config_knowledge_mounts',
      'config_workspace_settings_bodies',
      'config_workspace_settings_items',
      'config_workspace_data_sources',
    ],
  },
};

export const configCopy: readonly WorkspaceRecords[] = [standingConfigRecords];
