import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Reads the pinned OpenCode execution claim that exact reopen inspects. */
export function readOpenCodeExecutionClaim(
  stateRoot: string,
  sessionId: string,
  databaseFilename = 'opencode.db'
): unknown {
  const db = new DatabaseSync(join(stateRoot, 'xdg', 'opencode', databaseFilename), {
    readOnly: true,
  });
  try {
    return db
      .prepare('SELECT time_suspended, resume_attempts FROM session_v2 WHERE id = ?')
      .get(sessionId);
  } finally {
    db.close();
  }
}

/** Reads the pinned OpenCode inbox state that exact reopen inspects. */
export function readOpenCodeInbox(
  stateRoot: string,
  sessionId: string,
  databaseFilename = 'opencode.db'
): unknown {
  const db = new DatabaseSync(join(stateRoot, 'xdg', 'opencode', databaseFilename), {
    readOnly: true,
  });
  try {
    return db
      .prepare(
        'SELECT v.time_suspended, i.id, i.delivery FROM session_v2 v JOIN session_inbox i ON i.session_id = v.id WHERE v.id = ?'
      )
      .all(sessionId);
  } finally {
    db.close();
  }
}

/** Reports whether the pinned OpenCode durable-session proof is visible, absent, or unreadable. */
export function openCodeDurableSessionState(
  stateRoot: string,
  sessionId: string,
  databaseFilename = 'opencode.db'
): 'absent' | 'present' | 'unreadable' {
  const dbPath = join(stateRoot, 'xdg', 'opencode', databaseFilename);
  if (!existsSync(dbPath)) return 'unreadable';
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1_000 });
    try {
      const table = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_v2'")
        .get();
      if (!table) return 'unreadable';
      const row = db.prepare('SELECT id FROM session_v2 WHERE id = ?').get(sessionId) as
        | { id?: unknown }
        | undefined;
      return row?.id === sessionId ? 'present' : 'absent';
    } finally {
      db.close();
    }
  } catch {
    return 'unreadable';
  }
}

/** Arranges a durable OpenCode session with no execution claim or queued input. */
export function arrangeDurableOpenCodeSession(xdgDataHome: string, sessionId: string): void {
  const data = join(xdgDataHome, 'opencode');
  mkdirSync(data, { recursive: true });
  const db = new DatabaseSync(join(data, 'opencode.db'));
  try {
    db.exec('CREATE TABLE session_v2 (id TEXT PRIMARY KEY);');
    db.prepare('INSERT INTO session_v2 VALUES (?)').run(sessionId);
  } finally {
    db.close();
  }
}
