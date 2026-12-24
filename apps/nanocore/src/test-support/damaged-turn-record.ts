import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function workspaceDatabaseFiles(dataRoot: string, workspaceId: string): string[] {
  const directory = join(dataRoot, 'workspaces', workspaceId, 'db');
  const names = readdirSync(directory).filter((name) => name.endsWith('.sqlite'));
  if (names.length !== 1) throw new Error(`Workspace ${workspaceId} has no single database.`);
  const path = join(directory, names[0]!);
  return [path, `${path}-wal`].filter((file) => existsSync(file));
}

function extractJsonObject(text: string, at: number): string | null {
  for (let start = at; start >= 0; start -= 1) {
    if (text[start] !== '{') continue;
    let depth = 0;
    let quoted = false;
    let escaped = false;
    for (let index = start; index < text.length; index += 1) {
      const char = text[index]!;
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') quoted = false;
        continue;
      }
      if (char === '"') quoted = true;
      else if (char === '{') depth += 1;
      else if (char === '}') {
        depth -= 1;
        if (depth === 0) {
          if (index < at) break;
          const slice = text.slice(start, index + 1);
          try {
            JSON.parse(slice);
            return slice;
          } catch {
            break;
          }
        }
      }
    }
  }
  return null;
}

function storedTurnRecord(text: string, turnId: string): string {
  const needle = `"id":"${turnId}"`;
  const found = new Set<string>();
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) {
    const json = extractJsonObject(text, at);
    if (!json) continue;
    const value = JSON.parse(json) as { id?: unknown; threadId?: unknown; status?: unknown };
    if (value.id === turnId && typeof value.threadId === 'string' && value.status === undefined)
      found.add(json);
  }
  if (found.size !== 1) throw new Error(`Turn record ${turnId} is not stored once.`);
  return [...found][0]!;
}

function replaceOnce(path: string, from: string, to: string): boolean {
  const intact = readFileSync(path);
  const needle = Buffer.from(from);
  const replacement = Buffer.from(to);
  const at = intact.indexOf(needle);
  if (at < 0) return false;
  if (intact.indexOf(needle, at + 1) >= 0) throw new Error('The Turn record is not stored once.');
  writeFileSync(
    path,
    Buffer.concat([intact.subarray(0, at), replacement, intact.subarray(at + needle.length)])
  );
  return true;
}

function alternateTurnId(turnId: string): string {
  const last = turnId.at(-1) === '0' ? '1' : '0';
  return `${turnId.slice(0, -1)}${last}`;
}

/** Makes one stored Turn record unreadable JSON. Core must be stopped. */
export function breakTurnRecordJson(dataRoot: string, workspaceId: string, turnId: string): void {
  const files = workspaceDatabaseFiles(dataRoot, workspaceId);
  const text = files.map((file) => readFileSync(file, 'latin1')).join('\n');
  const record = storedTurnRecord(text, turnId);
  const damaged = `{${' '.repeat(record.length - 1)}`;
  if (!files.some((file) => replaceOnce(file, record, damaged)))
    throw new Error(`Turn record ${turnId} is missing.`);
}

/** Removes one Turn row and leaves its receipt. Core must be stopped. */
export function removeTurnRow(dataRoot: string, workspaceId: string, turnId: string): void {
  const files = workspaceDatabaseFiles(dataRoot, workspaceId);
  const replacement = alternateTurnId(turnId);
  let changed = 0;
  for (const file of files) {
    const text = readFileSync(file, 'latin1');
    let next = '';
    let cursor = 0;
    for (let at = text.indexOf(turnId); at >= 0; at = text.indexOf(turnId, cursor)) {
      const json = extractJsonObject(text, at);
      const keep =
        json !== null &&
        (JSON.parse(json) as { status?: unknown }).status !== undefined &&
        json.includes(turnId);
      next += text.slice(cursor, at) + (keep ? turnId : replacement);
      if (!keep) changed += 1;
      cursor = at + turnId.length;
    }
    next += text.slice(cursor);
    if (next !== text) writeFileSync(file, next, 'latin1');
  }
  if (changed === 0) throw new Error(`Turn row ${turnId} was not removed.`);
}
