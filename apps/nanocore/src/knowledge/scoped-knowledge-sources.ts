import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { allocateEntityId, KnowledgeSourceIdSchema, RequestIdSchema } from '@openkit/protocol';
import { RegisterKnowledgeSourceRequestSchema } from '@openkit/protocol/retained';
import { assertCanonicalDirectory } from '@openkit/storage';
import { z } from 'zod';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  IdempotencyKeyConflictError,
  runIdempotentCommand,
} from '../runtime/idempotent-command.js';
import { PendingRequestCommandError } from '../runtime/pending-request-error.js';
import { userDbPath } from '../storage/fs-layout.js';
import type { MemoryUser } from '../storage/user-memory-records.js';
import {
  admitMemoryContext,
  type MemoryContext,
  type MemoryWriter,
  readMemoryUser,
} from './memory-lifecycle.js';
import { readMemorySuppressions } from './memory-maintenance.js';
import { NotebookError } from './notebook-error.js';
import {
  parseOkfDocument,
  resolveRegisteredKnowledgeSourceReference,
  stringFrontmatterField,
  stringListFrontmatterField,
} from './okf.js';
import { resolveScopedNotebookOwner } from './scoped-notebook-owner.js';
import { type SourceMetadataSchema, sourceNotebookRoot } from './source-pointers.js';
import {
  prepareScopedSourceRead,
  publishCapturedSource,
  readPublishedSourcePointers,
} from './source-publication.js';
import { readManagedSourceText } from './source-reading.js';

/** Native Notebook owners reuse the Source reader's exact managed-byte authority. */
export { deriveManagedSourceAccess } from './source-reading.js';

const OPERATION = 'knowledge.source.register';
const RequestSchema = RegisterKnowledgeSourceRequestSchema.pick({
  requestId: true,
  title: true,
  content: true,
})
  .extend({ requestId: RequestIdSchema, kind: z.literal('document') })
  .strict();

/** Trusted self and existing User command owner; no caller selects another scope. */
export type UserKnowledgeSourceWriter = Pick<
  MemoryWriter,
  'coreDb' | 'userDb' | 'actor' | 'store' | 'inflightCommands' | 'sourceTurnId'
>;
/** Explicit literal document capture through the existing command. */
export type RegisterUserKnowledgeSourceInput = z.infer<typeof RequestSchema>;
/** Existing User API metadata projected from the sole canonical pointer. */
export type UserKnowledgeSource = z.infer<typeof SourceMetadataSchema> & {
  readonly ownerScope: { readonly kind: 'user'; readonly userId: string };
};

/** Fails established canonical storage without exposing bytes or physical paths. */
function unavailable(): never {
  throw new OperationError('recovery_required', 'User Source storage requires recovery.', 503);
}

/** Rechecks actual self and User database before deriving any notebook or byte location. */
function owner(
  input: MemoryContext,
  operation: 'knowledge.read' | 'knowledge.write' = 'knowledge.read'
) {
  const admitted = admitMemoryContext(input, operation);
  const database = lstatSync(userDbPath(input.coreDb.dataRoot, input.userDb.userId), {
    throwIfNoEntry: false,
  });
  if (!database?.isFile() || database.isSymbolicLink()) unavailable();
  assertCanonicalDirectory(join(input.coreDb.dataRoot, 'users', input.userDb.userId));
  return {
    dataRoot: input.coreDb.dataRoot,
    ownerScope: admitted.ownerScope as UserKnowledgeSource['ownerScope'],
  };
}

/** Existing User suppression applies to exact Source versions, including their canonical pointer projection. */
function suppressed(input: MemoryContext): ReadonlySet<string> {
  const scope = owner(input);
  const root = sourceNotebookRoot(scope);
  if (!lstatSync(root, { throwIfNoEntry: false })) return new Set();
  return new Set(
    readMemorySuppressions(root, input.userDb.userId).flatMap(
      ({ payload }) => payload.sourceFingerprints
    )
  );
}

/** Reads the published Source family; a never-created scope is empty and lost established storage is unavailable. */
function pointers(input: MemoryContext) {
  const scope = owner(input);
  try {
    return readPublishedSourcePointers(
      scope,
      { kind: 'user', userDb: input.userDb },
      input.published
    );
  } catch {
    return unavailable();
  }
}

/** Lists current self metadata without byte reads; model delivery excludes forgotten versions. */
export function listUserKnowledgeSources(
  input: MemoryContext,
  delivery: 'human' | 'model' = 'human'
): UserKnowledgeSource[] {
  const scope = owner(input);
  const hidden = delivery === 'model' ? suppressed(input) : new Set<string>();
  return [...pointers(input).values()]
    .filter(({ source }) => !hidden.has(`source:${source.id}@${source.contentDigest}`))
    .map(({ source }) => ({ ...source, ownerScope: scope.ownerScope }));
}

