import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  allocateEntityId,
  parseReferenceScope,
  type RetrievalTraceReference,
  RetrievalTraceReferenceSchema,
  readRetainedV1,
  writeRetainedV1,
} from '@openkit/protocol';
import {
  type ConversationRetrievalTrace,
  type KnowledgeRetrievalTrace,
  type ProductRetrievalTrace,
  ProductRetrievalTraceSchema,
} from '@openkit/protocol/retained';
import {
  assertCanonicalDirectory,
  ensureCanonicalDirectory,
  readCanonicalTextFile,
} from '@openkit/storage';
import { OperationError } from '../operation-error.js';
import { writeFileAtomic } from './canonical-write-capacity.js';
import { StoredProductRetrievalTraceV1Schema } from './retrieval-trace-retained-v1.js';

/** Resolves a validated query-owned trace reference within its Workspace only. */
export function retrievalTraceRelativePath(reference: RetrievalTraceReference): string {
  const parsed = RetrievalTraceReferenceSchema.parse(reference);
  const scope = parseReferenceScope(parsed.scopeId);
  if (!scope || scope.family !== 'retrieval-trace')
    throw new Error('Invalid retrieval trace owner.');
  return scope.kind === 'turn'
    ? `threads/${scope.threadId}/turns/${scope.turnId}/retrieval-traces/${parsed.objectId}.json`
    : `threads/${scope.threadId}/retrieval-traces/${parsed.objectId}.json`;
}

/** Checks the exact owner/id relationship before a trace can be published or consumed. */
export function assertRetrievalTraceIdentity(
  reference: RetrievalTraceReference,
  trace: ProductRetrievalTrace
): void {
  const scope = parseReferenceScope(reference.scopeId);
  if (
    !scope ||
    scope.family !== 'retrieval-trace' ||
    trace.traceId !== reference.objectId ||
    scope.workspaceId !== trace.queryContext.workspaceId ||
    scope.threadId !== trace.queryContext.threadId ||
    (scope.kind === 'turn'
      ? scope.turnId !== trace.queryContext.turnId
      : trace.queryContext.turnId !== undefined)
  )
    throw new Error('Knowledge retrieval trace lineage is contradictory.');
}

/** Durably publishes one immutable query-owned file; this is the sole live trace writer. */
export function publishRetrievalTrace(
  workspaceRoot: string,
  reference: RetrievalTraceReference,
  value: ProductRetrievalTrace
): void {
  const trace = ProductRetrievalTraceSchema.parse(value);
  assertRetrievalTraceIdentity(reference, trace);
  const relative = retrievalTraceRelativePath(reference);
  // Check every existing parent before mkdir or canonical reads; no symlink can redirect a trace.
  let parent = workspaceRoot;
  assertCanonicalDirectory(parent);
  for (const segment of relative.split('/').slice(0, -1)) {
    parent = join(parent, segment);
    ensureCanonicalDirectory(parent);
  }
  const path = join(workspaceRoot, relative);
  if (lstatSync(path, { throwIfNoEntry: false }))
    throw new OperationError(
      'idempotency_key_conflict',
      'Knowledge retrieval trace already exists.',
      409
    );
  // The publisher is one synchronous writer. No await separates its existence check and rename.
  writeFileAtomic(path, JSON.stringify(writeRetainedV1(trace)));
}

/** Allocates through the existing retrieval-trace identifier owner. */
export function allocateRetrievalTraceId(): string {
  return allocateEntityId('krt');
}

