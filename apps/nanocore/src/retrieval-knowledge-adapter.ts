import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import {
  type ActorRef,
  KnowledgeBaseIdSchema,
  ReferenceScopeIdSchema,
  RetrievalTraceReferenceSchema,
  responsibleUserIdForActor,
  WorkspaceIdSchema,
  workspaceIdForOwner,
} from '@openkit/protocol';
import { KnowledgeQueryContextSchema } from '@openkit/protocol/retained';
import { assertCanonicalDirectory } from '@openkit/storage';
import { parseDocument } from 'yaml';
import type { Actor, ThreadPolicyActor } from './auth/identity.js';
import {
  currentWorkspaceAuthority,
  isCurrentDeploymentAdministrator,
  isWorkspaceOperationAuthorized,
} from './auth/operation-authorizer.js';
import { canDiscloseThreadToAudience, isThreadVisible } from './auth/thread-visibility.js';
import {
  readDefaultKnowledgeBaseId,
  readDefaultKnowledgeBaseIdAsync,
} from './config/knowledge-base.js';
import { findAssistantTimeline } from './internal-agents/assistant-timeline.js';
import {
  admitMemoryContext,
  memoryPageFacts,
  readMemoryUser,
} from './knowledge/memory-lifecycle.js';
import { readMemorySuppressions } from './knowledge/memory-maintenance.js';
import { KnowledgeNotebook, NotebookError } from './knowledge/notebook.js';
import {
  currentWorkspaceNotebookRead,
  prepareWorkspaceNotebookRead,
  type WorkspaceNotebookRead,
} from './knowledge/notebook-index-source.js';
import {
  prepareWorkspaceNotebookReads,
  readWorkspaceNotebookSelection,
  verifyPreparedWorkspaceNotebookSelectionAsync,
  type WorkspaceNotebookSelection,
} from './knowledge/notebook-workspace-selection.js';
import {
  type KnowledgePageReferenceProof,
  parseKnowledgePageSourceReference,
  parseOkfDocument,
  parseScopeKnowledgeSchema,
  resolveRegisteredKnowledgeSourceReference,
  type ScopeKnowledgeSchema,
  stringFrontmatterField,
  stringListFrontmatterField,
  validateScopeKnowledgeSchema,
} from './knowledge/okf.js';
import { admitUserMemorySources } from './knowledge/scoped-knowledge-sources.js';
import {
  pinScopedNotebook,
  prepareScopedNotebookReader,
  resolveScopedNotebookOwner,
} from './knowledge/scoped-notebook-owner.js';
import {
  admitsServerKnowledge,
  readServerKnowledgeSourceMetadata,
} from './knowledge/server-knowledge-owner.js';
import {
  resolveWorkspaceKnowledgeReferenceProofsSteps,
  verifyKnowledgeProposalWorkHistorySteps,
} from './knowledge-source-authority.js';
import type { NativeProductReads } from './lib/native-product-reads.js';
import type { FsStore } from './lib/store.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from './operation-error.js';
import type { RetrievalDocument, RetrievalScope } from './retrieval-service.js';
import {
  type RecordedWorkerContextHandoffRead,
  readWorkspaceTurnContextHandoffs,
  withWorkerContextHandoffs,
  withWorkerContextHandoffsAndReader,
} from './storage/context-handoff-snapshots.js';
import { decodeControlKnowledgeHeadRow } from './storage/control-store-knowledge-heads.js';
import { getControlStoreWorkerClient } from './storage/control-store-worker-client.js';
import { type CoreDb, openAdmittedWorkspaceReadDb, type WorkspaceDb } from './storage/db.js';
import { readDataRootLayoutMarker, userDbPath, workspaceDbPath } from './storage/fs-layout.js';
import type { MemoryUser } from './storage/user-memory-records.js';

/** Current borrowed-read source and destination authority supplied by native operation assembly. */
export interface NativeKnowledgeRetrievalAccess {
  store: NativeProductReads;
  coreDb?: CoreDb | undefined;
  actor: ActorRef;
  requestActor?: Actor | undefined;
  /** Actual current administrator credential retained by trusted native Worker admission. */
  serverKnowledgeActor?: Actor | undefined;
  outputThreadId?: string | undefined;
  /** Existing querying Turn, supplied only by trusted execution assembly. */
  outputTurnId?: string | undefined;
  /** Exact admitted Worker subject supplied only by trusted native context preparation. */
  resourcePolicyActor?: ThreadPolicyActor | undefined;
  /** Actual admitted Workspace connection for native same-owner read/compute; lifetime stays with its caller. */
  workspaceDb?: WorkspaceDb | undefined;
  /** Verified User evidence for this authenticated Memory operation. */
  userDb?: MemoryUser | undefined;
  /** Prepared Git objects for this Memory query only. */
  memoryRead?: Awaited<ReturnType<typeof prepareAuthorizedMemoryRead>> | undefined;
}

/** Current source and destination authority supplied by trusted host operation assembly. */
export interface KnowledgeRetrievalAccess extends Omit<NativeKnowledgeRetrievalAccess, 'store'> {
  store: FsStore;
}
/** Checks the existing Server owner without opening a notebook, Source or derived index. */
export function canReadServerKnowledge(input: {
  readonly access: NativeKnowledgeRetrievalAccess;
}): boolean {
  const actor = input.access.serverKnowledgeActor ?? input.access.requestActor;
  return Boolean(
    input.access.coreDb &&
      actor &&
      actor.userId === responsibleUserIdForActor(input.access.actor) &&
      admitsServerKnowledge({ coreDb: input.access.coreDb, actor })
  );
}

/** Rechecks Server admission alongside the actual querying Workspace and output audience. */
export function admitServerKnowledgeRetrieval(input: NativeTarget): void {
  admitKnowledgeRetrieval(input);
  if (
    !canReadServerKnowledge(input) ||
    resolve(input.access.coreDb!.dataRoot) !== resolve(input.dataRoot) ||
    !input.access.store.getDataRoot() ||
    resolve(input.access.store.getDataRoot()!) !== resolve(input.dataRoot)
  )
    throw new OperationError('workspace_access_denied', 'Server Knowledge access denied.', 403);
}