/** Supplies current pointer identities to synchronous notebook validation, without another byte backend. */
export function readUserKnowledgeSourceMetadata(
  input: MemoryContext,
  sourceId: string,
  delivery: 'human' | 'model' = 'human'
): UserKnowledgeSource | null {
  owner(input);
  if (!KnowledgeSourceIdSchema.safeParse(sourceId).success)
    throw new OperationError('invalid_request', 'Invalid Source identity.', 400);
  return listUserKnowledgeSources(input, delivery).find((source) => source.id === sourceId) ?? null;
}

/** Reads exact bounded text through Storage after current self and suppression admission. */
export async function readUserKnowledgeSource(
  input: MemoryContext,
  sourceId: string,
  delivery: 'human' | 'model' = 'human'
): Promise<{ readonly source: UserKnowledgeSource; readonly content: string } | null> {
  const scope = owner(input);
  const source = readUserKnowledgeSourceMetadata(input, sourceId, delivery);
  if (!source) return null;
  const pointer = pointers(input).get(sourceId)!;
  const result = await readManagedSourceText({
    owner: scope,
    pointer,
    access: {
      coreDb: input.coreDb,
      actor: { kind: 'user', id: input.actor!.userId },
      requestActor: input.actor,
    },
  });
  owner(input);
  if (
    readUserKnowledgeSourceMetadata(input, sourceId, delivery)?.contentDigest !==
      source.contentDigest ||
    result.status !== 'ok'
  )
    return null;
  return { source, content: result.value };
}

/** Admits only current self literal Source versions before page disclosure or publication; source-free pages need no Source family. */
export function admitUserMemorySources(
  ...request:
    | readonly [input: MemoryContext, files: Readonly<Record<string, string>>]
    | readonly [
        input: {
          readonly coreDb: MemoryContext['coreDb'];
          readonly actor: NonNullable<MemoryContext['actor']>;
          readonly memoryUser: MemoryUser | null;
          readonly captured: {
            readonly pageId: string;
            readonly content: string;
            readonly ownerScope: { readonly kind: 'user'; readonly userId: string };
            readonly sourceFingerprints: readonly string[];
          };
        },
      ]
): { registeredSources: Map<string, string | null>; sourceFingerprints: readonly string[] } {
  const [input, files] = request;
  if ('captured' in input) {
    const { coreDb, actor, captured } = input;
    const parsed = parseOkfDocument({ path: `${captured.pageId}.md`, content: captured.content });
    if (!parsed.ok)
      throw new PendingRequestCommandError(
        'recovery_required',
        'The captured Memory target is unavailable.',
        409
      );
    const references = stringListFrontmatterField(parsed.document, 'source_refs');
    if (!references)
      throw new PendingRequestCommandError(
        'recovery_required',
        'The captured Memory target is unavailable.',
        409
      );
    if (!references.length && !captured.sourceFingerprints.length)
      return { registeredSources: new Map(), sourceFingerprints: [] };
    if (actor.userId !== captured.ownerScope.userId)
      throw new PendingRequestCommandError(
        WORKSPACE_ACCESS_DENIED.code,
        'Current self Source authority is unavailable.',
        WORKSPACE_ACCESS_DENIED.status
      );
    const scope = resolveScopedNotebookOwner({ coreDb, actor, target: { kind: 'user' } });
    const userRoot = dirname(scope.notebookRoot);
    const userDb = input.memoryUser;
    try {
      for (const path of [
        coreDb.dataRoot,
        join(coreDb.dataRoot, 'users'),
        userRoot,
        join(userRoot, 'db'),
      ])
        assertCanonicalDirectory(path);
      // Retained preview and approval reads never initialize, migrate or replace User storage.
      if (!userDb || userDb.userId !== actor.userId || userDb.dataRoot !== coreDb.dataRoot)
        throw new NotebookError('recovery_required');
      const admitted = admitUserMemorySources(
        { coreDb, actor, userDb },
        { [`${captured.pageId}.md`]: captured.content }
      );
      if (
        JSON.stringify(admitted.sourceFingerprints) !== JSON.stringify(captured.sourceFingerprints)
      )
        throw new Error('Unavailable Source versions.');
      return admitted;
    } catch (cause) {
      throw new PendingRequestCommandError(
        'recovery_required',
        'The captured Memory Source versions are unavailable.',
        503,
        { cause }
      );
    }
  }
  admitMemoryContext(input);
  const registeredSources = new Map<string, string | null>();
  const fingerprints = new Set<string>();
  for (const [path, content] of Object.entries(files!)) {
    const parsed = parseOkfDocument({ path, content });
    if (!parsed.ok) throw new NotebookError('invalid_request');
    const references = stringListFrontmatterField(parsed.document, 'source_refs');
    if (references === null) {
      if (!parsed.document.reserved || Object.hasOwn(parsed.document.frontmatter, 'source_refs'))
        throw new NotebookError('invalid_request');
      continue;
    }
    if (
      references.length &&
      (parsed.document.reserved ||
        !['user-authored', 'delegated', 'accepted'].includes(
          stringFrontmatterField(parsed.document, 'review_state') ?? ''
        ))
    )
      throw new NotebookError('invalid_request');
    for (const reference of references) {
      const { targetId } = resolveRegisteredKnowledgeSourceReference(reference, registeredSources);
      if (!targetId) throw new NotebookError('invalid_request');
      if (!registeredSources.has(targetId)) {
        const retained = readUserKnowledgeSourceMetadata(input, targetId);
        if (!retained) throw new NotebookError('invalid_request');
        registeredSources.set(targetId, retained.contentDigest);
      }
      if (!resolveRegisteredKnowledgeSourceReference(reference, registeredSources).resolved)
        throw new NotebookError('invalid_request');
      fingerprints.add(`source:${targetId}@${registeredSources.get(targetId)}`);
    }
  }
  admitMemoryContext(input);
  return { registeredSources, sourceFingerprints: [...fingerprints].sort() };
}

