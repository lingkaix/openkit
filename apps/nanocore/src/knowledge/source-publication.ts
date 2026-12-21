import { createHash } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  type ActorRef,
  KnowledgeContentReferenceSchema,
  type KnowledgeNotebookAdmission,
  responsibleUserIdForActor,
} from '@openkit/protocol';
import {
  ensureCanonicalDirectory,
  LocalStorage,
  STORAGE_LIMITS,
  type StorageAccess,
  type StorageResult,
} from '@openkit/storage';
import type { z } from 'zod';
import { prepareAuditEvent } from '../audit-events.js';
import {
  initializeDefaultKnowledgeBaseId,
  readDefaultKnowledgeBaseId,
  readKnowledgeMounts,
} from '../config/knowledge-base.js';
import { IdempotencyKeyConflictError, OperationError } from '../operation-error.js';
import type { KnowledgeRetrievalAccess } from '../retrieval-knowledge-adapter.js';
import type { IdempotentCommandReceipt } from '../runtime/idempotent-command.js';
import { notebookWriteInfluence } from '../security/notebook-influence.js';
import { writeFileAtomic } from '../storage/canonical-write-capacity.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { prepareWorkspaceKnowledgeSelection } from '../storage/control-store-knowledge.js';
import { readPriorSourceAdmission, readSourceEvidence } from '../storage/user-memory-records.js';
import { deriveManagedSourceAccess } from './managed-source-access.js';
import { readMemorySnapshot } from './memory-maintenance.js';
import { KnowledgeNotebook, NotebookError } from './notebook.js';
import { initializeNotebookNative } from './notebook-initialization.js';
import type { NotebookPublicationOwner } from './notebook-publication.js';
import { readWorkspaceNotebookSelection } from './notebook-workspace-selection.js';
import { createDefaultScopeKnowledgeSchemaText } from './okf.js';
import {
  readSourcePointers,
  SourceMetadataSchema,
  type SourcePointer,
  type SourcePointerOwner,
  serializeSourcePointer,
  sourceNotebookRoot,
} from './source-pointers.js';

/** Existing scoped owners supply current authority, attribution, Audit and the command receipt boundary. */
export interface SourcePublication {
  /** Native invoking Turn; null means an external model context, never a payload origin. */
  readonly sourceTurnId?: string | null;
  readonly owner: SourcePointerOwner;
  readonly database: NotebookPublicationOwner;
  readonly access: Omit<KnowledgeRetrievalAccess, 'store'> & {
    readonly store?: KnowledgeRetrievalAccess['store'];
  };
  readonly producer: ActorRef & { readonly kind: 'user' | 'agent' | 'integration' };
  readonly requestId: string;
  readonly commandInput: unknown;
  readonly captureChannel: string;
  /** Direct registration supplies its original receipt; maintenance already owns its Turn receipt. */
  readonly receipt?: IdempotentCommandReceipt;
  /** The existing semantic owner can refuse with false or throw its original typed refusal. */
  readonly revalidatePublication: (() => void) | (() => boolean);
}

/** Preserves typed Storage refusal without exposing backend paths or inventing successful bytes. */
function requireStorage<T>(result: StorageResult<T>): T {
  if (result.status === 'ok') return result.value;
  throw new OperationError(
    result.status === 'denied' ? 'workspace_access_denied' : 'knowledge_source_unavailable',
    'Knowledge Source bytes are unavailable.',
    result.status === 'denied' ? 403 : 503
  );
}

/** Resolves the existing scoped database into the exact durable Notebook owner. */
function validateDatabase(input: Pick<SourcePublication, 'owner' | 'database'>): void {
  const database =
    input.database.kind === 'workspace'
      ? input.database.workspaceDb
      : input.database.kind === 'user'
        ? input.database.userDb
        : input.database.coreDb;
  const scope = input.owner.ownerScope;
  if (
    resolve(database.dataRoot) !== resolve(input.owner.dataRoot) ||
    input.database.kind !== scope.kind ||
    (scope.kind === 'workspace' &&
      (input.database.kind !== 'workspace' ||
        input.database.workspaceDb.workspaceId !== scope.workspaceId)) ||
    (scope.kind === 'user' &&
      (input.database.kind !== 'user' || input.database.userDb.userId !== scope.userId))
  )
    throw new NotebookError('invalid_request');
}

