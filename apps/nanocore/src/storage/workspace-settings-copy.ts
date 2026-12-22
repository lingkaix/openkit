import { parseWorkspaceDataSourceCatalog, WorkspaceConfigSchema } from '@openkit/config-schema';
import { readRetainedV1 } from '@openkit/protocol';
import { parseJsoncObject } from '../config/jsonc.js';
import { StoredWorkspaceV1Schema } from './retained-work-metadata-v1.js';
import type { WorkspaceRecords } from './workspace-copy.js';

const SETTINGS = 'config/workspace.jsonc';
const DATA_SOURCES = 'config/data-sources.jsonc';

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
    readRetainedV1(parseJsoncObject(copy.readText(SETTINGS), SETTINGS), (value) =>
      WorkspaceConfigSchema.parse(value)
    );
    if (copy.files.has(DATA_SOURCES))
      parseWorkspaceDataSourceCatalog(parseJsoncObject(copy.readText(DATA_SOURCES), DATA_SOURCES));
  },
};

/** Which requests were carried out, so that the same request does nothing twice. */
const requests: WorkspaceRecords = {
  name: 'request history',
  tables: ['idempotency_requests', 'lifecycle_original_commits', 'receipt_prune_horizon'],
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
};

export const settingsCopy: readonly WorkspaceRecords[] = [settings, requests];
