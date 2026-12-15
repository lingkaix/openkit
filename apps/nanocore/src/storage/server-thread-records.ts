import { isDeepStrictEqual } from 'node:util';
import type { Item, ServerTurnEventEnvelope, Thread, Turn } from '@openkit/protocol';
import type { z } from 'zod';
import {
  admitServerWorkProductReader,
  type ControlStoreProductReadHandle,
  isAdmittedServerWorkProductReader,
  readProductSelector,
} from './control-store-product-records.js';
import {
  StoredThreadSnapshotV1Schema,
  StoredTurnPayloadV1Schema,
} from './retained-work-events-v1.js';
import { StoredTurnV1Schema } from './retained-work-metadata-v1.js';
import { assertServerTurnEventLineage } from './server-turn-event-lineage.js';
import { serverWorkUnavailable } from './server-work-command.js';
import { readServerTurnAdmission } from './server-work-intents.js';
import { serverWorkProductScope } from './server-work-product-reads.js';
import { readControlWorkObservationTurnBinding } from './work-observations.js';
import {
  assertImmutableItemAttribution,
  type CaptureCoverageBindingSchema,
  listNativeProducts,
  readNativeProduct,
  readNativeThreadTurnPages,
  readNativeTurnEvents,
  readNativeTurnHistory,
  readNativeTurnWriteHead,
} from './workspace-file-records.js';

type ServerSqlite = ControlStoreProductReadHandle['sqlite'];

function admittedScope(dataRoot: string, sqlite: ServerSqlite) {
  const scope = serverWorkProductScope(dataRoot);
  admitServerWorkProductReader(scope.path, sqlite);
  return { ...scope, sqlite };
}

/** Reads Server metadata from the admitted Server-work reader without Item body disclosure. */
export function readServerTurnRecord(
  dataRoot: string,
  threadId: string,
  turnId: string,
  reader?: ControlStoreProductReadHandle
): z.infer<typeof StoredTurnPayloadV1Schema> {
  if (!reader || !isAdmittedServerWorkProductReader(reader.sqlite)) throw serverWorkUnavailable();
  const snapshot = readNativeProduct(admittedScope(dataRoot, reader.sqlite), 'turn', turnId);
  if (!snapshot || snapshot.record.threadId !== threadId)
    throw new Error(`Server Turn is unavailable: ${turnId}.`);
  return StoredTurnPayloadV1Schema.parse(StoredTurnV1Schema.parse(snapshot.record));
}

/** Complete Server history projected from native metadata and immutable Storage bodies. */
export interface ServerThreadRecords {
  threads: Thread[];
  turns: Turn[];
  itemRevisions: Item[];
  turnEvents: Map<string, ServerTurnEventEnvelope[]>;
  turnCaptureCoverage: Map<string, z.infer<typeof CaptureCoverageBindingSchema>>;
}

/** Loads native Server history without file fallback, repair, or execution replay. */
export function loadServerThreadRecords(
  dataRoot: string,
  reader?: ControlStoreProductReadHandle
): ServerThreadRecords {
  if (!reader || !isAdmittedServerWorkProductReader(reader.sqlite)) throw serverWorkUnavailable();
  return readThreadRecords(admittedScope(dataRoot, reader.sqlite));
}

function readThreadRecords(scope: ReturnType<typeof admittedScope>): ServerThreadRecords {
  const records: ServerThreadRecords = {
    threads: [],
    turns: [],
    itemRevisions: [],
    turnEvents: new Map(),
    turnCaptureCoverage: new Map(),
  };
  records.threads = listNativeProducts(scope, 'thread').map((row) =>
    StoredThreadSnapshotV1Schema.parse(row.record)
  );
  const threads = new Set(records.threads.map((thread) => thread.id));
  const itemIds = new Set<string>();
  const active = new Set<string>();
  const turns = listNativeProducts(scope, 'turn');
  if (turns.length === 0) return records;
  for (const row of turns) {
    const history = readNativeTurnHistory(scope, row.record.id as string)!;
    const turn = history.turn;
    if (!threads.has(turn.threadId))
      throw new Error('Server Turn Thread lineage is recovery_required.');
    if (turn.status === 'pending' || turn.status === 'running') {
      if (active.has(turn.threadId))
        throw new Error('Server Thread single-flight is recovery_required.');
      active.add(turn.threadId);
    }
    for (const item of turn.items) {
      if (itemIds.has(item.id)) throw new Error('Server Item identity is recovery_required.');
      itemIds.add(item.id);
    }
    records.turns.push(turn);
    records.itemRevisions.push(...history.itemRevisions);
    if (history.captureCoverage) records.turnCaptureCoverage.set(turn.id, history.captureCoverage);
    records.turnEvents.set(turn.id, readServerTurnEvents(scope, turn));
  }
  return records;
}