/** Captures one literal Source through the common managed-byte and Notebook publisher, retaining native receipts. */
export async function registerUserKnowledgeSource(
  input: UserKnowledgeSourceWriter,
  request: RegisterUserKnowledgeSourceInput
): Promise<UserKnowledgeSource> {
  const scope = owner(input, 'knowledge.write');
  const parsed = RequestSchema.safeParse(request);
  if (!parsed.success || Buffer.from(parsed.data.content).toString('utf8') !== parsed.data.content)
    throw new OperationError('invalid_request', 'Invalid literal Source request.', 400);
  const command = parsed.data;
  // Receipt lookup can cross another publication. Rebind only after that lookup, before
  // either returning retained bytes or preparing a new capture on the current owner.
  const currentOwner = async () => {
    owner(input, 'knowledge.write');
    const userDb = await readMemoryUser(input.coreDb.dataRoot, input.userDb.userId);
    const current = { ...input, userDb };
    owner(current, 'knowledge.write');
    return current;
  };
  try {
    return await runIdempotentCommand({
      store: input.store,
      receiptDb: input.userDb,
      inflightCommands: input.inflightCommands,
      command: OPERATION,
      requestId: command.requestId,
      scope: { userId: input.userDb.userId, actorId: input.actor!.userId },
      input: { ownerScope: scope.ownerScope, ...command },
      responseKind: 'knowledge_source',
      responseId: (source) => source.id,
      replay: async (receipt) => {
        const current = await currentOwner();
        const published = await prepareScopedSourceRead(scope).catch(unavailable);
        if (!published) return unavailable();
        const retained = readUserKnowledgeSourceMetadata(
          { ...current, published },
          receipt.response.id
        );
        if (!retained) unavailable();
        return retained;
      },
      execute: async (receipt) => {
        const current = await currentOwner();
        const now = new Date().toISOString();
        const pointer = await publishCapturedSource(
          {
            owner: scope,
            database: { kind: 'user', userDb: current.userDb },
            access: {
              coreDb: input.coreDb,
              store: input.store,
              actor: { kind: 'user', id: input.actor!.userId },
              requestActor: input.actor,
            },
            producer: { kind: 'user', id: input.actor!.userId },
            ...(input.sourceTurnId !== undefined ? { sourceTurnId: input.sourceTurnId } : {}),
            requestId: command.requestId,
            commandInput: { ownerScope: scope.ownerScope, ...command },
            captureChannel: OPERATION,
            receipt,
            revalidatePublication: () => {
              owner(current, 'knowledge.write');
            },
          },
          {
            id: allocateEntityId('ks'),
            kind: command.kind,
            title: command.title,
            uri: null,
            contentDigest: `sha256:${createHash('sha256').update(command.content).digest('hex')}`,
            originatingThreadId: null,
            originatingTurnId: null,
            originatingFileId: null,
            capturedAt: now,
            createdAt: now,
            updatedAt: now,
          },
          Buffer.from(command.content)
        );
        const result = { ...pointer.source, ownerScope: scope.ownerScope };
        owner(input);
        return result;
      },
    });
  } catch (error) {
    if (
      error instanceof OperationError ||
      error instanceof IdempotencyKeyConflictError ||
      error instanceof NotebookError
    )
      throw error;
    return unavailable();
  }
}
