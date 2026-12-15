import type Database from 'better-sqlite3';
import { auditEventFromRow } from '../audit-events.js';
import type { UserDb } from './db.js';

/** Native User identity only. A database connection never travels with it. */
export interface UserScope {
  readonly scope: 'user';
  readonly dataRoot: string;
  readonly userId: string;
}

/** Audit evidence for synchronous validation of one admitted Memory operation's Source tree. */
export interface MemoryUser extends UserScope {
  readonly sourceEvidence: ReturnType<typeof readSourceEvidence>;
}

function notebookInitialized(sqlite: Database.Database, workspaceId: string | null) {
  return !!sqlite
    .prepare(
      "SELECT 1 FROM audit_events WHERE workspace_id IS ? AND action = 'knowledge.notebook.initialize' LIMIT 1"
    )
    .get(workspaceId);
}

/** Proves which published Sources and initialization records must still have retained storage. */
export function readSourceEvidence(sqlite: Database.Database, workspaceId: string | null) {
  const captures = sqlite
    .prepare(
      "SELECT resource FROM audit_events WHERE workspace_id IS ? AND action = 'knowledge.source.register'"
    )
    .all(workspaceId) as { resource: string | null }[];
  return {
    captures,
    get initialized() {
      return notebookInitialized(sqlite, workspaceId);
    },
  };
}

/** An admitted Source capture without completion is not permission to repeat that capture. */
export function readPriorSourceAdmission(
  sqlite: Database.Database,
  workspaceId: string | null,
  requestId: string
) {
  return sqlite
    .prepare(
      "SELECT notebook_admission_json FROM audit_events WHERE workspace_id IS ? AND request_id = ? AND action = 'knowledge.notebook.admit' AND resource LIKE 'knowledge-source:%' LIMIT 1"
    )
    .get(workspaceId, requestId) as { notebook_admission_json: string | null } | undefined;
}

/** Keeps the original evidence rows for the retained Audit decoder. */
export function readNotebookAdmissionRows(
  sqlite: Database.Database,
  workspaceId: string | null,
  requestId: string,
  action: string
) {
  return sqlite
    .prepare(
      'SELECT * FROM audit_events WHERE workspace_id IS ? AND request_id = ? AND action = ? AND outcome = ?'
    )
    .all(workspaceId, requestId, action, 'succeeded');
}

/** Two rows are sufficient to refuse an ambiguous Review. */
export function readProposalDecisionRows(
  sqlite: Database.Database,
  requestId: string,
  proposalId: string
) {
  return sqlite
    .prepare(
      'SELECT * FROM audit_events WHERE workspace_id IS NULL AND request_id = ? AND action = ? AND resource = ? LIMIT 2'
    )
    .all(requestId, 'knowledge.proposal.decide', `knowledge-proposal:${proposalId}`);
}

/** Executed only by the read worker on the verified User generation. */
export const userProductQueries = {
  'user.memory-initialized': (db: UserDb) =>
    !!db.sqlite
      .prepare("SELECT 1 FROM audit_events WHERE action = 'knowledge.notebook.initialize' LIMIT 1")
      .get(),
  'user.memory-source-evidence': (db: UserDb): MemoryUser => ({
    scope: db.scope,
    dataRoot: db.dataRoot,
    userId: db.userId,
    // Resolve the lazy initialization check on the verified User connection before returning.
    sourceEvidence: { ...readSourceEvidence(db.sqlite, null) },
  }),
  'user.memory-source-prior': (db: UserDb, requestId: string) =>
    readPriorSourceAdmission(db.sqlite, null, requestId),
  'user.memory-notebook-admissions': (db: UserDb, requestId: string, action: string) => {
    if (
      ![
        'knowledge.notebook.admit',
        'knowledge.notebook.update',
        'knowledge.notebook.restore',
        'knowledge.notebook.delete',
        'knowledge.proposal.decide',
      ].includes(action)
    )
      throw new Error('Unknown User Notebook operation.');
    return readNotebookAdmissionRows(db.sqlite, null, requestId, action).map(
      (row) => auditEventFromRow(row).notebookAdmission
    );
  },
  'user.memory-proposal-decisions': (db: UserDb, requestId: string, proposalId: string) =>
    readProposalDecisionRows(db.sqlite, requestId, proposalId).map((row) => {
      const { category, outcome, actor } = auditEventFromRow(row);
      return { category, outcome, actor };
    }),
} as const;
