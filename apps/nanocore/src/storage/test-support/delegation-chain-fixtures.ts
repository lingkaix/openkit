import { join } from 'node:path';
import type { ActorRef } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { lightAppDbPath, workspaceGenerationPath } from '../fs-layout.js';

function workspaceDbFile(dataRoot: string, workspaceId: string): string {
  return workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1);
}

/** Inserts a pre-update Workspace Audit event with `delegated_by_json = NULL`. */
export function insertLegacyAuditEventWithoutDelegatedBy(
  dataRoot: string,
  workspaceId: string,
  input: {
    readonly auditEventId: string;
    readonly action: string;
    readonly actor: ActorRef;
    readonly summary: string;
    readonly now?: string;
  }
): void {
  const db = new Database(workspaceDbFile(dataRoot, workspaceId));
  db.pragma('busy_timeout = 5000');
  const now = input.now ?? new Date().toISOString();
  try {
    db.prepare(
      `INSERT INTO audit_events (
         audit_event_id, workspace_id, category, action, outcome, severity, summary,
         actor_json, delegated_by_json, schema_version, occurred_at, created_at
       ) VALUES (?, ?, 'command', ?, 'succeeded', 'info', ?, ?, NULL, 1, ?, ?)`
    ).run(
      input.auditEventId,
      workspaceId,
      input.action,
      input.summary,
      JSON.stringify(input.actor),
      now,
      now
    );
  } finally {
    db.close();
  }
}

/** Writes a damaged `delegated_by_json` value onto a stored Audit event to verify fail-closed reading. */
export function corruptAuditDelegatedBy(
  dataRoot: string,
  workspaceId: string,
  auditEventId: string,
  damagedJson: string
): void {
  const db = new Database(workspaceDbFile(dataRoot, workspaceId));
  db.pragma('busy_timeout = 5000');
  try {
    db.pragma('ignore_check_constraints = ON');
    db.prepare('UPDATE audit_events SET delegated_by_json = ? WHERE audit_event_id = ?').run(
      damagedJson,
      auditEventId
    );
  } finally {
    db.close();
  }
}

/** Removes `delegatedBy` from a queued Turn row to simulate a Turn admitted before the update. */
export function stripTurnDelegatedByForPreUpdateFixture(
  dataRoot: string,
  workspaceId: string,
  turnId: string
): void {
  const db = new Database(workspaceDbFile(dataRoot, workspaceId));
  db.pragma('busy_timeout = 5000');
  try {
    const row = db.prepare('SELECT record_json FROM control_turns WHERE id = ?').get(turnId) as {
      readonly record_json: string;
    };
    const parsed = JSON.parse(row.record_json) as Record<string, unknown>;
    delete parsed.delegatedBy;
    db.prepare('UPDATE control_turns SET record_json = ? WHERE id = ?').run(
      JSON.stringify(parsed),
      turnId
    );
  } finally {
    db.close();
  }
}

/** Expires all stored receipts in one Light App database to exercise expired-receipt replay. */
export function expireLightAppReceiptsForTest(
  dataRoot: string,
  workspaceId: string,
  appId: string
): void {
  const db = new Database(lightAppDbPath(dataRoot, workspaceId, appId));
  db.pragma('busy_timeout = 5000');
  try {
    const rows = db
      .prepare('SELECT request_key, created_at, expires_at FROM idempotency_requests')
      .all() as {
      readonly request_key: string;
      readonly created_at: string;
      readonly expires_at: string | null;
    }[];
    const shiftMs = 48 * 60 * 60 * 1000;
    const update = db.prepare(
      'UPDATE idempotency_requests SET created_at = ?, expires_at = ? WHERE request_key = ?'
    );
    for (const row of rows) {
      if (!row.expires_at) continue;
      const createdAt = new Date(Date.parse(row.created_at) - shiftMs).toISOString();
      const expiresAt = new Date(Date.parse(row.expires_at) - shiftMs).toISOString();
      update.run(createdAt, expiresAt, row.request_key);
    }
  } finally {
    db.close();
  }
}
