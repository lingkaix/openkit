import { WORKSPACE_RESOURCE_POLICY_FEATURE } from '@openkit/config-schema';
import { readRetainedV1 } from '@openkit/protocol';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import {
  workspaceDataSourcesKindDescriptor,
  workspaceSettingsKindDescriptor,
} from '../config/config-kind-descriptors.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { readConfigHeadInTx } from '../config/config-spine-sql.js';
import { StoredWorkspaceV1Schema } from '../history/retained-work-metadata-v1.js';
import { decisions } from '../policy/policy-copy.js';
import { readPolicyHeadIdInTx, readPolicyRevisionInTx } from '../policy/policy-revision-sql.js';
import type { StorageReadTx, StorageWriteTx } from '../storage/core-write-operation-table.js';
import type { WorkspaceRecords, WorkspaceRestore } from '../storage/workspace-copy.js';
import {
  hasOpenChannelRefusal,
  keepChannelRefusalInSql,
  readReplacedWorkspaceChannelsStateInSql,
  WORKSPACE_RESTORE_CHANNEL_SYSTEM_ACTOR,
} from './channel-refusal.js';

function toConfigReadHandle(tx: StorageReadTx): ConfigSqlHandle {
  return {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.get<T>(sql, ...params),
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.all<T>(sql, ...params),
    run: () => {
      throw new Error('Workspace settings copy read is read-only.');
    },
  };
}

function toConfigWriteHandle(tx: StorageWriteTx): ConfigSqlHandle {
  return {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.get<T>(sql, ...params),
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.all<T>(sql, ...params),
    run: (sql: string, ...params: unknown[]) => ({
      changes: tx.run(sql, ...params).changes,
    }),
  };
}

/**
 * Preserves Channel refusal across single-Workspace restore (`A-STO-124`, S2 R1 #1,
 * `SUP-RESTORE-NO-DECISION-1228`) directly in SQLite `workspace.settings/default` with a
 * same-transaction system Audit event and zero legacy `workspace.jsonc` reads.
 */
function keepPresentRefusal(restore: WorkspaceRestore): void {
  const { copy, replaced, channelsBlocked, now, restoredBy, targetGeneration } = restore;
  const { tx, workspaceId } = copy;
  const replacedChannels = readReplacedWorkspaceChannelsStateInSql(
    replaced?.isReadable('standing configuration') ? replaced.tx : null,
    workspaceId
  );
  const history = replaced?.isReadable(decisions.name) ? replaced.tx : null;
  const replacedHasOpenRefusal = history === null || hasOpenChannelRefusal(history, workspaceId);
  const keepRefusalAudit = prepareAuditEvent({
    workspaceId,
    action: 'workspace.channels.keep-refusal',
    category: 'command',
    actor: WORKSPACE_RESTORE_CHANNEL_SYSTEM_ACTOR,
    requestId: restoredBy.requestId,
    outcome: 'succeeded',
    resource: `workspace:${workspaceId}`,
    severity: 'info',
    now: new Date(now),
    summary:
      'The backup allowed Channels. The restored Workspace refuses them, because the replaced one or the backup held a refusal or an unfinished request for one, or the replaced one could not be read.',
  });
  keepChannelRefusalInSql({
    stagedTx: toConfigWriteHandle(tx),
    workspaceId,
    targetGeneration,
    actor: { kind: 'user', id: restoredBy.userId },
    requestId: restoredBy.requestId,
    decisionId: null,
    auditEventId: keepRefusalAudit.id,
    publishedAt: now,
    replacedState: {
      channels: replacedChannels,
      hasOpenRefusal: replacedHasOpenRefusal,
      liveBlocked: channelsBlocked,
    },
    onRecordKeepRefusalAudit: () => {
      appendAuditEvent(tx, keepRefusalAudit);
    },
  });
}

/** The Workspace itself: its record, its name and its SQLite settings. */
const settings: WorkspaceRecords = {
  name: 'settings',
  tables: ['control_workspaces'],
  paths: ['config'],
  verify: (copy) => {
    const rows = [
      ...copy.rows<{ readonly schemaVersion: unknown; readonly record_json: string }>(
        'control_workspaces',
        'schema_version AS schemaVersion, record_json'
      ),
    ].map((row) =>
      StoredWorkspaceV1Schema.parse(readRetainedV1(row, () => JSON.parse(row.record_json)))
    );
    if (rows.length !== 1 || rows[0]!.id !== copy.workspaceId)
      throw new Error('A copy holds the record of exactly one Workspace.');
    const readSql = toConfigReadHandle(copy.tx);
    const settingsHead = readConfigHeadInTx(readSql, workspaceSettingsKindDescriptor, {
      scopeKind: 'workspace',
      ownerId: copy.workspaceId,
      kind: 'workspace.settings',
      instanceId: 'default',
    });
    if (!settingsHead || settingsHead.removed || !settingsHead.document)
      throw new Error(
        'A Workspace copy requires an active SQLite workspace.settings/default head.'
      );
    readConfigHeadInTx(readSql, workspaceDataSourcesKindDescriptor, {
      scopeKind: 'workspace',
      ownerId: copy.workspaceId,
      kind: 'workspace.data-sources',
      instanceId: 'default',
    });
  },
  restore: keepPresentRefusal,
  exports: {
    written: ['control_workspaces', 'config'],
    write: async (copy, out) => {
      const [row] = [
        ...copy.rows<{
          readonly id: string;
          readonly revision: number;
          readonly record_json: string;
        }>('control_workspaces', 'id, revision, record_json'),
      ];
      const { name, defaultAgentId, defaults, ...record } = JSON.parse(row!.record_json);
      const { id, revision } = row!;
      await out.json('records/workspace-record.json', { id, revision, ...out.workspace, record });
      for (const path of copy.filesBelow('config')) await out.file(`workspace-files/${path}`, path);
      const policyScope = { kind: 'workspace' as const, workspaceId: copy.workspaceId };
      const policyHeadId = readPolicyHeadIdInTx(copy.tx, policyScope);
      const policyRevision = policyHeadId
        ? readPolicyRevisionInTx(copy.tx, policyScope, policyHeadId)
        : null;
      if (policyRevision && policyRevision.document.statements.length > 0)
        out.requires(WORKSPACE_RESOURCE_POLICY_FEATURE);
    },
  },
};

/** Which requests were carried out, so that the same request does nothing twice. */
const requests: WorkspaceRecords = {
  name: 'request history',
  tables: ['idempotency_requests', 'lifecycle_original_commits'],
  paths: ['db'],
  // Core builds search indexes again, and it keeps no record that rests on a log.
  leftOut: ['indexes', 'logs', 'projections'],
  verify: (copy) => {
    for (const { scope_json } of copy.rows<{ readonly scope_json: string }>(
      'idempotency_requests',
      'scope_json'
    ))
      JSON.parse(scope_json);
    for (const { intent_json } of copy.rows<{ readonly intent_json: string }>(
      'lifecycle_original_commits',
      'intent_json'
    ))
      JSON.parse(intent_json);
  },
  exports: {
    leftOut: {
      idempotency_requests: 'Only this deployment answers a request of its people again.',
      lifecycle_original_commits: 'Only this deployment answers a request of its people again.',
      db: 'The export holds the records of the database, and not the database.',
    },
  },
};

export const settingsCopy: readonly WorkspaceRecords[] = [settings, requests];
