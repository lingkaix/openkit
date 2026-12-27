import {
  parseWorkspaceDataSourceCatalog,
  WORKSPACE_RESOURCE_POLICY_FEATURE,
  WorkspaceConfigSchema,
} from '@openkit/config-schema';
import { readRetainedV1 } from '@openkit/protocol';
import { parseJsoncObject } from '../config/jsonc.js';
import { StoredWorkspaceV1Schema } from '../history/retained-work-metadata-v1.js';
import { decisions } from '../policy/policy-copy.js';
import type {
  WorkspaceCopy,
  WorkspaceRecords,
  WorkspaceRestore,
} from '../storage/workspace-copy.js';
import { hasOpenChannelRefusal, keepChannelRefusal } from './channel-refusal.js';

const SETTINGS = 'config/workspace.jsonc';
const DATA_SOURCES = 'config/data-sources.jsonc';

const readSettings = (copy: WorkspaceCopy) =>
  readRetainedV1(parseJsoncObject(copy.readText(SETTINGS), SETTINGS), (value) =>
    WorkspaceConfigSchema.parse(value)
  );

/** The present settings are read at their place, because `replaced` is also missing when only the database is damaged. */
function keepPresentRefusal(restore: WorkspaceRestore): void {
  const { copy, replaced, liveRoot, channelsBlocked, now, restoredBy } = restore;
  const { tx, root, workspaceId } = copy;
  const history = replaced?.isReadable(decisions.name) ? replaced.tx : null;
  keepChannelRefusal(
    {
      ...{ tx, root, workspaceId, now: new Date(now), requestId: restoredBy.requestId },
      actor: { kind: 'user', id: restoredBy.userId },
    },
    {
      root: liveRoot,
      // Core can know an attempt that Audit does not hold. Records that cannot be read can hold one.
      hasOpenRefusal:
        channelsBlocked || history === null || hasOpenChannelRefusal(history, workspaceId),
    }
  );
}

/** The Workspace itself: its record, its name and its settings. */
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
    readSettings(copy);
    if (copy.files.has(DATA_SOURCES))
      parseWorkspaceDataSourceCatalog(parseJsoncObject(copy.readText(DATA_SOURCES), DATA_SOURCES));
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
      // The settings of the Workspace own these three today.
      const { name, defaultAgentId, defaults, ...record } = JSON.parse(row!.record_json);
      const { id, revision } = row!;
      await out.json('records/workspace-record.json', { id, revision, ...out.workspace, record });
      for (const path of copy.filesBelow('config')) await out.file(`workspace-files/${path}`, path);
      if (readSettings(copy).workspace.policy?.mediation?.statements.length)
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