/** Reads every ordered Server event with exact content and owner proof. */
function readServerTurnEvents(
  scope: ReturnType<typeof admittedScope>,
  turn: Turn
): ServerTurnEventEnvelope[] {
  const events = readNativeTurnEvents(scope, turn) as ServerTurnEventEnvelope[];
  for (const event of events) assertServerTurnEventLineage(event, turn);
  return events;
}

/** Each query runs entirely inside the read worker's verified Server-work snapshot. */
export const serverWorkProductQueries = {
  'server-work.thread-records': (sqlite: ServerSqlite, dataRoot: string) =>
    readThreadRecords(admittedScope(dataRoot, sqlite)),
  'server-work.selector': readProductSelector,
  'server-work.threads': (sqlite: ServerSqlite, dataRoot: string) =>
    listNativeProducts(admittedScope(dataRoot, sqlite), 'thread').map((row) => row.record),
  'server-work.thread': (sqlite: ServerSqlite, dataRoot: string, threadId: string) =>
    readNativeProduct(admittedScope(dataRoot, sqlite), 'thread', threadId),
  'server-work.thread-admission': (sqlite: ServerSqlite, dataRoot: string, threadId: string) => {
    const scope = admittedScope(dataRoot, sqlite);
    const thread = readNativeProduct(scope, 'thread', threadId);
    if (!thread) return undefined;
    for (const page of readNativeThreadTurnPages(scope, threadId)) {
      if (page.some(({ record }) => record.status === 'pending' || record.status === 'running'))
        return { thread, inFlight: true };
    }
    return { thread, inFlight: false };
  },
  'server-work.thread-turns': (sqlite: ServerSqlite, dataRoot: string, threadId: string) => {
    const scope = admittedScope(dataRoot, sqlite);
    if (!readNativeProduct(scope, 'thread', threadId)) return undefined;
    return [...readNativeThreadTurnPages(scope, threadId)].flatMap((page) =>
      page.map((row) => {
        const history = readNativeTurnHistory(scope, row.record.id as string);
        if (!history || history.turn.threadId !== threadId)
          throw new Error('Server Turn Thread lineage is recovery_required.');
        return history.turn;
      })
    );
  },
  'server-work.turn': (sqlite: ServerSqlite, dataRoot: string, turnId: string) =>
    readNativeTurnHistory(admittedScope(dataRoot, sqlite), turnId)?.turn,
  'server-work.turn-metadata': (sqlite: ServerSqlite, dataRoot: string, turnId: string) =>
    readNativeProduct(admittedScope(dataRoot, sqlite), 'turn', turnId)?.record,
  'server-work.turn-history': (sqlite: ServerSqlite, dataRoot: string, turnId: string) =>
    readNativeTurnHistory(admittedScope(dataRoot, sqlite), turnId),
  'server-work.write-head': (
    sqlite: ServerSqlite,
    dataRoot: string,
    turnId: string,
    itemId?: string
  ) => readNativeTurnWriteHead(admittedScope(dataRoot, sqlite), turnId, itemId),
  'server-work.transcript': (sqlite: ServerSqlite, dataRoot: string, turnId: string) => {
    const scope = admittedScope(dataRoot, sqlite);
    const history = readNativeTurnHistory(scope, turnId);
    return history && readServerTurnEvents(scope, history.turn);
  },
  'server-work.completion': (sqlite: ServerSqlite, dataRoot: string, turnId: string) => {
    const scope = admittedScope(dataRoot, sqlite);
    const history = readNativeTurnHistory(scope, turnId);
    return history && { history, events: readServerTurnEvents(scope, history.turn) };
  },
  'server-work.turn-admission': readServerTurnAdmission,
  'server-work.observation-binding': (sqlite: ServerSqlite, threadId: string, turnId: string) =>
    readControlWorkObservationTurnBinding(sqlite, { kind: 'server' }, { threadId, turnId }),
  'server-work.observation-cutoff': (sqlite: ServerSqlite, threadId: string, turnId: string) =>
    readControlWorkObservationTurnBinding(sqlite, { kind: 'server' }, { threadId, turnId }).turn
      .observationCutoff?.summary,
  'server-work.calls': (sqlite: ServerSqlite) =>
    sqlite.prepare('SELECT * FROM capability_calls ORDER BY started_at, call_id').all(),
  'server-work.usage': (sqlite: ServerSqlite) =>
    sqlite.prepare('SELECT * FROM usage_records ORDER BY recorded_at, usage_id').all(),
} as const;

/** Refuses changes to immutable Item identity and attribution across Server revisions. */
export function assertServerItemRevision(previous: Item, next: Item): void {
  if (
    previous.id !== next.id ||
    previous.type !== next.type ||
    previous.createdAt !== next.createdAt ||
    !isDeepStrictEqual(previous.owner, next.owner) ||
    previous.threadId !== next.threadId ||
    previous.turnId !== next.turnId
  )
    throw new Error(`Server Item immutable identity cannot change: ${previous.id}.`);
  assertImmutableItemAttribution(previous, next);
}