/** Reads exact Server Git pages and their same-scope literal/page Source closure under current authority. */
export function readAuthorizedServerNotebookPages(input: NativeTarget) {
  admitServerKnowledgeRetrieval(input);
  const context = {
    coreDb: input.access.coreDb!,
    actor: input.access.serverKnowledgeActor ?? input.access.requestActor,
  };
  const owner = resolveScopedNotebookOwner({ ...context, target: { kind: 'server' } });
  const knowledgeBaseId = readDefaultKnowledgeBaseId({
    dataRoot: input.dataRoot,
    scope: { kind: 'server' },
  });
  const pageScopeId = `page/server/${knowledgeBaseId}`;
  const pin = pinScopedNotebook({ ...context, target: { kind: 'server' } });
  const current = pin.read().files;
  const notebook = new KnowledgeNotebook({
    repositoryPath: join(owner.notebookRoot, 'notebook.git'),
  });
  const notebookRevision = input.notebookRevision ?? pin.notebookRevision;
  if (input.notebookRevision) notebook.history({ revision: notebookRevision, limit: 1 });
  const files =
    notebookRevision === pin.notebookRevision
      ? current
      : notebook.readRevision(notebookRevision).files;
  const scopeSchemaText = readFileSync(
    join(owner.notebookRoot, 'schema', 'scope-schema.yaml'),
    'utf8'
  );
  const schema = parseScopeKnowledgeSchema(scopeSchemaText);
  if (!schema.ok) throw new NotebookError('recovery_required');
  const registeredSources = new Map<string, string | null>();
  const proofs = new Map<string, KnowledgePageReferenceProof>();
  const eligible = (
    id: string,
    content: string,
    selected: Readonly<Record<string, string>>,
    visiting: ReadonlySet<string>
  ): boolean => {
    if (visiting.has(id)) return false;
    const parsed = parseOkfDocument({ path: `${id}.md`, content });
    if (!parsed.ok) return false;
    if (!parsed.document.reserved) {
      const report = validateScopeKnowledgeSchema(parsed.document, schema.schema, {
        kind: 'server',
      });
      if (report.conformance !== 'scope-schema-valid' || report.errors.length) return false;
    }
    const sensitivity = stringFrontmatterField(parsed.document, 'sensitivity');
    if (
      sensitivity === 'restricted' ||
      sensitivity === 'confidential' ||
      (parsed.document.frontmatter.sensitivity !== undefined &&
        !schema.schema.allowedSensitivities.includes(sensitivity ?? ''))
    )
      return false;
    const declaredRefs = stringListFrontmatterField(parsed.document, 'source_refs');
    if (
      declaredRefs === null &&
      (!parsed.document.reserved || parsed.document.frontmatter.source_refs !== undefined)
    )
      return false;
    const refs = declaredRefs ?? [];
    const next = new Set([...visiting, id]);
    for (const reference of refs) {
      if (reference.startsWith('source:')) {
        const { targetId } = resolveRegisteredKnowledgeSourceReference(
          reference,
          registeredSources
        );
        if (!targetId) return false;
        const source = readServerKnowledgeSourceMetadata(context, targetId);
        if (!source) return false;
        registeredSources.set(targetId, source.contentDigest);
        if (!resolveRegisteredKnowledgeSourceReference(reference, registeredSources).resolved)
          return false;
      } else if (reference.startsWith('openkit:')) {
        const parsedReference = parseKnowledgePageSourceReference(reference, pageScopeId);
        const sourceId = parsedReference?.reference.objectId;
        const source = sourceId ? selected[`${sourceId}.md`] : undefined;
        if (
          !parsedReference ||
          !sourceId ||
          source === undefined ||
          (parsedReference.contentDigest && digest(source) !== parsedReference.contentDigest) ||
          !eligible(sourceId, source, selected, next)
        )
          return false;
        // A retained reference cannot bypass a later restriction on its current source page.
        const currentSource = current[`${sourceId}.md`];
        if (
          selected !== current &&
          currentSource !== undefined &&
          !eligible(sourceId, currentSource, current, new Set())
        )
          return false;
      } else return false;
    }
    proofs.set(id, {
      knowledgePageId: id,
      contentDigest: digest(content),
      sourceReferences: [...new Set(refs)].sort(),
      resolvedReferences: new Set(refs),
    });
    return true;
  };
  const ids =
    input.pageIds ??
    Object.keys(files)
      .filter((path) => !['index.md', 'log.md'].includes(basename(path)))
      .map((path) => path.slice(0, -3))
      .sort();
  const pages: AuthorizedWorkspaceNotebookPage[] = [];
  for (const id of ids) {
    const content = files[`${id}.md`];
    if (
      content === undefined ||
      (current[`${id}.md`] !== undefined &&
        !eligible(id, current[`${id}.md`]!, current, new Set())) ||
      !eligible(id, content, files, new Set())
    ) {
      if (input.pageIds)
        throw new OperationError('workspace_access_denied', 'Knowledge page is unavailable.', 403);
      continue;
    }
    pages.push({ id, path: `${id}.md`, content, contentDigest: digest(content) });
  }
  admitServerKnowledgeRetrieval(input);
  const selectedIds = new Set(pages.map(({ id }) => id));
  return {
    knowledgeBaseId,
    notebookRevision,
    externallyInfluenced: notebook.inspectRevision(notebookRevision).metadata.externallyInfluenced,
    pages,
    scopeSchemaText,
    registeredSources,
    referenceProofs: new Map([...proofs].filter(([id]) => selectedIds.has(id))),
  };
}

/** Verifies exact Agent page bytes against their introducing published commit, not a model-authored label. */
export function knowledgePageDelegated(
  input: Target,
  pageId: string,
  content: string,
  sourceScope: 'workspace' | 'server' | 'user' = 'workspace'
): boolean {
  if (sourceScope === 'user') admitUserMemoryRetrieval(input);
  else if (sourceScope === 'server') admitServerKnowledgeRetrieval(input);
  else admitKnowledgeRetrieval(input);
  const workspace = sourceScope === 'workspace' ? pinNotebook(input) : undefined;
  const prepared = sourceScope === 'user' ? input.access.memoryRead : undefined;
  const repositoryPath =
    sourceScope === 'user'
      ? join(
          resolveScopedNotebookOwner({
            coreDb: input.access.coreDb!,
            actor: input.access.requestActor,
            target: { kind: 'user' },
          }).notebookRoot,
          'notebook.git'
        )
      : join(input.dataRoot, 'server', 'knowledge', 'notebook.git');
  prepared?.published.current(repositoryPath);
  const notebook =
    workspace?.notebook ??
    prepared?.published.notebook ??
    new KnowledgeNotebook({ repositoryPath });
  const revision =
    input.notebookRevision ??
    workspace?.notebookRevision ??
    prepared?.published.revision ??
    notebook.publishedRevision();
  if (revision !== prepared?.selected) notebook.history({ revision, limit: 1 });
  let record = notebook.inspectRevision(revision);
  const path = `${pageId}.md`;
  const blob = record.entries[path];
  if (!blob || notebook.readRevision(revision, [path]).files[path] !== content) return false;
  while (record.parentRevision) {
    const parent = notebook.inspectRevision(record.parentRevision);
    if (parent.entries[path] !== blob) break;
    record = parent;
  }
  // Native Review publishes the exact proposal commit; published ancestry proves that boundary without relabeling its bytes.
  return (
    (record.metadata.producer.kind === 'agent' ||
      record.metadata.producer.kind === 'integration') &&
    record.metadata.producer.responsibleUserId !== null &&
    (sourceScope !== 'user' ||
      record.metadata.producer.responsibleUserId === input.access.requestActor!.userId) &&
    (record.metadata.authority.kind === 'delegated' ||
      record.metadata.authority.kind === 'direct' ||
      record.metadata.authority.kind === 'proposal')
  );
}

/** Memory search requires current self authority and an actual private Assistant output Timeline. */
export type UserMemoryRetrievalAccess = KnowledgeRetrievalAccess & {
  coreDb: CoreDb;
  userDb: MemoryUser;
  requestActor: Actor;
  outputThreadId: string;
};
interface NativeTarget {
  /** Content loaded for this synchronous disclosure boundary only; never a retained permission. */
  notebookRead?: WorkspaceNotebookRead | undefined;
  /** Workspace metadata already verified on the Storage Read Worker in this admitted turn (MT-05). */
  verifiedWorkspaceMetadata?: { readonly id: string; readonly importedFrom?: unknown } | undefined;
  /** Refuses a changed head instead of doing synchronous Git work on an asynchronous list path. */
  requirePreparedMatch?: boolean;
  dataRoot: string;
  workspaceId: string;
  access: NativeKnowledgeRetrievalAccess;
  /** Exact already selected published commit; omitted only at initial request admission. */
  notebookRevision?: string | undefined;
  /** Restricts proof reads to exact selected identities when the caller already has a selection. */
  pageIds?: readonly string[] | undefined;
  /** The private apply command's admitted read-set observer for strict completed-work proof. */
  readNativeBackendHandoff?: Parameters<
    typeof verifyKnowledgeProposalWorkHistorySteps
  >[0]['readNativeBackendHandoff'];
}

interface Target extends Omit<NativeTarget, 'access'> {
  access: KnowledgeRetrievalAccess;
}

/** Checks current self and private output authority without requiring an existing User notebook. */
export function admitUserMemoryCaller(input: NativeTarget): void {
  const { access } = input;
  try {
    if (
      !access.coreDb ||
      !access.requestActor ||
      access.actor.kind !== 'user' ||
      access.actor.id !== access.requestActor.userId ||
      !access.outputThreadId ||
      resolve(access.coreDb.dataRoot) !== resolve(input.dataRoot) ||
      !access.store.getDataRoot() ||
      resolve(access.store.getDataRoot()!) !== resolve(input.dataRoot)
    )
      throw new Error('Memory owner unavailable.');
    resolveScopedNotebookOwner({
      coreDb: access.coreDb,
      actor: access.requestActor,
      target: { kind: 'user' },
    });
    if (access.userDb)
      admitMemoryContext({
        coreDb: access.coreDb,
        actor: access.requestActor,
        userDb: access.userDb,
      });
    const timeline = findAssistantTimeline(
      access.store,
      input.workspaceId,
      access.requestActor.userId
    );
    if (!timeline || timeline.id !== access.outputThreadId)
      throw new Error('Private Timeline unavailable.');
    admitKnowledgeRetrieval(input);
    resolveKnowledgeQueryContext(input);
  } catch (cause) {
    throw new OperationError('memory_access_denied', 'Memory retrieval access denied.', 403, {
      cause,
    });
  }
}

