import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { getTurnFilesKeeper, getTurnMetadata, workspaceHistory } from '../history/work-history.js';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';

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

/** What History reads of one stored Turn, or `null` when it answers that the record is damaged. */
async function readTurn(dataRoot: string, workspaceId: string, turnId: string) {
  const history = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
  try {
    return {
      facts: await getTurnMetadata(history, turnId),
      filesKeptBy: await getTurnFilesKeeper(history, turnId),
    };
  } catch (error) {
    if ((error as { code?: unknown }).code === 'recovery_required') return null;
    throw error;
  } finally {
    await shutdownCoreStorageClient(dataRoot);
  }
}

/** Finds the text of the one record that says what History reads. An older version of it does not. */
function findTurnRecord(files: readonly string[], facts: object, turnId: string): string {
  const found = new Set<string>();
  for (const file of files) {
    const bytes = readFileSync(file, 'latin1');
    const needle = `"id":"${turnId}"`;
    for (let at = bytes.indexOf(needle); at >= 0; at = bytes.indexOf(needle, at + 1)) {
      const json = extractJsonObject(bytes, at);
      if (!json) continue;
      const text = Buffer.from(json, 'latin1').toString();
      const record = JSON.parse(text) as Record<string, unknown>;
      // The status is a column. A receipt or an event repeats the Turn together with its status.
      const isRecord =
        !('status' in record) &&
        Object.entries(facts).every(
          ([name, value]) => name === 'status' || isDeepStrictEqual(record[name], value)
        );
      if (isRecord) found.add(text);
    }
  }
  if (found.size !== 1) throw new Error(`Found ${found.size} records of Turn ${turnId}, not one.`);
  return [...found][0]!;
}

/**
 * Rewrites the record of exactly one stored Turn. History says which record is the current one, and
 * afterwards it has to refuse that Turn or read something else. Only the stored bytes change, because an
 * index of the table reads the record and refuses text that is no JSON. So the length has to stay.
 */
async function rewriteTurnRecord(
  dataRoot: string,
  workspaceId: string,
  turnId: string,
  damage: (record: string) => string
): Promise<void> {
  const before = await readTurn(dataRoot, workspaceId, turnId);
  if (!before) throw new Error(`Turn record ${turnId} is damaged already.`);
  const files = workspaceDatabaseFiles(dataRoot, workspaceId);
  const intact = findTurnRecord(files, before.facts, turnId);
  const damaged = damage(intact);
  if (Buffer.byteLength(damaged) !== Buffer.byteLength(intact))
    throw new Error(`The damage of Turn record ${turnId} changes its length.`);
  if (!files.some((file) => replaceOnce(file, intact, damaged)))
    throw new Error(`Turn record ${turnId} is not stored in one piece.`);
  if (isDeepStrictEqual(await readTurn(dataRoot, workspaceId, turnId), before))
    throw new Error(`History reads Turn record ${turnId} as before the damage.`);
}

function alternateTurnId(turnId: string): string {
  const last = turnId.at(-1) === '0' ? '1' : '0';
  return `${turnId.slice(0, -1)}${last}`;
}

/**
 * Changes parts of the record of one stored Turn. Core must be stopped.
 *
 * Name the Turn that holds the text, not another one that the text names. Each `from` must occur in that
 * record exactly once, in the order of `changes`, and together they must keep its length. A damage that
 * no longer applies fails here.
 */
export async function damageTurnRecord(
  dataRoot: string,
  workspaceId: string,
  turnId: string,
  changes: readonly (readonly [from: string, to: string])[]
): Promise<void> {
  await rewriteTurnRecord(dataRoot, workspaceId, turnId, (intact) =>
    changes.reduce((record, [from, to]) => {
      const parts = record.split(from);
      if (parts.length !== 2)
        throw new Error(`Turn record ${turnId} has ${from} ${parts.length - 1} times, not once.`);
      return parts.join(to);
    }, intact)
  );
}

/** Makes one stored Turn record unreadable JSON. Core must be stopped. */
export async function breakTurnRecordJson(
  dataRoot: string,
  workspaceId: string,
  turnId: string
): Promise<void> {
  await rewriteTurnRecord(dataRoot, workspaceId, turnId, (intact) =>
    '{'.padEnd(Buffer.byteLength(intact))
  );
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