/** Prepare only the immutable User or Server pointer blobs. Missing fresh storage still needs the evidence check below. */
export async function prepareScopedSourceRead(owner: SourcePointerOwner) {
  const repositoryPath = join(sourceNotebookRoot(owner), 'notebook.git');
  try {
    await lstat(repositoryPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new NotebookError('recovery_required');
  }
  return new KnowledgeNotebook({ repositoryPath }).preparePublishedRead({ paths: [] });
}

/** Checks established capture identities against the sole published pointer tree, without repairing missing content. */
export function readPublishedSourcePointers(
  owner: SourcePointerOwner,
  database: NotebookPublicationOwner,
  published?: Awaited<ReturnType<typeof prepareScopedSourceRead>>
): ReadonlyMap<string, SourcePointer> {
  validateDatabase({ owner, database });
  const evidence =
    database.kind === 'user'
      ? database.userDb.sourceEvidence
      : readSourceEvidence(
          database.kind === 'workspace' ? database.workspaceDb.sqlite : database.coreDb.sqlite,
          database.kind === 'workspace' ? database.workspaceDb.workspaceId : null
        );
  const selection =
    database.kind === 'workspace'
      ? readWorkspaceNotebookSelection({
          workspaceDb: database.workspaceDb,
          workspaceRoot: join(owner.dataRoot, 'workspaces', database.workspaceDb.workspaceId),
          knowledgeBaseId: readDefaultKnowledgeBaseId({
            dataRoot: owner.dataRoot,
            scope: owner.ownerScope,
          }),
        })
      : undefined;
  const root = sourceNotebookRoot(owner);
  if (!selection && !lstatSync(join(root, 'notebook.git'), { throwIfNoEntry: false })) {
    if (
      lstatSync(root, { throwIfNoEntry: false }) ||
      evidence.captures.length ||
      evidence.initialized
    )
      throw new NotebookError('recovery_required');
    return new Map();
  }
  if (published === null) throw new NotebookError('conflict');
  const pointers = readSourcePointers(owner, undefined, selection, published);
  for (const { resource } of evidence.captures)
    if (
      !resource?.startsWith('knowledge-source:') ||
      !pointers.has(resource.slice('knowledge-source:'.length))
    )
      throw new NotebookError('recovery_required');
  return pointers;
}

/** Captures exact managed originals and publishes their sole SourceSummary through the owning scope head and Audit boundary. */
export async function publishCapturedSource(
  input: SourcePublication,
  sourceInput: z.infer<typeof SourceMetadataSchema>,
  bytes: Uint8Array
): Promise<SourcePointer> {
  const release =
    input.owner.ownerScope.kind === 'workspace'
      ? input.access.store?.enterWorkspaceMutation(input.owner.ownerScope.workspaceId)
      : undefined;
  try {
    admit(true);
    validateDatabase(input);
    const store = input.access.store;
    if (!store) throw new NotebookError('recovery_required');
    const database = input.database;
    let scopedRead =
      database.kind === 'workspace' ? undefined : await prepareScopedSourceRead(input.owner);
    if (database.kind !== 'workspace') admit(true);
    readPublishedSourcePointers(input.owner, database, scopedRead);
    const prior =
      database.kind === 'user'
        ? await readMemorySnapshot(
            database.userDb.dataRoot,
            database.userDb.userId,
            'user.memory-source-prior',
            [input.requestId]
          )
        : readPriorSourceAdmission(
            database.kind === 'workspace' ? database.workspaceDb.sqlite : database.coreDb.sqlite,
            database.kind === 'workspace' ? database.workspaceDb.workspaceId : null,
            input.requestId
          );
    if (database.kind === 'user') admit(true);
    // An admitted capture without its command completion is unknown, never a second capture or inferred success.
    if (prior) {
      const evidence = prior.notebook_admission_json
        ? (JSON.parse(prior.notebook_admission_json) as KnowledgeNotebookAdmission)
        : null;
      if (evidence && evidence.inputDigest !== commandInputHash(input.commandInput))
        throw new IdempotencyKeyConflictError();
      throw new NotebookError('recovery_required');
    }
    if (
      !responsibleUserIdForActor(input.access.actor) ||
      responsibleUserIdForActor(input.producer) !== responsibleUserIdForActor(input.access.actor) ||
      (input.producer.kind === 'integration' &&
        (input.access.actor.kind !== 'integration' ||
          input.producer.id !== input.access.actor.id ||
          input.access.requestActor?.kind !== 'token' ||
          input.access.requestActor.tokenScope !== 'user'))
    )
      throw new NotebookError('invalid_request');
    const source = SourceMetadataSchema.parse(sourceInput);
    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    if (digest !== source.contentDigest || bytes.byteLength > STORAGE_LIMITS.contentBytes)
      throw new NotebookError('invalid_request');
    const knowledgeBaseId = (
      input.database.kind === 'workspace'
        ? readDefaultKnowledgeBaseId
        : initializeDefaultKnowledgeBaseId
    )({
      dataRoot: input.owner.dataRoot,
      scope: input.owner.ownerScope,
    });
    const mounts = readKnowledgeMounts({
      dataRoot: input.owner.dataRoot,
      scope: input.owner.ownerScope,
    });
    // The managed capture namespace must not shadow an already declared external mount.
    if (mounts.some((candidate) => !candidate.default && candidate.name === 'sources'))
      throw new NotebookError('invalid_request');
    const mount = mounts.find((candidate) => candidate.default)!;
    // Initial semantic admission precedes private reads; Storage facts are checked once selected below.
    function admit(revalidateOnly: true): void;
    function admit(revalidateOnly?: false): StorageAccess;
    function admit(revalidateOnly = false): StorageAccess | undefined {
      let allowed = input.revalidatePublication() !== false;
      const access =
        allowed && !revalidateOnly
          ? deriveManagedSourceAccess({
              owner: input.owner,
              knowledgeBaseId,
              mount,
              access: input.access,
              consumer: 'native',
              mode: 'staged-write',
              revalidatePublication: () => {
                allowed = input.revalidatePublication() !== false;
              },
            })
          : null;
      if (!allowed || (!revalidateOnly && !access))
        throw new OperationError(
          'workspace_access_denied',
          'Knowledge Source publication denied.',
          403
        );
      if (!revalidateOnly) return access!;
    }
    admit();
    const notebookRoot = sourceNotebookRoot(input.owner);
    const selection =
      input.database.kind === 'workspace'
        ? readWorkspaceNotebookSelection({
            workspaceDb: input.database.workspaceDb,
            workspaceRoot: join(
              input.owner.dataRoot,
              'workspaces',
              input.database.workspaceDb.workspaceId
            ),
            knowledgeBaseId,
          })
        : undefined;
    let notebook =
      scopedRead?.notebook ??
      selection?.notebook ??
      new KnowledgeNotebook({ repositoryPath: join(notebookRoot, 'notebook.git') });
    if (!selection && !existsSync(join(notebookRoot, 'notebook.git'))) {
      if (existsSync(notebookRoot)) throw new NotebookError('recovery_required');
      const scopeSchemaText = createDefaultScopeKnowledgeSchemaText(new Date().toISOString());
      await initializeNotebookNative(
        {
          notebookRoot,
          owner: input.database,
          initialization: {
            requestId: input.requestId,
            producer: input.access.requestActor
              ? { kind: 'user', id: input.access.requestActor.userId }
              : { kind: 'system', id: 'notebook-initializer', responsibleUserId: null },
            instructionReference: `${input.captureChannel}:${input.requestId}`,
          },
          revalidate: () => {
            admit();
            return {
              scopeSchemaText,
              reviewRequiredPageIds: [],
              registeredSources: new Map(),
              resolvedReferences: new Map(),
            };
          },
        },
        store
      );
      admit();
    }
    if (scopedRead === null) {
      scopedRead = await notebook.preparePublishedRead({ paths: [] });
      notebook = scopedRead.notebook;
    }
    const baseRevision = await notebook.publishedRevisionAsync();
    if (scopedRead) {
      await notebook.assertPublishedAncestryAsync(baseRevision);
      admit();
    }
    if (
      readSourcePointers(
        input.owner,
        scopedRead ? undefined : baseRevision,
        selection,
        scopedRead
      ).has(source.id)
    )
      throw new NotebookError('conflict', baseRevision);
    const root = resolve(notebookRoot, mount.root);
    const path = `sources/${source.id}/original`;
    const destination = join(root, path);
    if (existsSync(destination)) throw new NotebookError('conflict', baseRevision);
    const storage = new LocalStorage({
      mounts: [
        {
          knowledgeBaseId,
          ownerScope: input.owner.ownerScope,
          name: mount.name,
          root,
          managed: true,
        },
      ],
      stagingRoot: join(notebookRoot, '.source-staging'),
    });
    try {
      const { handle } = requireStorage(
        await storage.beginStage({
          access: admit(),
          locator: { ownerScope: input.owner.ownerScope, mount: mount.name, path },
          maxByteLength: bytes.byteLength,
        })
      );
      for (let offset = 0; offset < bytes.byteLength; offset += STORAGE_LIMITS.chunkBytes)
        requireStorage(
          await storage.writeStage({
            access: admit(),
            handle,
            data: Buffer.from(bytes.subarray(offset, offset + STORAGE_LIMITS.chunkBytes)).toString(
              'base64'
            ),
          })
        );
      const staged = requireStorage(await storage.finishStage({ access: admit(), handle }));
      if (
        staged.content.reference.contentDigest !== digest ||
        staged.content.byteLength !== bytes.byteLength
      )
        throw new NotebookError('recovery_required');
      const chunks: Buffer[] = [];
      for (let offset = 0; offset < bytes.byteLength; offset += STORAGE_LIMITS.chunkBytes) {
        const result = requireStorage(
          await storage.readStage({
            access: admit(),
            handle,
            offset,
            length: Math.min(STORAGE_LIMITS.chunkBytes, bytes.byteLength - offset),
          })
        );
        chunks.push(Buffer.from(result.data, 'base64'));
      }
      const content = serializeSourcePointer({
        owner: input.owner,
        source,
        ...(selection ? { workspaceSelection: selection } : {}),
        fields: {
          contentRef: KnowledgeContentReferenceSchema.parse(staged.content.reference),
          byteLength: staged.content.byteLength,
          mediaType: staged.content.mediaType,
          sourceKind: source.kind,
          uri: source.uri,
          capturedAt: source.capturedAt,
          captureChannel: input.captureChannel,
          originatingThreadId: source.originatingThreadId,
          originatingTurnId: source.originatingTurnId,
          originatingFileId: source.originatingFileId,
        },
      });
      const metadata = {
        summary: `Capture Source: ${source.title}`,
        changeRequest: {
          requestId: input.requestId,
          inputDigest: commandInputHash(input.commandInput),
        },
        producer: input.producer,
        authority: {
          kind: 'direct' as const,
          instructionReference: `${input.captureChannel}:${input.requestId}`,
        },
        sourceReferences: [],
        externallyInfluenced: await notebookWriteInfluence({
          notebook,
          baseRevision,
          producer: input.producer,
          store,
          ...(input.sourceTurnId !== undefined ? { sourceTurnId: input.sourceTurnId } : {}),
        }),
      };
      const revalidateInfluence = async () => {
        if (
          !metadata.externallyInfluenced &&
          (await notebookWriteInfluence({
            notebook,
            baseRevision,
            producer: input.producer,
            store,
            ...(input.sourceTurnId !== undefined ? { sourceTurnId: input.sourceTurnId } : {}),
          }))
        )
          throw new NotebookError('conflict');
      };
      const candidateRevision = await notebook.prepareSourcePointersAsync({
        baseRevision,
        changes: { [source.id]: content },
        metadata,
      });
      const evidence: KnowledgeNotebookAdmission = {
        ownerScope: input.owner.ownerScope,
        requestId: input.requestId,
        inputDigest: metadata.changeRequest.inputDigest,
        baseRevision,
        candidateRevision,
        producer: metadata.producer,
        authority: metadata.authority,
        sourceReferences: [],
      };
      const audit = async (action: string): Promise<void> => {
        const event = {
          requestId: input.requestId,
          actor: input.producer,
          category: 'knowledge' as const,
          action,
          resource: `knowledge-source:${source.id}`,
          outcome: 'succeeded' as const,
          summary: 'Source captured under current Knowledge authority.',
          notebookAdmission: evidence,
        };
        if (input.database.kind === 'workspace') throw new NotebookError('invalid_request');
        const db = input.database.kind === 'user' ? input.database.userDb : input.database.coreDb;
        const prepared = prepareAuditEvent({ ...event, workspaceId: null });
        if (db.scope === 'user' && action === input.captureChannel) {
          if (!input.receipt) throw new NotebookError('recovery_required');
          const { responseKind, ...record } = input.receipt;
          return store.commitScopedNotebookStage(db, {
            kind: 'complete',
            event: prepared,
            receipt: { ...record, response: { kind: responseKind, id: source.id } },
          });
        }
        await store.commitScopedNotebookStage(
          db,
          { kind: 'audit', event: prepared },
          action === 'knowledge.notebook.admit'
            ? () => {
                admit();
              }
            : undefined,
          action === 'knowledge.notebook.admit' ? revalidateInfluence : undefined
        );
      };
      const workspaceDb =
        input.database.kind === 'workspace' ? input.database.workspaceDb : undefined;
      const nextHead =
        workspaceDb && selection
          ? await prepareWorkspaceKnowledgeSelection({
              db: workspaceDb,
              workspaceRoot: join(input.owner.dataRoot, 'workspaces', workspaceDb.workspaceId),
              notebook,
              knowledgeBaseId,
              notebookCommit: candidateRevision,
              schemaText: selection.scopeSchemaText,
            })
          : undefined;
      admit();
      if (workspaceDb && selection && nextHead) {
        const revalidatePublication = (): void => {
          admit();
          const current = readWorkspaceNotebookSelection({
            workspaceDb,
            workspaceRoot: join(input.owner.dataRoot, 'workspaces', workspaceDb.workspaceId),
            knowledgeBaseId,
          });
          if (
            !isDeepStrictEqual(current.head, selection.head) ||
            current.scopeSchemaText !== selection.scopeSchemaText
          )
            throw new NotebookError('conflict');
        };
        await revalidateInfluence();
        revalidatePublication();
        ensureCanonicalDirectory(dirname(destination));
        writeFileAtomic(destination, Buffer.concat(chunks));
        const receipt = input.receipt;
        const receiptRecord = receipt
          ? {
              key: receipt.key,
              command: receipt.command,
              requestId: receipt.requestId,
              scope: receipt.scope,
              inputHash: receipt.inputHash,
              createdAt: receipt.createdAt,
              expiresAt: receipt.expiresAt,
              response: { kind: receipt.responseKind, id: source.id },
            }
          : undefined;
        if (!input.access.store) throw new NotebookError('recovery_required');
        await input.access.store.commitWorkspaceKnowledge({
          workspaceDb,
          expectedHead: selection.head,
          nextHead,
          audits: ['knowledge.notebook.admit', input.captureChannel].map((action) =>
            prepareAuditEvent({
              workspaceId: workspaceDb.workspaceId,
              requestId: input.requestId,
              actor: input.producer,
              category: 'knowledge',
              action,
              resource: `knowledge-source:${source.id}`,
              outcome: 'succeeded',
              summary: 'Source captured under current Knowledge authority.',
              notebookAdmission: evidence,
            })
          ),
          ...(receiptRecord ? { receipt: receiptRecord } : {}),
          revalidateInfluence,
          revalidatePublication,
        });
        admit();
        const published = readWorkspaceNotebookSelection({
          workspaceDb,
          workspaceRoot: join(input.owner.dataRoot, 'workspaces', workspaceDb.workspaceId),
          knowledgeBaseId,
        });
        return readSourcePointers(input.owner, undefined, published).get(source.id)!;
      }
      ensureCanonicalDirectory(dirname(destination));
      writeFileAtomic(destination, Buffer.concat(chunks));
      await audit('knowledge.notebook.admit');
      admit();
      await notebook.publishAsync({
        baseRevision,
        candidateRevision,
        revalidateInfluence,
        beforePublish: () => {
          admit(true);
        },
      });
      await audit(input.captureChannel);
      if (database.kind === 'server' && input.receipt) {
        // Settle the completed capture before checking current authority for the readback.
        const { responseKind, ...record } = input.receipt;
        await store.commitScopedNotebookStage(database.coreDb, {
          kind: 'receipt',
          receipt: { ...record, response: { kind: responseKind, id: source.id } },
        });
        admit(true);
      }
      const published = await notebook.preparePublishedRead({ paths: [] });
      admit();
      return readSourcePointers(input.owner, undefined, undefined, published).get(source.id)!;
    } finally {
      await storage.close();
    }
  } finally {
    release?.();
  }
}