/** Read admission also requires the established User KB; reads never create a notebook or identity. */
export function admitUserMemoryRetrieval(input: NativeTarget): void {
  admitUserMemoryCaller(input);
  try {
    ReferenceScopeIdSchema.parse(
      `page/user/${input.access.requestActor!.userId}/${readDefaultKnowledgeBaseId({ dataRoot: input.dataRoot, scope: { kind: 'user', userId: input.access.requestActor!.userId } })}`
    );
  } catch (cause) {
    throw new OperationError('memory_access_denied', 'Memory retrieval access denied.', 403, {
      cause,
    });
  }
}

/** Prepare an existing-only self projection. The synchronous reader still checks current admission. */
export async function prepareAuthorizedMemoryUser(input: Target): Promise<MemoryUser> {
  admitUserMemoryRetrieval(input);
  const actor = input.access.requestActor!;
  const userDb = await readMemoryUser(input.dataRoot, actor.userId);
  admitUserMemoryRetrieval({ ...input, access: { ...input.access, userDb } });
  return userDb;
}

/** Retrieval reads one published revision and fails if the ref moves; an ask's prepared read is reused. */
prepareAuthorizedMemoryUser.forRetrieval = async (input: Target) => {
  const userDb = await prepareAuthorizedMemoryUser(input);
  const memoryRead =
    input.access.memoryRead ??
    (await prepareAuthorizedMemoryRead({ ...input, access: { ...input.access, userDb } }, false));
  return { userDb, memoryRead };
};

/** An ask reads one pinned revision while other pages are published; it compares the pages it read against `head` when it accepts the answer. */
prepareAuthorizedMemoryUser.forAsk = async (input: Target) => {
  const userDb = await prepareAuthorizedMemoryUser(input);
  const memoryRead = await prepareAuthorizedMemoryRead(
    { ...input, access: { ...input.access, userDb } },
    true
  );
  return { userDb, memoryRead };
};

/** Bind immutable Memory data to this request. Admission and suppression remain live. */
async function prepareAuthorizedMemoryRead(input: Target, pinned: boolean) {
  admitUserMemoryRetrieval(input);
  const owner = admitMemoryContext({
    coreDb: input.access.coreDb!,
    actor: input.access.requestActor!,
    userDb: input.access.userDb!,
  });
  const repositoryPath = join(owner.notebookRoot, 'notebook.git');
  const git = new KnowledgeNotebook({ repositoryPath });
  const published = await (pinned ? git.preparePinnedRead() : git.preparePublishedRead());
  const { notebook } = published;
  const reader = await prepareScopedNotebookReader(owner.context, notebook, published.revision);
  const selected = input.notebookRevision ?? published.revision;
  if (selected !== published.revision) {
    await notebook.assertPublishedAncestryAsync(selected);
    await notebook.preloadRevisionAsync(selected);
  }
  // Delegation is proved by the introducing commit. Load only the parent records
  // needed to trace unchanged delegated blobs, leaving the authority check at use.
  const { files } = await notebook.readRevisionAsync(selected);
  const paths = new Set(
    Object.entries(files).flatMap(([path, content]) => {
      const document = parseOkfDocument({ path, content }).document;
      return document && stringFrontmatterField(document, 'review_state') === 'delegated'
        ? [path]
        : [];
    })
  );
  let record = await notebook.inspectRevisionAsync(selected);
  while (paths.size && record.parentRevision) {
    const parent = await notebook.inspectRevisionAsync(record.parentRevision);
    for (const path of paths) if (parent.entries[path] !== record.entries[path]) paths.delete(path);
    record = parent;
  }
  admitUserMemoryRetrieval(input);
  published.current(repositoryPath);
  return { published, reader, selected, head: () => published.head(repositoryPath) };
}