/** Reads Knowledge evidence after caller-owned containing-record and source admission. */
export function readRetrievalTrace(
  workspaceRoot: string,
  reference: RetrievalTraceReference
): KnowledgeRetrievalTrace | null;
/** Reads conversation evidence after caller-owned containing-record and source admission. */
export function readRetrievalTrace(
  workspaceRoot: string,
  reference: RetrievalTraceReference,
  sourceKind: 'conversation'
): ConversationRetrievalTrace | null;
/** Reads exact evidence bytes; a caller cannot reinterpret another source family. */
export function readRetrievalTrace(
  workspaceRoot: string,
  reference: RetrievalTraceReference,
  sourceKind?: 'conversation'
): ProductRetrievalTrace | null {
  const relative = retrievalTraceRelativePath(reference);
  let parent = workspaceRoot;
  assertCanonicalDirectory(parent);
  for (const segment of relative.split('/').slice(0, -1)) {
    parent = join(parent, segment);
    if (!existsSync(parent)) return null;
    assertCanonicalDirectory(parent);
  }
  const path = join(workspaceRoot, relative);
  if (!lstatSync(path, { throwIfNoEntry: false })) return null;
  const trace = readRetainedV1(JSON.parse(readCanonicalTextFile(path)), (value) =>
    StoredProductRetrievalTraceV1Schema.parse(value)
  );
  if ((sourceKind === 'conversation') !== 'sourceKind' in trace)
    throw new OperationError(
      'workspace_access_denied',
      'Retrieval trace source is unavailable.',
      403
    );
  assertRetrievalTraceIdentity(reference, trace);
  return trace;
}

/** Reads the existing query-owned trace inventory for one exact Turn without a second manifest. */
export function readTurnRetrievalTraces(
  workspaceRoot: string,
  workspaceId: string,
  threadId: string,
  turnId: string
): Array<{ reference: RetrievalTraceReference; trace: ProductRetrievalTrace }> {
  return readOwnedRetrievalTraces(
    workspaceRoot,
    `retrieval-trace/turn/${workspaceId}/${threadId}/${turnId}`
  );
}

/** Reads only the exact Thread-owned query inventory, without descending through its Turns. */
export function readThreadRetrievalTraces(
  workspaceRoot: string,
  workspaceId: string,
  threadId: string
) {
  return readOwnedRetrievalTraces(
    workspaceRoot,
    `retrieval-trace/thread/${workspaceId}/${threadId}`
  );
}

/** Shares canonical path, retained decoding and identity checks for the existing query owners. */
function readOwnedRetrievalTraces(workspaceRoot: string, scopeId: string) {
  const steps = readRetrievalTraceSteps(workspaceRoot, scopeId);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** Materializes the original query inventory, then verifies one immutable trace per contribution. */
export function* readRetrievalTraceSteps(
  workspaceRoot: string,
  scopeId: string
): Generator<
  void,
  Array<{ reference: RetrievalTraceReference; trace: ProductRetrievalTrace }>,
  void
> {
  const selection = readRetrievalTraceInventory(workspaceRoot, scopeId);
  if (!selection) return [];
  yield;
  const records: Array<{ reference: RetrievalTraceReference; trace: ProductRetrievalTrace }> = [];
  for (const name of selection.names) {
    const reference = RetrievalTraceReferenceSchema.parse({
      scopeId,
      objectId: name.slice(0, -5),
    });
    const trace = readRetainedV1(
      JSON.parse(readCanonicalTextFile(join(selection.directory, name))),
      (value) => StoredProductRetrievalTraceV1Schema.parse(value)
    );
    assertRetrievalTraceIdentity(reference, trace);
    records.push({ reference, trace });
    yield;
  }
  return records;
}

/** Selects exact native filenames or definite directory absence without reading immutable trace bodies. */
export function readRetrievalTraceInventory(
  workspaceRoot: string,
  scopeId: string
): { readonly directory: string; readonly names: readonly string[] } | null {
  const scope = parseReferenceScope(scopeId);
  if (!scope || scope.family !== 'retrieval-trace')
    throw new Error('Invalid retrieval trace owner.');
  let directory = workspaceRoot;
  assertCanonicalDirectory(directory);
  for (const segment of [
    'threads',
    scope.threadId,
    ...(scope.kind === 'turn' ? ['turns', scope.turnId] : []),
    'retrieval-traces',
  ]) {
    directory = join(directory, segment);
    if (!existsSync(directory)) return null;
    assertCanonicalDirectory(directory);
  }
  return {
    directory,
    names: readdirSync(directory)
      .filter((name) => name.endsWith('.json'))
      .sort(),
  };
}
