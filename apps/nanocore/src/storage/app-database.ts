import { createHash } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { type ActorRef, deriveEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type { LightAppSchemaInput } from '@openkit/protocol/retained';
import Database from 'better-sqlite3';
import { type AuditEventInput, appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import {
  type AppMetadataRow,
  METADATA_SQL,
  projectApp,
  verifyMetadata,
} from '../generative-kernel/app-model.js';
import { createSchemaDdl } from '../generative-kernel/native.js';
import { admitLightAppSchema } from '../generative-kernel/schema.js';
import { lightAppRoot, lightAppsRoot, openExistingAppDb, writeDurableFile } from './app-db.js';
import { StorageOperationRefusalError } from './core-write-operation-table.js';
import { applyAppMigrations } from './migrate.js';

/** Only the registered Workspace create operation publishes an app directory. */
export interface AppCreation {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly appId: string;
  readonly requestId: string;
  readonly actor: ActorRef;
  readonly schema: LightAppSchemaInput;
}

// This is the creation event in the app, not a second command receipt. It binds the proposal
// before admission assigns collection and field IDs. A retry after rename can prove its origin.
function creationEventId({ workspaceId, requestId, actor, schema }: AppCreation) {
  return deriveEntityId('aud', [
    'kernel.apps.create',
    workspaceId,
    requestId,
    sha256CanonicalJson({ actor, schema }),
  ]);
}

function damaged(): never {
  throw new StorageOperationRefusalError('recovery_required', {
    owner: 'Light Apps',
    check: 'app-creation',
    stage: 'load',
  });
}

function sync(path: string) {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Both the first answer and replay come from the published database, including later revisions. */
function readCreatedApp(creation: AppCreation) {
  const { dataRoot, workspaceId, appId, requestId } = creation;
  try {
    const root = lightAppRoot(dataRoot, workspaceId, appId);
    if (realpathSync(root) !== root) damaged();
    const { sqlite } = openExistingAppDb(dataRoot, workspaceId, appId);
    try {
      const metadata = verifyMetadata(
        sqlite.prepare<[], AppMetadataRow>(METADATA_SQL).all(),
        dataRoot,
        workspaceId,
        appId
      );
      const event = sqlite
        .prepare<
          [string, string],
          { id: string }
        >(`SELECT audit_event_id AS id FROM audit_events JOIN app_metadata ON create_request_id=request_id
        WHERE action='kernel.apps.create' AND request_id=? AND app_id=?`)
        .get(requestId, appId);
      if (!event) damaged();
      if (event.id !== creationEventId(creation))
        throw new StorageOperationRefusalError('idempotency_key_conflict');
      return projectApp(metadata);
    } finally {
      sqlite.close();
    }
  } catch (error) {
    if (error instanceof StorageOperationRefusalError) throw error;
    return damaged();
  }
}

/** A private database has no observers. It becomes an app only after the complete directory is durable. */
export function publishNewApp(
  creation: AppCreation,
  now: string,
  attribution: Pick<
    AuditEventInput,
    'authentication' | 'threadId' | 'turnId' | 'launchId' | 'agentId'
  >
) {
  const { dataRoot, workspaceId, appId, requestId, actor } = creation;
  const inventory = lightAppsRoot(dataRoot, workspaceId);
  const workspace = dirname(inventory);
  if (realpathSync(workspace) !== workspace) damaged();
  const root = lightAppRoot(dataRoot, workspaceId, appId);
  if (lstatSync(root, { throwIfNoEntry: false })) {
    // Lost acknowledgement between directory publication and the Workspace receipt.
    readCreatedApp(creation);
    sync(inventory);
    return;
  }
  const schema = admitLightAppSchema(creation.schema, appId, 1);
  const schemaJson = JSON.stringify(schema);
  const hash = createHash('sha256').update(schemaJson).digest('hex');
  const event = prepareAuditEvent({
    ...attribution,
    auditEventId: creationEventId(creation),
    actor,
    workspaceId,
    requestId,
    category: 'command',
    action: 'kernel.apps.create',
    resource: `light-app:${appId}`,
    resourceRevision: 1,
    outcome: 'succeeded',
    summary: 'Created a Light App.',
    now: new Date(now),
  });
  mkdirSync(inventory, { recursive: true });
  if (realpathSync(inventory) !== inventory) damaged();
  sync(workspace);
  const stage = mkdtempSync(join(workspace, '.app-'));
  let published = false;
  try {
    writeDurableFile(join(stage, 'definitions', `${hash}.json`), schemaJson);
    const path = join(stage, 'data.sqlite');
    const sqlite = new Database(path);
    try {
      applyAppMigrations(sqlite);
      for (const statement of createSchemaDdl(schema)) sqlite.prepare(statement).run();
      const actorJson = JSON.stringify(actor);
      sqlite
        .prepare(`INSERT INTO app_metadata (app_id,workspace_id,title,purpose,app_revision,schema_revision,schema_digest,schema_json,lifecycle,created_at,updated_at,creator_json,last_mutator_json,create_request_id,last_request_id)
        VALUES (?,?,?,?,1,1,?,?,'active',?,?,?,?,?,?)`)
        .run(
          appId,
          workspaceId,
          schema.title,
          schema.purpose,
          `sha256:${hash}`,
          schemaJson,
          now,
          now,
          actorJson,
          actorJson,
          requestId,
          requestId
        );
      appendAuditEvent({ run: (sql, ...params) => sqlite.prepare(sql).run(...params) }, event);
      sqlite.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      sqlite.close();
    }
    sync(path);
    sync(stage);
    if (lstatSync(root, { throwIfNoEntry: false })) damaged();
    renameSync(stage, root);
    published = true;
    sync(inventory);
    sync(workspace);
  } finally {
    if (!published) rmSync(stage, { recursive: true });
  }
}