/** Reads exact published User pages after current self, private audience, schema, Source integrity and page-id suppression admission. */
export function readAuthorizedUserMemoryPages(input: NativeTarget) {
  admitUserMemoryRetrieval(input);
  const coreDb = input.access.coreDb!;
  const actor = input.access.requestActor!;
  const owner = resolveScopedNotebookOwner({ coreDb, actor, target: { kind: 'user' } });
  const knowledgeBaseId = readDefaultKnowledgeBaseId({
    dataRoot: input.dataRoot,
    scope: { kind: 'user', userId: actor.userId },
  });
  const userRoot = join(input.dataRoot, 'users', actor.userId);
  try {
    const userDb = input.access.userDb;
    for (const path of [
      input.dataRoot,
      join(input.dataRoot, 'users'),
      userRoot,
      join(userRoot, 'db'),
    ])
      assertCanonicalDirectory(path);
    const path = userDbPath(input.dataRoot, actor.userId);
    const file = lstatSync(path);
    if (!file.isFile() || file.isSymbolicLink() || !userDb)
      throw new NotebookError('recovery_required');
    const prepared = input.access.memoryRead;
    const context = { coreDb, actor, userDb, published: prepared?.published };
    admitMemoryContext(context);
    const repositoryPath = join(owner.notebookRoot, 'notebook.git');
    prepared?.published.current(repositoryPath);
    const pin = prepared?.reader ?? pinScopedNotebook({ coreDb, actor, target: { kind: 'user' } });
    const current = pin.read().files;
    const notebook = prepared?.published.notebook ?? new KnowledgeNotebook({ repositoryPath });
    const notebookRevision = input.notebookRevision ?? pin.notebookRevision;
    if (input.notebookRevision && notebookRevision !== prepared?.selected)
      notebook.history({ revision: notebookRevision, limit: 1 });
    const files =
      notebookRevision === pin.notebookRevision
        ? current
        : notebook.readRevision(notebookRevision).files;
    const scopeSchemaText = readFileSync(
      join(owner.notebookRoot, 'schema', 'scope-schema.yaml'),
      'utf8'
    );
    const schema = parseScopeKnowledgeSchema(scopeSchemaText);
    if (!schema.ok) throw new NotebookError('recovery_required');
    // No User Conflict producer is joined. Never reinterpret Workspace rows as User authority.
    const conflicts = join(owner.notebookRoot, 'conflicts');
    if (lstatSync(conflicts, { throwIfNoEntry: false })) {
      assertCanonicalDirectory(conflicts);
      if (readdirSync(conflicts).length) throw new NotebookError('recovery_required');
    }
    const suppressed = new Set(
      readMemorySuppressions(owner.notebookRoot, actor.userId).map(({ payload }) => payload.pageId)
    );
    const registeredSources = new Map<string, string | null>();
    const eligible = (id: string, content: string) => {
      if (id === 'index' && input.pageIds?.includes('index')) {
        // The existing User overview is navigation only. Until explicitly cleaned, a forgotten
        // page can still have prose in that root; withhold it rather than leak suppressed content.
        const parsed = parseOkfDocument({ path: 'index.md', content });
        if (suppressed.size || !parsed.ok || !parsed.document.reserved) return false;
        const refs = stringListFrontmatterField(parsed.document, 'source_refs');
        return refs === null
          ? !Object.hasOwn(parsed.document.frontmatter, 'source_refs')
          : refs.length === 0;
      }
      if (suppressed.has(id) || !memoryPageFacts(`${id}.md`, content)) return false;
      const parsed = parseOkfDocument({ path: `${id}.md`, content });
      if (!parsed.ok) throw new NotebookError('recovery_required');
      const report = validateScopeKnowledgeSchema(parsed.document, schema.schema, owner.ownerScope);
      if (report.conformance !== 'scope-schema-valid' || report.errors.length)
        throw new NotebookError('recovery_required');
      try {
        const admitted = admitUserMemorySources(context, { [`${id}.md`]: content });
        for (const [sourceId, sourceDigest] of admitted.registeredSources)
          registeredSources.set(sourceId, sourceDigest);
      } catch (error) {
        if (error instanceof NotebookError && error.code === 'invalid_request') return false;
        throw error;
      }
      return true;
    };
    const ids =
      input.pageIds ??
      Object.keys(files)
        .filter((path) => !['index.md', 'log.md'].includes(basename(path)))
        .map((path) => path.slice(0, -3))
        .sort();
    const pages: AuthorizedWorkspaceNotebookPage[] = [];
    for (const id of ids) {
      const content = files[`${id}.md`];
      if (
        content === undefined ||
        !eligible(id, content) ||
        (current[`${id}.md`] !== undefined && !eligible(id, current[`${id}.md`]!))
      ) {
        if (input.pageIds)
          throw new OperationError('memory_access_denied', 'Memory page is unavailable.', 403);
        continue;
      }
      pages.push({ id, path: `${id}.md`, content, contentDigest: digest(content) });
    }
    admitUserMemoryRetrieval(input);
    return {
      knowledgeBaseId,
      notebookRevision,
      externallyInfluenced:
        notebook.inspectRevision(notebookRevision).metadata.externallyInfluenced,
      pages,
      scopeSchemaText,
      registeredSources,
      referenceProofs: new Map<string, KnowledgePageReferenceProof>(
        pages.map(({ id, content, contentDigest }) => {
          const refs = [
            ...new Set(
              stringListFrontmatterField(
                parseOkfDocument({ path: `${id}.md`, content }).document!,
                'source_refs'
              ) ?? []
            ),
          ].sort();
          return [
            id,
            {
              knowledgePageId: id,
              contentDigest,
              sourceReferences: refs,
              resolvedReferences: new Set(refs),
            },
          ];
        })
      ),
    };
  } catch (error) {
    if (error instanceof OperationError || error instanceof NotebookError) throw error;
    throw new NotebookError('recovery_required');
  }
}
/** Resolves trusted query lineage before any source inventory or kernel access. */
export function resolveKnowledgeQueryContext(input: NativeTarget) {
  const steps = resolveKnowledgeQueryContextSteps(input);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** Runs the same complete owner predicate in released contributions for native preparation. */
export function* resolveKnowledgeQueryContextSteps(
  input: NativeTarget
): Generator<void, ReturnType<typeof KnowledgeQueryContextSchema.parse>, void> {
  const { access, workspaceId } = input;
  try {
    if (!workspaceId || !access.actor) throw new Error('Missing query owner.');
    if (input.verifiedWorkspaceMetadata?.id === workspaceId) {
      const storeWithAck = input.access.store as Partial<FsStore>;
      if (typeof storeWithAck.assertWorkspacePublicationAcknowledged === 'function') {
        storeWithAck.assertWorkspacePublicationAcknowledged(workspaceId);
      } else {
        input.access.store.getWorkspace(workspaceId);
      }
    } else {
      input.access.store.getWorkspace(workspaceId);
    }
    WorkspaceIdSchema.parse(workspaceId);
    if (access.outputTurnId && !access.outputThreadId) throw new Error('Turn without Thread.');
    if (access.outputThreadId) {
      const thread = access.store.getThread(workspaceId, access.outputThreadId);
      if (workspaceIdForOwner(thread.owner) !== workspaceId)
        throw new Error('Wrong Thread Workspace.');
      const scopeId = access.outputTurnId
        ? `retrieval-trace/turn/${workspaceId}/${access.outputThreadId}/${access.outputTurnId}`
        : `retrieval-trace/thread/${workspaceId}/${access.outputThreadId}`;
      RetrievalTraceReferenceSchema.shape.scopeId.parse(scopeId);
      if (access.outputTurnId) {
        const turn = yield* access.store.getTurnByIdSteps(access.outputTurnId);
        if (
          workspaceIdForOwner(turn.owner) !== workspaceId ||
          turn.threadId !== access.outputThreadId
        )
          throw new Error('Wrong Turn lineage.');
      }
    }
    return KnowledgeQueryContextSchema.parse({
      serverId: readDataRootLayoutMarker(input.dataRoot).deploymentId,
      workspaceId,
      actor: access.actor,
      ...(access.outputThreadId ? { threadId: access.outputThreadId } : {}),
      ...(access.outputTurnId ? { turnId: access.outputTurnId } : {}),
    });
  } catch (cause) {
    throw new OperationError(
      'invalid_request',
      'Knowledge query context is missing or contradictory.',
      400,
      { cause }
    );
  }
}
/** Rechecks live membership, credentials and Policy before opening a named generation; missing Core is unavailable and current-fact failures propagate. */
export function admitKnowledgeRetrieval(input: Pick<NativeTarget, 'workspaceId' | 'access'>): void {
  const { access, workspaceId } = input;
  if (!access.coreDb)
    throw new OperationError('recovery_required', 'Knowledge authority is unavailable.', 503);
  if (access.requestActor && access.requestActor.userId !== responsibleUserIdForActor(access.actor))
    throw new OperationError('workspace_access_denied', 'Knowledge retrieval access denied.', 403);
  const allowed = access.requestActor
    ? isWorkspaceOperationAuthorized(access.coreDb, access.requestActor, workspaceId, {
        mutating: false,
        policyOperation: 'knowledge.read',
      })
    : currentWorkspaceAuthority(
        access.coreDb,
        workspaceId,
        access.actor,
        'knowledge.read',
        true,
        undefined,
        { dependencyFailure: 'throw' }
      ) !== null;
  if (!allowed || (access.outputThreadId && !threadReadable(input, access.outputThreadId)))
    throw new OperationError('workspace_access_denied', 'Knowledge retrieval access denied.', 403);
}
/** Checks Thread source/destination audience after current Workspace and credential admission. */
export function threadReadable(
  input: Pick<NativeTarget, 'workspaceId' | 'access'>,
  threadId: string
): boolean {
  const { access, workspaceId } = input;
  try {
    const administrator = access.requestActor
      ? access.coreDb
        ? isCurrentDeploymentAdministrator(access.coreDb, access.requestActor)
        : false
      : false;
    const thread = access.store.getThread(workspaceId, threadId);
    if (
      !isThreadVisible(
        access.store,
        thread,
        responsibleUserIdForActor(access.actor) ?? undefined,
        administrator,
        'thread.read',
        access.resourcePolicyActor
      )
    )
      return false;
    if (!access.outputThreadId) return true;
    return canDiscloseThreadToAudience(
      access.store,
      thread,
      access.store.getThread(workspaceId, access.outputThreadId)
    );
  } catch {
    return false;
  }
}
/**
 * Checks current registered Source audience and origin lineage after current Workspace/credential admission.
 * This predicate admits identity disclosure only; it grants no publication permission or byte-integrity proof.
 */
export function knowledgeSourceAudienceReadable(
  input: Pick<NativeTarget, 'workspaceId' | 'access'>,
  sourceId: string
): boolean {
  const steps = knowledgeSourceAudienceReadableSteps(input, sourceId);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** Runs the same complete owner predicate in released contributions for native preparation. */
export function* knowledgeSourceAudienceReadableSteps(
  input: Pick<NativeTarget, 'workspaceId' | 'access'>,
  sourceId: string
): Generator<void, boolean, void> {
  admitKnowledgeRetrieval(input);
  try {
    const source = input.access.store.getKnowledgeSource(input.workspaceId, sourceId);
    return yield* knowledgeSourceLineageReadableSteps(input, source);
  } catch {
    return false;
  }
}

/** Applies the same current audience checks to canonical SourceSummary metadata and Store projections. */
export function knowledgeSourceLineageReadable(
  input: Pick<NativeTarget, 'workspaceId' | 'access'>,
  source: { readonly originatingThreadId: string | null; readonly originatingTurnId: string | null }
): boolean {
  const steps = knowledgeSourceLineageReadableSteps(input, source);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** Runs the same complete owner predicate in released contributions for native preparation. */
export function* knowledgeSourceLineageReadableSteps(
  input: Pick<NativeTarget, 'workspaceId' | 'access'>,
  source: { readonly originatingThreadId: string | null; readonly originatingTurnId: string | null }
): Generator<void, boolean, void> {
  admitKnowledgeRetrieval(input);
  try {
    if (source.originatingThreadId && !threadReadable(input, source.originatingThreadId))
      return false;
    if (source.originatingTurnId) {
      const turn = yield* input.access.store.getTurnByIdSteps(source.originatingTurnId);
      if (
        !source.originatingThreadId ||
        workspaceIdForOwner(turn.owner) !== input.workspaceId ||
        turn.threadId !== source.originatingThreadId
      )
        return false;
    }
  } catch {
    return false;
  }
  admitKnowledgeRetrieval(input);
  return true;
}

/** Exact published bytes and external work owners establish source proof, never a human Review. */
export function currentKnowledgeReferenceProofs(
  input: Pick<
    NativeTarget,
    | 'workspaceId'
    | 'access'
    | 'notebookRevision'
    | 'pageIds'
    | 'notebookRead'
    | 'readNativeBackendHandoff'
  >
): ReadonlyMap<string, KnowledgePageReferenceProof> {
  const steps = currentKnowledgeReferenceProofsSteps(input);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** Runs the same complete owner predicate in released contributions for native preparation. */
export function* currentKnowledgeReferenceProofsSteps(
  input: Pick<
    NativeTarget,
    | 'workspaceId'
    | 'access'
    | 'notebookRevision'
    | 'pageIds'
    | 'notebookRead'
    | 'requirePreparedMatch'
    | 'readNativeBackendHandoff'
    | 'verifiedWorkspaceMetadata'
  >
): Generator<void, ReadonlyMap<string, KnowledgePageReferenceProof>, void> {
  const { access, workspaceId } = input;
  const verifiedRead =
    input.notebookRead?.selection.verifiedAsync &&
    access.coreDb &&
    input.notebookRead.selection.workspaceRoot ===
      join(access.coreDb.dataRoot, 'workspaces', workspaceId)
      ? input.notebookRead
      : undefined;
  const verifiedRecord =
    verifiedRead &&
    (input.notebookRevision === undefined ||
    input.notebookRevision === verifiedRead.current.revision
      ? verifiedRead.current
      : verifiedRead.selected?.revision === input.notebookRevision
        ? verifiedRead.selected
        : undefined);
  const allPagesPrepared =
    verifiedRecord !== undefined &&
    (input.pageIds
      ? input.pageIds.every(
          (id) =>
            !Object.hasOwn(verifiedRecord.entries, `${id}.md`) ||
            Object.hasOwn(verifiedRecord.files, `${id}.md`)
        )
      : Object.keys(verifiedRecord.entries).every((path) =>
          Object.hasOwn(verifiedRecord.files, path)
        ));
  const needsWorkHistoryDb =
    !allPagesPrepared ||
    Object.values(verifiedRecord.files).some((content) =>
      /(?:turn|item|context-package):/.test(content)
    );
  const ownedDb =
    !access.workspaceDb && access.coreDb && needsWorkHistoryDb
      ? openAdmittedWorkspaceReadDb(access.coreDb.dataRoot, workspaceId)
      : undefined;
  const db = access.workspaceDb ?? ownedDb;
  try {
    if (access.workspaceDb) {
      const dataRoot = access.store.getDataRoot();
      if (!dataRoot || (access.coreDb && resolve(access.coreDb.dataRoot) !== resolve(dataRoot)))
        throw new NotebookError('recovery_required');
      assertWorkspaceNotebookReadBinding(dataRoot, workspaceId, access.workspaceDb);
    }
    return yield* resolveWorkspaceKnowledgeReferenceProofsSteps({
      coreDb: access.coreDb,
      store: access.store,
      workspaceDb: db,
      workspaceId,
      notebookRevision: input.notebookRevision,
      pageIds: input.pageIds,
      notebookRead: input.notebookRead,
      requirePreparedMatch: input.requirePreparedMatch,
      readNativeBackendHandoff: input.readNativeBackendHandoff,
      verifiedWorkspaceMetadata: input.verifiedWorkspaceMetadata,
    });
  } finally {
    ownedDb?.sqlite.close();
  }
}
/** Request-local immutable content selection; this object contains no retained authorization grant. */
interface PinnedNotebookTarget extends NativeTarget {
  readonly knowledgeBaseId: string;
  readonly pageScopeId: string;
  readonly notebook: KnowledgeNotebook;
  readonly notebookRevision: string;
  readonly entries: Readonly<Record<string, string>>;
  readonly contents: Map<string, string>;
  readonly scopeSchema: ScopeKnowledgeSchema;
  readonly scopeSchemaText: string;
}

/** Checks the actual borrowed physical owner before either Notebook selection or direct proof reads. */
function assertWorkspaceNotebookReadBinding(
  dataRoot: string,
  workspaceId: string,
  db: WorkspaceDb
): void {
  if (
    db.scope !== 'workspace' ||
    db.workspaceId !== workspaceId ||
    resolve(db.dataRoot) !== resolve(dataRoot) ||
    !db.sqlite.open ||
    resolve(db.sqlite.name) !== resolve(workspaceDbPath(dataRoot, workspaceId))
  )
    throw new NotebookError('recovery_required');
}

/** Opens only the explicit Workspace database needed to bind one request-local SQL selection. */
function selectWorkspaceNotebook(
  dataRoot: string,
  workspaceId: string,
  knowledgeBaseId: string,
  preparedSelection?: WorkspaceNotebookSelection,
  borrowedDb?: WorkspaceDb,
  requirePreparedMatch = false
): WorkspaceNotebookSelection {
  let workspaceDb: WorkspaceDb | undefined;
  try {
    if (borrowedDb) assertWorkspaceNotebookReadBinding(dataRoot, workspaceId, borrowedDb);
    if (!borrowedDb) workspaceDb = openAdmittedWorkspaceReadDb(dataRoot, workspaceId);
    return readCurrentWorkspaceNotebookSelection({
      workspaceDb: borrowedDb ?? workspaceDb!,
      dataRoot,
      workspaceId,
      expectedKnowledgeBaseId: knowledgeBaseId,
      preparedSelection,
      requirePreparedMatch,
    });
  } catch (error) {
    if (error instanceof NotebookError || error instanceof OperationError) throw error;
    throw new NotebookError('recovery_required');
  } finally {
    workspaceDb?.sqlite.close();
  }
}

/** Selects one current Workspace tuple from an explicit admitted physical connection. */
export function readCurrentWorkspaceNotebookSelection(input: {
  readonly workspaceDb: Pick<WorkspaceDb, 'scope' | 'sqlite' | 'workspaceId'>;
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly expectedKnowledgeBaseId?: string;
  /** Reusable immutable facts; the physical owner, default KB and SQL head are still read now. */
  readonly preparedSelection?: WorkspaceNotebookSelection | undefined;
  readonly requirePreparedMatch?: boolean;
}): WorkspaceNotebookSelection {
  if (input.workspaceDb.workspaceId !== input.workspaceId)
    throw new NotebookError('recovery_required');
  const knowledgeBaseId = readDefaultKnowledgeBaseId({
    dataRoot: input.dataRoot,
    scope: { kind: 'workspace', workspaceId: input.workspaceId },
  });
  if (
    input.expectedKnowledgeBaseId !== undefined &&
    input.expectedKnowledgeBaseId !== knowledgeBaseId
  )
    throw new NotebookError('recovery_required');
  return readWorkspaceNotebookSelection({
    workspaceDb: input.workspaceDb,
    workspaceRoot: join(input.dataRoot, 'workspaces', input.workspaceId),
    knowledgeBaseId,
    preparedSelection: input.preparedSelection,
    ...(input.requirePreparedMatch ? { requirePreparedMatch: true } : {}),
  });
}

/** Checks the physical owner before content I/O; neither a pin nor an index supplies authority. */
function admitWorkspaceNotebookTarget(input: NativeTarget): string {
  admitKnowledgeRetrieval(input);
  const dataRoot = input.access.store.getDataRoot();
  if (
    !dataRoot ||
    resolve(dataRoot) !== resolve(input.dataRoot) ||
    (input.access.coreDb && resolve(input.access.coreDb.dataRoot) !== resolve(dataRoot))
  )
    throw new OperationError('workspace_access_denied', 'Knowledge retrieval access denied.', 403);
  if (input.verifiedWorkspaceMetadata?.id === input.workspaceId) {
    const storeWithAck = input.access.store as Partial<FsStore>;
    if (typeof storeWithAck.assertWorkspacePublicationAcknowledged === 'function') {
      storeWithAck.assertWorkspacePublicationAcknowledged(input.workspaceId);
    } else {
      input.access.store.getWorkspace(input.workspaceId);
    }
  } else {
    input.access.store.getWorkspace(input.workspaceId);
  }
  return dataRoot;
}

/** Derives the physical root from the Store and admits only current published ancestry. */
function pinNotebook(input: NativeTarget): PinnedNotebookTarget {
  const dataRoot = admitWorkspaceNotebookTarget(input);
  const workspaceRoot = join(dataRoot, 'workspaces', input.workspaceId);
  const verifiedSelection =
    input.notebookRead?.selection.verifiedAsync &&
    input.notebookRead.selection.workspaceRoot === workspaceRoot
      ? input.notebookRead.selection
      : undefined;
  const knowledgeBaseId = verifiedSelection
    ? verifiedSelection.head.knowledgeBaseId
    : readDefaultKnowledgeBaseId({
        dataRoot,
        scope: { kind: 'workspace', workspaceId: input.workspaceId },
      });
  const selection =
    verifiedSelection ??
    selectWorkspaceNotebook(
      dataRoot,
      input.workspaceId,
      knowledgeBaseId,
      input.notebookRead?.selection,
      input.access.workspaceDb,
      input.requirePreparedMatch
    );
  const notebook = selection.notebook;
  const prepared = currentWorkspaceNotebookRead(input.notebookRead, workspaceRoot, selection);
  if (prepared !== input.notebookRead) input = { ...input, notebookRead: prepared };
  const notebookRevision =
    input.notebookRevision ?? prepared?.current.revision ?? notebook.publishedRevision();
  if (!prepared && input.notebookRevision !== undefined)
    notebook.history({ revision: notebookRevision, limit: 1 });
  const record =
    prepared &&
    (notebookRevision === prepared.current.revision ? prepared.current : prepared.selected);
  if (record && record.revision !== notebookRevision) throw new NotebookError('recovery_required');
  return {
    ...input,
    dataRoot,
    knowledgeBaseId,
    pageScopeId: `page/workspace/${input.workspaceId}/${knowledgeBaseId}`,
    notebook,
    notebookRevision,
    scopeSchema: selection.scopeSchema,
    scopeSchemaText: selection.scopeSchemaText,
    entries: record ? record.entries : notebook.inspectRevision(notebookRevision).entries,
    contents: new Map(
      record
        ? Object.entries(record.files).map(([path, content]) => [path.slice(0, -3), content])
        : []
    ),
  };
}

/** Loads only requested immutable blobs; selected object damage is an explicit content-owner failure. */
function pinnedPage(input: PinnedNotebookTarget, pageId: string): string | null {
  const path = `${pageId}.md`;
  if (!Object.hasOwn(input.entries, path)) return null;
  if (!input.contents.has(pageId))
    input.contents.set(
      pageId,
      input.notebook.readRevision(input.notebookRevision, [path]).files[path]!
    );
  return input.contents.get(pageId)!;
}

/** Checks exact pinned bytes and their full source closure without granting a Review. */
function* pinnedPageReadableSteps(
  input: PinnedNotebookTarget,
  pageId: string,
  content: string,
  visiting: ReadonlySet<string>
): Generator<void, boolean, void> {
  if (visiting.has(pageId) || pinnedPage(input, pageId) !== content) return false;
  const parsed = parseOkfDocument({ path: `knowledge/pages/${pageId}.md`, content });
  if (!parsed.ok) return false;
  const sensitivity = stringFrontmatterField(parsed.document, 'sensitivity');
  if (
    parsed.document.frontmatter.sensitivity !== undefined &&
    (sensitivity === null ||
      (!input.scopeSchema.allowedSensitivities.includes(sensitivity) &&
        sensitivity !== 'restricted'))
  )
    return false;
  const refs = stringListFrontmatterField(parsed.document, 'source_refs');
  if (refs === null && !parsed.document.reserved) return false;
  return yield* pinnedSourcesReadableSteps(input, refs ?? [], new Set([...visiting, pageId]));
}

/** Reuses the completed-work owner, then checks current Source pins and audience without fetching originals. */
function* pinnedSourcesReadableSteps(
  input: PinnedNotebookTarget,
  refs: readonly string[],
  visiting: ReadonlySet<string>
): Generator<void, boolean, void> {
  admitKnowledgeRetrieval(input);
  const { store } = input.access;
  // Source-free pages do not depend on the Source metadata backend.
  let sources: ReturnType<typeof store.listKnowledgeSources> | undefined;
  const ownedWorkspaceDb =
    !input.access.workspaceDb &&
    input.access.coreDb &&
    refs.some((reference) => /^(?:turn|item|context-package):/.test(reference))
      ? openAdmittedWorkspaceReadDb(input.access.coreDb.dataRoot, input.workspaceId)
      : undefined;
  const workspaceDb = input.access.workspaceDb ?? ownedWorkspaceDb;
  try {
    if (input.access.workspaceDb)
      assertWorkspaceNotebookReadBinding(
        input.dataRoot,
        input.workspaceId,
        input.access.workspaceDb
      );
    yield* verifyKnowledgeProposalWorkHistorySteps({
      coreDb: input.access.coreDb,
      workspaceDb,
      sourceReferences: refs,
      store,
      workspaceId: input.workspaceId,
      allowImportedHistory: Boolean(
        input.verifiedWorkspaceMetadata?.id === input.workspaceId
          ? input.verifiedWorkspaceMetadata.importedFrom
          : store.getWorkspace(input.workspaceId).importedFrom
      ),
      readNativeBackendHandoff: input.readNativeBackendHandoff,
    });
    for (const reference of refs) {
      if (reference.startsWith('source:')) {
        // Reuse only this synchronous guard's fresh metadata; later disclosure rechecks authority.
        sources ??= input.notebookRead?.sources
          ? [...input.notebookRead.sources.values()].map(({ source }) => ({
              ...source,
              workspaceId: input.workspaceId,
            }))
          : store.listKnowledgeSources(input.workspaceId);
        const resolution = resolveRegisteredKnowledgeSourceReference(
          reference,
          new Map(sources.map((source) => [source.id, source.contentDigest]))
        );
        if (!resolution.resolved || !resolution.targetId) return false;
        const source = sources.find((source) => source.id === resolution.targetId);
        if (!source || !(yield* knowledgeSourceLineageReadableSteps(input, source))) return false;
      } else if (reference.startsWith('openkit:')) {
        const parsedReference = parseKnowledgePageSourceReference(reference, input.pageScopeId);
        if (!parsedReference) return false;
        const sourceId = parsedReference.reference.objectId;
        const content = pinnedPage(input, sourceId);
        if (
          content === null ||
          (parsedReference.contentDigest && digest(content) !== parsedReference.contentDigest)
        )
          return false;
        if (!(yield* pinnedKnowledgeSourceReadableSteps(input, sourceId, content, visiting)))
          return false;
        // Exact history stays pinned; later source restrictions still govern its disclosure.
        const currentRevision =
          input.notebookRead?.current.revision ?? input.notebook.publishedRevision();
        if (currentRevision !== input.notebookRevision) {
          const current = pinNotebook({ ...input, notebookRevision: currentRevision });
          const currentContent = pinnedPage(current, sourceId);
          if (
            currentContent !== null &&
            !(yield* pinnedKnowledgeSourceReadableSteps(
              current,
              sourceId,
              currentContent,
              new Set()
            ))
          )
            return false;
        }
      } else if (reference.startsWith('turn:')) {
        const turn = yield* store.getTurnByIdSteps(reference.slice(5));
        if (
          workspaceIdForOwner(turn.owner) !== input.workspaceId ||
          !threadReadable(input, turn.threadId)
        )
          return false;
      } else if (!reference.startsWith('item:') && !reference.startsWith('context-package:'))
        return false;
    }
    admitKnowledgeRetrieval(input);
    return true;
  } catch (error) {
    if (error instanceof NotebookError) throw error;
    return false;
  } finally {
    ownedWorkspaceDb?.sqlite.close();
  }
}

/** Applies source sensitivity and recursive audience checks within one selected revision. */
function* pinnedKnowledgeSourceReadableSteps(
  input: PinnedNotebookTarget,
  pageId: string,
  content: string,
  visiting: ReadonlySet<string>
): Generator<void, boolean, void> {
  const parsed = parseOkfDocument({ path: `knowledge/pages/${pageId}.md`, content });
  const sensitivity = parsed.document
    ? stringFrontmatterField(parsed.document, 'sensitivity')
    : null;
  return (
    parsed.ok &&
    sensitivity !== null &&
    sensitivity !== 'restricted' &&
    sensitivity !== 'confidential' &&
    (yield* pinnedPageReadableSteps(input, pageId, content, visiting))
  );
}

/** Verifies exact selected source bytes and current audience, including recursive pinned references. */
export function knowledgePageReadable(
  input: NativeTarget,
  pageId: string,
  content: string,
  visiting = new Set<string>()
): boolean {
  const steps = knowledgePageReadableSteps(input, pageId, content, visiting);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** Runs the same complete owner predicate in released contributions for native preparation. */
export function* knowledgePageReadableSteps(
  input: NativeTarget,
  pageId: string,
  content: string,
  visiting = new Set<string>()
): Generator<void, boolean, void> {
  return yield* pinnedPageReadableSteps(pinNotebook(input), pageId, content, visiting);
}

/** Verifies exact selected source bytes and current audience using fresh off-Main Native handoffs. */
export async function knowledgePageReadableAsync(
  input: Omit<NativeTarget, 'readNativeBackendHandoff'>,
  pageId: string,
  content: string,
  visiting = new Set<string>()
): Promise<boolean> {
  const dataRoot = input.access.coreDb?.dataRoot;
  if (!dataRoot) return knowledgePageReadable(input, pageId, content, visiting);
  return withWorkerContextHandoffs(dataRoot, (readNativeBackendHandoff) =>
    knowledgePageReadableSteps({ ...input, readNativeBackendHandoff }, pageId, content, visiting)
  );
}

/** Rechecks retained trace references against current authority and the same selected notebook commit. */
export function knowledgeSourceReferencesReadable(
  input: NativeTarget,
  pageId: string,
  refs: readonly string[],
  visiting = new Set<string>([pageId])
): boolean {
  const steps = knowledgeSourceReferencesReadableSteps(input, pageId, refs, visiting);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** Runs the same complete owner predicate in released contributions for native preparation. */
export function* knowledgeSourceReferencesReadableSteps(
  input: NativeTarget,
  pageId: string,
  refs: readonly string[],
  visiting = new Set<string>([pageId])
): Generator<void, boolean, void> {
  return yield* pinnedSourcesReadableSteps(pinNotebook(input), refs, visiting);
}

/** Exact source-admitted page facts consumed by native Knowledge reads and retrieval. */
export interface AuthorizedWorkspaceNotebookPage {
  readonly id: string;
  readonly path: string;
  readonly content: string;
  readonly contentDigest: string;
}

/**
 * Reads one published Workspace notebook selection under current scope and source authority.
 * Inventory filters denied identities; explicitly requested denied or absent pages fail uniformly.
 * The returned commit and bytes never follow a later publication during this request.
 */
export function readAuthorizedWorkspaceNotebookPages(input: NativeTarget): {
  readonly knowledgeBaseId: string;
  readonly notebookRevision: string;
  readonly externallyInfluenced: boolean | undefined;
  readonly pages: readonly AuthorizedWorkspaceNotebookPage[];
  readonly referenceProofs: ReadonlyMap<string, KnowledgePageReferenceProof>;
  readonly scopeSchemaText: string;
} {
  const steps = readAuthorizedWorkspaceNotebookPagesSteps(input);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** Reads authorized Workspace notebook pages using fresh off-Main Native handoff snapshots. */
export async function readAuthorizedWorkspaceNotebookPagesAsync(
  input: Omit<NativeTarget, 'readNativeBackendHandoff'>
): Promise<ReturnType<typeof readAuthorizedWorkspaceNotebookPages>> {
  const dataRoot = input.access.coreDb?.dataRoot;
  if (!dataRoot) return readAuthorizedWorkspaceNotebookPages(input);
  return withWorkerContextHandoffs(dataRoot, (readNativeBackendHandoff) =>
    readAuthorizedWorkspaceNotebookPagesSteps({ ...input, readNativeBackendHandoff })
  );
}

/** Reads authorized Workspace notebook pages and returns a single-use reader of the observed handoffs. */
export async function readAuthorizedWorkspaceNotebookPagesWithReader(
  input: Omit<NativeTarget, 'readNativeBackendHandoff'>
): Promise<{
  readonly value: ReturnType<typeof readAuthorizedWorkspaceNotebookPages>;
  readonly readNativeBackendHandoff: RecordedWorkerContextHandoffRead | undefined;
}> {
  const dataRoot = input.access.coreDb?.dataRoot;
  if (!dataRoot) {
    return {
      value: readAuthorizedWorkspaceNotebookPages(input),
      readNativeBackendHandoff: undefined,
    };
  }
  return withWorkerContextHandoffsAndReader(dataRoot, (readNativeBackendHandoff) =>
    readAuthorizedWorkspaceNotebookPagesSteps({ ...input, readNativeBackendHandoff })
  );
}

/** Runs the same complete owner predicate in released contributions for native preparation. */
export function* readAuthorizedWorkspaceNotebookPagesSteps(input: NativeTarget): Generator<
  void,
  {
    readonly knowledgeBaseId: string;
    readonly notebookRevision: string;
    readonly externallyInfluenced: boolean | undefined;
    readonly pages: readonly AuthorizedWorkspaceNotebookPage[];
    readonly referenceProofs: ReadonlyMap<string, KnowledgePageReferenceProof>;
    readonly scopeSchemaText: string;
  },
  void
> {
  const pinned = pinNotebook(input);
  const ids =
    input.pageIds ??
    Object.keys(pinned.entries)
      .filter((path) => !['index.md', 'log.md'].includes(basename(path)))
      .map((path) => path.slice(0, -3))
      .sort();
  // Inventory owns the complete body enumeration; selected reads keep unrelated blobs unloaded.
  if (input.pageIds === undefined && !pinned.notebookRead) {
    const files = pinned.notebook.readRevision(
      pinned.notebookRevision,
      ids.map((id) => `${id}.md`)
    ).files;
    for (const id of ids) pinned.contents.set(id, files[`${id}.md`]!);
  }
  const pages: AuthorizedWorkspaceNotebookPage[] = [];
  for (const id of ids) {
    yield;
    const content = pinnedPage(pinned, id);
    if (content === null || !(yield* pinnedPageReadableSteps(pinned, id, content, new Set()))) {
      if (input.pageIds)
        throw new OperationError(
          WORKSPACE_ACCESS_DENIED.code,
          'Knowledge page is unavailable.',
          403
        );
      continue;
    }
    pages.push({ id, path: `${id}.md`, content, contentDigest: digest(content) });
  }
  const referenceProofs = yield* currentKnowledgeReferenceProofsSteps({
    ...pinned,
    pageIds: pages.map(({ id }) => id),
  });
  // Source/work verification can observe changed owners; old disclosure eligibility is never a return grant.
  const currentPages: AuthorizedWorkspaceNotebookPage[] = [];
  for (const page of pages) {
    if (yield* pinnedPageReadableSteps(pinned, page.id, page.content, new Set()))
      currentPages.push(page);
  }
  if (input.pageIds && currentPages.length !== pages.length)
    throw new OperationError(WORKSPACE_ACCESS_DENIED.code, 'Knowledge page is unavailable.', 403);
  const currentIds = new Set(currentPages.map(({ id }) => id));
  admitKnowledgeRetrieval(pinned);
  return {
    knowledgeBaseId: pinned.knowledgeBaseId,
    notebookRevision: pinned.notebookRevision,
    externallyInfluenced: pinned.notebook.inspectRevision(pinned.notebookRevision).metadata
      .externallyInfluenced,
    pages: currentPages,
    referenceProofs: new Map([...referenceProofs].filter(([id]) => currentIds.has(id))),
    scopeSchemaText: pinned.scopeSchemaText,
  };
}
async function readWorkspaceKnowledgeHeadAsync(
  dataRoot: string,
  workspaceId: string,
  knowledgeBaseId: string
) {
  WorkspaceIdSchema.parse(workspaceId);
  KnowledgeBaseIdSchema.parse(knowledgeBaseId);
  const reply = await getControlStoreWorkerClient().readWorkspaceSnapshotAtRoot(
    dataRoot,
    workspaceId,
    'workspace.knowledge-head-row',
    { workspaceId, knowledgeBaseId }
  );
  if (reply.state !== 'value') {
    throw new Error(`Workspace Knowledge head snapshot is unavailable (${reply.state}).`);
  }
  return decodeControlKnowledgeHeadRow(workspaceId, knowledgeBaseId, reply.value);
}

/** Admits the physical owner before async query inventory loading or live verification; live checks still follow I/O. */
export async function prepareAuthorizedWorkspaceNotebookRead(
  input: NativeTarget,
  mode?: 'inventory' | 'verify'
) {
  const dataRoot = admitWorkspaceNotebookTarget(input);
  if (mode === 'verify') {
    if (!input.notebookRead) throw new NotebookError('recovery_required');
    const verifiedSelection = await verifyPreparedWorkspaceNotebookSelectionAsync({
      dataRoot,
      workspaceId: input.workspaceId,
      readHeadAsync: (kbId) => readWorkspaceKnowledgeHeadAsync(dataRoot, input.workspaceId, kbId),
      selection: input.notebookRead.selection,
    });
    return {
      ...input.notebookRead,
      notebook: verifiedSelection.notebook,
      selection: verifiedSelection,
    };
  }
  const knowledgeBaseId = await readDefaultKnowledgeBaseIdAsync({
    dataRoot,
    scope: { kind: 'workspace', workspaceId: input.workspaceId },
  });
  try {
    const supplied = input.access.workspaceDb;
    if (supplied) assertWorkspaceNotebookReadBinding(dataRoot, input.workspaceId, supplied);
    const selection = await prepareWorkspaceNotebookReads(
      {
        ...(supplied
          ? { workspaceDb: supplied }
          : {
              readHeadAsync: () =>
                readWorkspaceKnowledgeHeadAsync(dataRoot, input.workspaceId, knowledgeBaseId),
            }),
        workspaceRoot: join(dataRoot, 'workspaces', input.workspaceId),
        knowledgeBaseId,
        // Exact reads keep omitted bodies lazy. Only Workspace counts prepare a full inventory.
        ...(mode ? {} : { readPaths: [], sources: false }),
      },
      mode
    );
    return await prepareWorkspaceNotebookRead({ ...input, dataRoot, selection });
  } catch (error) {
    if (error instanceof NotebookError || error instanceof OperationError) throw error;
    throw new NotebookError('recovery_required');
  }
}
/**
 * Prepares off-Main Native handoff snapshots only for work-backed pages already loaded
 * in `notebookRead.selected.files`, with zero synchronous Main SQLite reads or live head selection.
 */
export async function prepareWorkspaceNotebookWorkHandoffs(
  input: Pick<NativeTarget, 'workspaceId' | 'access'>,
  notebookRead: WorkspaceNotebookRead
): Promise<RecordedWorkerContextHandoffRead | undefined> {
  const coreDb = input.access.coreDb;
  if (!coreDb) return undefined;
  const turnIds = new Set<string>();
  for (const [path, content] of Object.entries(notebookRead.selected.files)) {
    if (path === 'index.md' || path === 'log.md' || path.startsWith('@sources/')) continue;
    const parsed = parseOkfDocument({ path, content });
    if (!parsed.ok) continue;
    const refs = stringListFrontmatterField(parsed.document, 'source_refs');
    if (!refs) continue;
    for (const ref of refs) {
      if (ref.startsWith('turn:')) {
        const turnId = ref.slice('turn:'.length);
        if (turnId.length > 0) turnIds.add(turnId);
      }
    }
  }
  if (turnIds.size === 0) return undefined;
  return readWorkspaceTurnContextHandoffs(coreDb.dataRoot, input.workspaceId, [...turnIds]);
}

/** Declares only body, description and tags as body fields; title has its own kernel weight. */
function textRanges(content: string, body: string): { start: number; end: number }[] {
  const ranges: { start: number; end: number }[] = [];
  const bodyStart = content.length - body.length;
  const yamlStart = content.startsWith('---\n') ? 4 : 0;
  const yamlEnd = content.lastIndexOf('\n---\n', bodyStart);
  if (yamlStart && yamlEnd >= yamlStart) {
    const yaml = parseDocument(content.slice(yamlStart, yamlEnd));
    for (const key of ['description', 'tags']) {
      const node = yaml.get(key, true);
      if (node && typeof node === 'object' && 'range' in node && Array.isArray(node.range)) {
        const start = yamlStart + node.range[0]!;
        const end = yamlStart + node.range[1]!;
        ranges.push({
          start: Buffer.byteLength(content.slice(0, start)),
          end: Buffer.byteLength(content.slice(0, end)),
        });
      }
    }
  }
  if (body.length)
    ranges.push({
      start: Buffer.byteLength(content.slice(0, bodyStart)),
      end: Buffer.byteLength(content),
    });
  return ranges.sort((a, b) => a.start - b.start);
}
function buildKnowledgeInventory(
  input: Pick<Target, 'workspaceId' | 'access'>,
  admitted: ReturnType<typeof readAuthorizedWorkspaceNotebookPages>
): {
  view: RetrievalScope;
  knowledgeBaseId: string;
  notebookRevision: string;
  referenceProofs: ReadonlyMap<string, KnowledgePageReferenceProof>;
} {
  const { knowledgeBaseId, notebookRevision, pages, referenceProofs } = admitted;
  const documents: RetrievalDocument[] = [];
  for (const { id, content } of pages) {
    const parsed = parseOkfDocument({ path: `knowledge/pages/${id}.md`, content });
    const doc = parsed.document;
    const canonicalDigest = digest(content).slice(7);
    const language = doc ? stringFrontmatterField(doc, 'language') : null;
    documents.push({
      key: { namespace: 'knowledge', id },
      revision: notebookRevision,
      digest: canonicalDigest,
      size: Buffer.byteLength(content),
      name: `${id}.md`,
      title: doc ? (stringFrontmatterField(doc, 'title') ?? id) : id,
      media_type: 'text/markdown',
      text_ranges: doc
        ? textRanges(content, doc.body)
        : [{ start: 0, end: Buffer.byteLength(content) }],
      ...(language === 'zh' || language === 'ja' || language === 'unicode' ? { language } : {}),
      metadata: { workspaceId: input.workspaceId, knowledgeBaseId, knowledgePageId: id },
      locator: `knowledge/pages/${id}.md`,
      content: { kind: 'inline-text', text: content },
    });
  }
  return {
    view: {
      scope: JSON.stringify([
        'knowledge',
        input.workspaceId,
        knowledgeBaseId,
        responsibleUserIdForActor(input.access.actor),
        input.access.outputThreadId ?? null,
      ]),
      documents,
    },
    knowledgeBaseId,
    notebookRevision,
    referenceProofs,
  };
}

/** Enumerates one published Git revision after current scope and recursive source admission. */
export function collectKnowledgeInventory(input: Target): {
  view: RetrievalScope;
  knowledgeBaseId: string;
  notebookRevision: string;
  referenceProofs: ReadonlyMap<string, KnowledgePageReferenceProof>;
} {
  return buildKnowledgeInventory(input, readAuthorizedWorkspaceNotebookPages(input));
}

/** Enumerates one published Git revision using fresh off-Main Native handoff snapshots. */
export async function collectKnowledgeInventoryAsync(
  input: Omit<Target, 'readNativeBackendHandoff'>
): Promise<ReturnType<typeof collectKnowledgeInventory>> {
  return buildKnowledgeInventory(input, await readAuthorizedWorkspaceNotebookPagesAsync(input));
}
/** Enumerates one admitted Server Knowledge base in its own existing Kernel eligibility partition. */
export function collectServerKnowledgeInventory(input: Target) {
  const admitted = readAuthorizedServerNotebookPages(input);
  const documents: RetrievalDocument[] = admitted.pages.map(({ id, content }) => {
    const doc = parseOkfDocument({ path: `${id}.md`, content }).document!;
    const language = stringFrontmatterField(doc, 'language');
    return {
      key: { namespace: 'knowledge', id },
      revision: admitted.notebookRevision,
      digest: digest(content).slice(7),
      size: Buffer.byteLength(content),
      name: `${id}.md`,
      title: stringFrontmatterField(doc, 'title') ?? id,
      media_type: 'text/markdown',
      text_ranges: textRanges(content, doc.body),
      ...(language === 'zh' || language === 'ja' || language === 'unicode' ? { language } : {}),
      metadata: {
        sourceScope: 'server',
        knowledgeBaseId: admitted.knowledgeBaseId,
        knowledgePageId: id,
      },
      locator: `server/knowledge/pages/${id}.md`,
      content: { kind: 'inline-text', text: content },
    };
  });
  return {
    ...admitted,
    view: {
      scope: JSON.stringify([
        'knowledge',
        'server',
        admitted.knowledgeBaseId,
        input.workspaceId,
        responsibleUserIdForActor(input.access.actor),
        input.access.outputThreadId ?? null,
      ]),
      documents,
    },
  };
}
/** Enumerates only admitted self pages in the existing Kernel, separately from Workspace Knowledge and raw Sources. */
export function collectUserMemoryInventory(input: Target) {
  const admitted = readAuthorizedUserMemoryPages(input);
  const userId = input.access.requestActor!.userId;
  const documents: RetrievalDocument[] = admitted.pages.map(({ id, content }) => {
    const doc = parseOkfDocument({ path: `${id}.md`, content }).document!;
    const language = stringFrontmatterField(doc, 'language');
    return {
      key: { namespace: 'memory', id },
      revision: admitted.notebookRevision,
      digest: digest(content).slice(7),
      size: Buffer.byteLength(content),
      name: `${id}.md`,
      title: stringFrontmatterField(doc, 'title') ?? id,
      media_type: 'text/markdown',
      text_ranges: textRanges(content, doc.body),
      ...(language === 'zh' || language === 'ja' || language === 'unicode' ? { language } : {}),
      metadata: {
        userId,
        workspaceId: input.workspaceId,
        knowledgeBaseId: admitted.knowledgeBaseId,
        knowledgePageId: id,
      },
      locator: `memory/pages/${id}.md`,
      content: { kind: 'inline-text', text: content },
    };
  });
  return {
    ...admitted,
    view: {
      scope: JSON.stringify([
        'memory',
        userId,
        admitted.knowledgeBaseId,
        input.workspaceId,
        input.access.outputThreadId,
      ]),
      documents,
    },
  };
}
/** Exact SHA-256 page identity, independent of the retained Git commit identity. */
function digest(text: string): string {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`;
}
