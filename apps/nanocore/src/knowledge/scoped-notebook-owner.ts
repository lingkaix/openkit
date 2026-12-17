import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setImmediate as yieldToMain } from 'node:timers/promises';
import type { KnowledgeOwnerScope } from '@openkit/protocol';
import type { Actor } from '../auth/identity.js';
import {
  DeploymentAdminRequiredError,
  evaluateProductAuthorization,
  requireAdministratorOperation,
} from '../auth/operation-authorizer.js';
import {
  initializeDefaultKnowledgeBaseId,
  readDefaultKnowledgeBaseId,
} from '../config/knowledge-base.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import type { CoreDb, UserDb } from '../storage/db.js';
import { serverKnowledgeRoot, userMemoryRoot } from '../storage/fs-layout.js';
import type { MemoryUser } from '../storage/user-memory-records.js';
import { admitMemoryContext, type MemoryContext } from './memory-lifecycle.js';
import { readMemorySuppressions } from './memory-maintenance.js';
import { KnowledgeNotebook, NotebookError, type NotebookRevision } from './notebook.js';
import { initializeNotebook, initializeNotebookNative } from './notebook-initialization.js';
import type { NotebookPublicationDependencies } from './notebook-publication.js';
import {
  type NotebookReferenceClosure,
  type NotebookReferencePage,
  validateNotebookReferenceClosure,
} from './notebook-validation.js';
import {
  createDefaultScopeKnowledgeSchemaText,
  parseKnowledgePageSourceReference,
  parseOkfDocument,
  parseScopeKnowledgeSchema,
  resolveRegisteredKnowledgeSourceReference,
  stringFrontmatterField,
  stringListFrontmatterField,
  validateScopeKnowledgeSchema,
} from './okf.js';
import {
  deriveManagedSourceAccess,
  readUserKnowledgeSourceMetadata,
} from './scoped-knowledge-sources.js';
import {
  listServerKnowledgeSources,
  readServerKnowledgeSourceMetadata,
} from './server-knowledge-owner.js';

/** Native target selection: self never accepts another User; administrative inspection is a separate explicit request. */
export type ScopedNotebookTarget =
  | { readonly kind: 'user' }
  | { readonly kind: 'user-inspection'; readonly userId: string }
  | { readonly kind: 'server' };

/** Trusted native authentication and canonical Core authority, never notebook metadata or model arguments. */
export interface ScopedNotebookContext {
  readonly coreDb: CoreDb;
  readonly actor: Actor | undefined;
  readonly target: ScopedNotebookTarget;
  /** Concrete native action; inspection remains read-only at its caller. */
  readonly operation?: 'knowledge.read' | 'knowledge.write' | 'review.apply';
}

/** Scope-only raw content boundary; it is not a Source, output-audience, sensitivity or suppression grant. */
export interface PinnedScopedNotebook {
  /** Exact retained default base; canonical owner admission remains separate. */
  readonly knowledgeBaseId: string;
  readonly ownerScope: Exclude<KnowledgeOwnerScope, { kind: 'workspace' }>;
  readonly notebookRevision: string;
  /** Internal exact-byte read; native consumers must apply current Source/audience/suppression admission before public or model disclosure. */
  readonly read: (paths?: readonly string[]) => NotebookRevision;
}

/** Uniform scope refusal carries no owner existence, notebook content or host path. */
export class ScopedNotebookAccessError extends Error {
  constructor() {
    super('Scoped notebook access denied.');
    this.name = 'ScopedNotebookAccessError';
  }
}

/** Resolves current scope eligibility before deriving a canonical root; Workspace membership grants no Memory access. */
export function resolveScopedNotebookOwner(input: ScopedNotebookContext): {
  readonly ownerScope: PinnedScopedNotebook['ownerScope'];
  readonly notebookRoot: string;
} {
  if (!input.actor || !['user', 'user-inspection', 'server'].includes(input.target.kind))
    throw new ScopedNotebookAccessError();
  const target =
    input.target.kind === 'server'
      ? { kind: 'server' as const, family: 'knowledge' }
      : input.target.kind === 'user'
        ? { kind: 'user' as const }
        : { kind: 'user' as const, userId: input.target.userId };
  const operation = input.operation ?? 'knowledge.read';
  try {
    if (
      evaluateProductAuthorization(
        input.coreDb,
        input.actor,
        target,
        operation,
        operation !== 'knowledge.read'
      ).effect !== 'allow'
    )
      throw new ScopedNotebookAccessError();
  } catch (error) {
    if (error instanceof DeploymentAdminRequiredError) throw new ScopedNotebookAccessError();
    throw error;
  }
  const ownerScope: PinnedScopedNotebook['ownerScope'] =
    input.target.kind === 'server'
      ? { kind: 'server' }
      : {
          kind: 'user',
          userId: input.target.kind === 'user' ? input.actor.userId : input.target.userId,
        };
  return {
    ownerScope,
    notebookRoot:
      ownerScope.kind === 'user'
        ? userMemoryRoot(input.coreDb.dataRoot, ownerScope.userId)
        : serverKnowledgeRoot(input.coreDb.dataRoot),
  };
}

/**
 * Pins one immutable published commit for internal native consumers and rechecks current scope admission before every raw read.
 *
 * This performs structural owner/schema validation only. Source disclosure, output audience and forget suppression must be joined before any public/model read; this function supplies none of those grants and never initializes or reads a materialized fallback.
 */
export function pinScopedNotebook(
  input: ScopedNotebookContext,
  published?: Awaited<ReturnType<KnowledgeNotebook['preparePublishedRead']>>
): PinnedScopedNotebook {
  const context = {
    coreDb: input.coreDb,
    actor: input.actor ? { ...input.actor } : undefined,
    target: { ...input.target },
    // Raw bytes always require read authority, including reads made by a writer.
    operation: 'knowledge.read' as const,
  };
  const owner = resolveScopedNotebookOwner(context);
  const knowledgeBaseId = readDefaultKnowledgeBaseId({
    dataRoot: input.coreDb.dataRoot,
    scope: owner.ownerScope,
  });
  const repositoryPath = join(owner.notebookRoot, 'notebook.git');
  const notebook = published?.notebook ?? new KnowledgeNotebook({ repositoryPath });
  const notebookRevision = published?.current(repositoryPath) ?? notebook.publishedRevision();
  return {
    ownerScope: owner.ownerScope,
    knowledgeBaseId,
    notebookRevision,
    read: (paths) => {
      resolveScopedNotebookOwner(context);
      if (
        readDefaultKnowledgeBaseId({ dataRoot: input.coreDb.dataRoot, scope: owner.ownerScope }) !==
        knowledgeBaseId
      )
        throw new NotebookError('recovery_required');
      let schemaText: string;
      try {
        schemaText = readFileSync(join(owner.notebookRoot, 'schema', 'scope-schema.yaml'), 'utf8');
      } catch {
        throw new NotebookError('recovery_required');
      }
      const schema = parseScopeKnowledgeSchema(schemaText);
      if (!schema.ok) throw new NotebookError('recovery_required');
      const revision = notebook.readRevision(notebookRevision, paths);
      for (const [path, content] of Object.entries(revision.files)) {
        const parsed = parseOkfDocument({ path, content });
        if (!parsed.ok) throw new NotebookError('recovery_required');
        if (parsed.document.reserved) continue;
        const report = validateScopeKnowledgeSchema(
          parsed.document,
          schema.schema,
          owner.ownerScope
        );
        if (report.conformance !== 'scope-schema-valid' || report.errors.length)
          throw new NotebookError('recovery_required');
      }
      return revision;
    },
  };
}

/** Prepares complete immutable scope conformance; every later read still checks current scope and schema. */
export async function prepareScopedNotebookReader(
  input: ScopedNotebookContext,
  notebook: KnowledgeNotebook,
  revision: string
): Promise<PinnedScopedNotebook> {
  const context = { ...input, operation: 'knowledge.read' as const };
  const owner = resolveScopedNotebookOwner(context);
  const knowledgeBaseId = readDefaultKnowledgeBaseId({
    dataRoot: input.coreDb.dataRoot,
    scope: owner.ownerScope,
  });
  let schemaText: string;
  try {
    schemaText = readFileSync(join(owner.notebookRoot, 'schema', 'scope-schema.yaml'), 'utf8');
  } catch {
    throw new NotebookError('recovery_required');
  }
  const schema = parseScopeKnowledgeSchema(schemaText);
  if (!schema.ok) throw new NotebookError('recovery_required');
  const content = await notebook.readRevisionAsync(revision);
  for (const [path, text] of Object.entries(content.files)) {
    const parsed = parseOkfDocument({ path, content: text });
    if (!parsed.ok) throw new NotebookError('recovery_required');
    if (!parsed.document.reserved) {
      const report = validateScopeKnowledgeSchema(parsed.document, schema.schema, owner.ownerScope);
      if (report.conformance !== 'scope-schema-valid' || report.errors.length)
        throw new NotebookError('recovery_required');
    }
    await yieldToMain();
  }
  return {
    knowledgeBaseId,
    ownerScope: owner.ownerScope,
    notebookRevision: revision,
    read: (paths) => {
      resolveScopedNotebookOwner(context);
      if (
        readDefaultKnowledgeBaseId({ dataRoot: input.coreDb.dataRoot, scope: owner.ownerScope }) !==
        knowledgeBaseId
      )
        throw new NotebookError('recovery_required');
      try {
        if (
          readFileSync(join(owner.notebookRoot, 'schema', 'scope-schema.yaml'), 'utf8') !==
          schemaText
        )
          throw new NotebookError('conflict');
      } catch (error) {
        if (error instanceof NotebookError) throw error;
        throw new NotebookError('recovery_required');
      }
      return notebook.readRevision(revision, paths);
    },
  };
}

type ScopedInitialization<User> = Omit<ScopedNotebookContext, 'target'> & {
  readonly initialization: { readonly requestId: string; readonly instructionReference: string };
} & (
    | { readonly target: { readonly kind: 'user' }; readonly userDb: User }
    | { readonly target: { readonly kind: 'server' } }
  );

/** Only isolated setup can take a live User database. */
export function initializeScopedNotebook(input: ScopedInitialization<UserDb>): string {
  return initializeNotebook(prepareScopedNotebookInitialization(input));
}

/** Uses the same fresh scope selection while awaiting the existing native Audit stages. */
export async function initializeScopedNotebookNative(
  input: ScopedInitialization<MemoryUser>,
  store: Parameters<typeof initializeNotebookNative>[1]
): Promise<string> {
  return initializeNotebookNative(prepareScopedNotebookInitialization(input), store);
}

/** One owner selects freshness, default base, schema and current admission for raw setup and live publication. */
function prepareScopedNotebookInitialization<User extends MemoryUser | UserDb>(
  input: ScopedInitialization<User>
): Omit<Parameters<typeof initializeNotebookNative>[0], 'owner'> & {
  owner: { kind: 'user'; userDb: User } | { kind: 'server'; coreDb: CoreDb };
} {
  const owner = resolveScopedNotebookOwner({ ...input, operation: 'knowledge.write' });
  if (lstatSync(owner.notebookRoot, { throwIfNoEntry: false }))
    throw new NotebookError('recovery_required');
  const userDb = input.target.kind === 'user' && 'userDb' in input ? input.userDb : undefined;
  if (
    input.target.kind === 'user' &&
    (!userDb ||
      userDb.userId !== input.actor!.userId ||
      resolve(userDb.dataRoot) !== resolve(input.coreDb.dataRoot))
  )
    throw new NotebookError('invalid_request');
  const knowledgeBaseId = initializeDefaultKnowledgeBaseId({
    dataRoot: input.coreDb.dataRoot,
    scope: owner.ownerScope,
  });
  const scopeSchemaText = createDefaultScopeKnowledgeSchemaText(new Date().toISOString());
  return {
    notebookRoot: owner.notebookRoot,
    owner: userDb ? { kind: 'user', userDb } : { kind: 'server', coreDb: input.coreDb },
    initialization: {
      requestId: input.initialization.requestId,
      instructionReference: input.initialization.instructionReference,
      producer: { kind: 'user', id: input.actor!.userId },
    },
    revalidate: () => {
      resolveScopedNotebookOwner({ ...input, operation: 'knowledge.write' });
      return {
        pageScopeId:
          owner.ownerScope.kind === 'user'
            ? `page/user/${owner.ownerScope.userId}/${knowledgeBaseId}`
            : `page/server/${knowledgeBaseId}`,
        scopeSchemaText,
        reviewRequiredPageIds: [],
        registeredSources: new Map(),
        resolvedReferences: new Map(),
      };
    },
  };
}

interface ServerAdmissionContext {
  readonly coreDb: CoreDb;
  readonly runtimeConfigManager: Pick<RuntimeConfigManager, 'current'>;
}

interface PreparedServerRead {
  readonly published: Awaited<ReturnType<KnowledgeNotebook['preparePublishedRead']>>;
  readonly reader: PinnedScopedNotebook;
}

/** One operation owns these immutable reads. Current authorization and each tree's closure stay live. */
export async function prepareServerNotebookAdmission(
  dependencies: ServerAdmissionContext,
  actor: Actor
) {
  const context = { coreDb: dependencies.coreDb, actor, target: { kind: 'server' as const } };
  const prepare = async (): Promise<PreparedServerRead> => {
    requireAdministratorOperation(context.coreDb, actor, 'knowledge.read', undefined, 'knowledge');
    const owner = resolveScopedNotebookOwner(context);
    const git = new KnowledgeNotebook({ repositoryPath: join(owner.notebookRoot, 'notebook.git') });
    const published = await git.preparePublishedRead();
    const reader = await prepareScopedNotebookReader(
      context,
      published.notebook,
      published.revision
    );
    published.current(join(owner.notebookRoot, 'notebook.git'));
    return { published, reader };
  };
  let current = await prepare();
  const notebook = current.published.notebook;
  return {
    notebook,
    published: current.published,
    reader: current.reader,
    prepareAdmission: async (_candidate: KnowledgeNotebook, revisions: readonly string[]) => {
      for (const revision of revisions) await notebook.preloadRevisionAsync(revision);
      // Projection follows the Git compare-and-set and may now select the committed candidate.
      if ((await notebook.publishedRevisionAsync()) !== current.published.revision)
        current = await prepare();
      return notebook;
    },
    facts: (files?: Readonly<Record<string, string>>) =>
      readScopedNotebookPublicationFacts('server', dependencies, actor, files, current),
  };
}

/** Reads current owner, Source closure, schema, Review and suppression facts for one exact native publication tree. */
export function readScopedNotebookPublicationFacts(
  ...input:
    | readonly [
        target: 'user',
        context: MemoryContext & {
          readonly runtimeConfigManager: Pick<RuntimeConfigManager, 'current'>;
        },
        files: Readonly<Record<string, string>>,
        changedPaths?: readonly string[] | undefined,
      ]
    | readonly [
        target: 'server',
        dependencies: ServerAdmissionContext,
        actor: Actor,
        selectedFiles?: Readonly<Record<string, string>> | undefined,
        prepared?: PreparedServerRead,
      ]
): ReturnType<NotebookPublicationDependencies['revalidate']> {
  if (input[0] === 'server') {
    const [, dependencies, actor, selectedFiles, prepared] = input;
    requireAdministratorOperation(
      dependencies.coreDb,
      actor,
      'knowledge.read',
      undefined,
      'knowledge'
    );
    const sourceContext = { coreDb: dependencies.coreDb, actor, published: prepared?.published };
    prepared?.published.current(
      join(serverKnowledgeRoot(dependencies.coreDb.dataRoot), 'notebook.git')
    );
    const notebook =
      prepared?.reader ??
      pinScopedNotebook({
        coreDb: dependencies.coreDb,
        actor,
        target: { kind: 'server' },
      });
    const currentFiles = notebook.read().files;
    const files = selectedFiles ?? currentFiles;
    const pageScopeId = `page/server/${notebook.knowledgeBaseId}`;
    const scopeSchemaText = readFileSync(
      join(dependencies.coreDb.dataRoot, 'server', 'knowledge', 'schema', 'scope-schema.yaml'),
      'utf8'
    );
    const scopeSchema = parseScopeKnowledgeSchema(scopeSchemaText);
    if (!scopeSchema.ok) throw new NotebookError('recovery_required');
    const registeredSources = new Map(
      listServerKnowledgeSources(sourceContext).map((source) => [source.id, source.contentDigest])
    );
    const checked: NotebookReferenceClosure = new Map();
    const active = new Set<string>();
    const inspectPage = function* ({
      path,
      content,
      tree,
    }: NotebookReferencePage): Generator<
      void | NotebookReferencePage,
      ReadonlySet<string> | null,
      void
    > {
      const selected = tree === 'candidate' ? files : currentFiles;
      if (content === undefined) throw new NotebookError('invalid_request');
      const parsed = parseOkfDocument({ path, content });
      if (!parsed.ok) throw new NotebookError('recovery_required');
      if (
        !parsed.document.reserved &&
        validateScopeKnowledgeSchema(parsed.document, scopeSchema.schema, { kind: 'server' }).errors
          .length
      )
        throw new NotebookError('invalid_request');
      const refs = stringListFrontmatterField(parsed.document, 'source_refs') ?? [];
      const resolved = new Set<string>();
      for (const ref of refs) {
        if (ref.startsWith('openkit:')) {
          const reference = parseKnowledgePageSourceReference(ref, pageScopeId);
          if (!reference) throw new NotebookError('invalid_request');
          const targetPath = `${reference.reference.objectId}.md`;
          // An older selected target cannot bypass a later current restriction.
          const targetTrees =
            selected !== currentFiles && currentFiles[targetPath] !== undefined
              ? [selected, currentFiles]
              : [selected];
          for (const targetTree of targetTrees) {
            const target = targetTree[targetPath];
            if (
              target === undefined ||
              (targetTree === selected &&
                reference.contentDigest !== undefined &&
                reference.contentDigest !==
                  `sha256:${createHash('sha256').update(target).digest('hex')}`)
            )
              throw new NotebookError('invalid_request');
            const document = parseOkfDocument({ path: targetPath, content: target });
            if (
              !document.ok ||
              ['restricted', 'confidential'].includes(
                stringFrontmatterField(document.document, 'sensitivity') ?? ''
              )
            )
              throw new NotebookError('invalid_request');
            yield {
              path: targetPath,
              content: target,
              tree: targetTree === files ? 'candidate' : 'current',
            };
          }
        } else {
          const selected = resolveRegisteredKnowledgeSourceReference(ref, registeredSources);
          if (
            !selected.resolved ||
            !selected.targetId ||
            !readServerKnowledgeSourceMetadata(sourceContext, selected.targetId)
          )
            throw new NotebookError('recovery_required');
        }
        resolved.add(ref);
      }
      return resolved;
    };
    for (const path of Object.keys(files)) {
      const validation = validateNotebookReferenceClosure(
        { path, content: files[path]!, tree: 'candidate' },
        inspectPage,
        checked,
        active
      );
      for (;;) if (validation.next().done) break;
    }
    const resolvedReferences = new Map(
      [...checked.values()]
        .filter(({ page }) => page.tree === 'candidate')
        .map(({ page, references }) => [page.path.slice(0, -3), references])
    );
    return {
      pageScopeId,
      scopeSchemaText,
      reviewRequiredPageIds:
        dependencies.runtimeConfigManager.current().openKitConfig.knowledgeMaintenance
          ?.reviewRequiredPageIds ?? [],
      registeredSources,
      resolvedReferences,
      admitEmbeddedCapture: (mount, knowledgeBaseId) =>
        deriveManagedSourceAccess({
          owner: { dataRoot: dependencies.coreDb.dataRoot, ownerScope: { kind: 'server' } },
          knowledgeBaseId,
          mount,
          consumer: 'native',
          mode: 'read-only',
          access: {
            coreDb: dependencies.coreDb,
            actor: { kind: 'user', id: actor.userId },
            requestActor: actor,
          },
        }),
      admitEmbeddedSource: (id, digest) => {
        const source = readServerKnowledgeSourceMetadata(sourceContext, id);
        if (!source || (digest !== undefined && source.contentDigest !== digest))
          throw new NotebookError('invalid_request');
      },
    };
  }
  const [, context, files, changedPaths = []] = input;
  const owner = admitMemoryContext(context);
  const knowledgeBaseId = readDefaultKnowledgeBaseId({
    dataRoot: context.coreDb.dataRoot,
    scope: owner.ownerScope,
  });
  const pageScopeId = `page/user/${context.userDb.userId}/${knowledgeBaseId}`;
  const suppressions = readMemorySuppressions(owner.notebookRoot, context.userDb.userId);
  const suppressedPageIds = suppressions.map(({ payload }) => payload.pageId);
  if (changedPaths.some((path) => suppressedPageIds.includes(path.slice(0, -3))))
    throw new NotebookError('invalid_request');
  let scopeSchemaText: string;
  try {
    scopeSchemaText = readFileSync(join(owner.notebookRoot, 'schema', 'scope-schema.yaml'), 'utf8');
  } catch {
    throw new NotebookError('recovery_required');
  }
  const scopeSchema = parseScopeKnowledgeSchema(scopeSchemaText);
  if (!scopeSchema.ok) throw new NotebookError('recovery_required');
  const registeredSources = new Map<string, string | null>();
  const checked: NotebookReferenceClosure = new Map();
  const active = new Set<string>();
  const inspectPage = function* ({
    path,
    content,
  }: NotebookReferencePage): Generator<
    void | NotebookReferencePage,
    ReadonlySet<string> | null,
    void
  > {
    const pageId = path.slice(0, -3);
    // A failed forget cleanup must not disclose retained bytes or fence unrelated edits.
    if (suppressedPageIds.includes(pageId)) return null;
    if (content === undefined) throw new NotebookError('invalid_request');
    const parsed = parseOkfDocument({ path, content });
    if (!parsed.ok) throw new NotebookError('recovery_required');
    const refs = stringListFrontmatterField(parsed.document, 'source_refs');
    if (
      !parsed.document.reserved &&
      validateScopeKnowledgeSchema(parsed.document, scopeSchema.schema, owner.ownerScope).errors
        .length
    )
      throw new NotebookError('invalid_request');
    if (parsed.document.reserved) {
      if (
        refs?.length ||
        (refs === null && Object.hasOwn(parsed.document.frontmatter, 'source_refs'))
      )
        throw new NotebookError('invalid_request');
      return new Set<string>();
    }
    if (
      !['public', 'normal', 'internal', 'confidential'].includes(
        stringFrontmatterField(parsed.document, 'sensitivity') ?? ''
      ) ||
      !refs
    )
      throw new NotebookError('invalid_request');
    const resolved = new Set<string>();
    for (const reference of refs) {
      if (reference.startsWith('openkit:')) {
        const selected = parseKnowledgePageSourceReference(reference, pageScopeId);
        if (!selected || suppressedPageIds.includes(selected.reference.objectId))
          throw new NotebookError('invalid_request');
        const targetPath = `${selected.reference.objectId}.md`;
        const target = files[targetPath];
        if (
          target === undefined ||
          (selected.contentDigest !== undefined &&
            selected.contentDigest !==
              `sha256:${createHash('sha256').update(target).digest('hex')}`)
        )
          throw new NotebookError('invalid_request');
        yield { path: targetPath, content: target, tree: 'candidate' };
        resolved.add(reference);
        continue;
      }
      const { targetId } = resolveRegisteredKnowledgeSourceReference(reference, registeredSources);
      if (!targetId) throw new NotebookError('invalid_request');
      if (!registeredSources.has(targetId)) {
        const source = readUserKnowledgeSourceMetadata(context, targetId, 'model');
        if (!source) throw new NotebookError('invalid_request');
        registeredSources.set(targetId, source.contentDigest);
      }
      if (!resolveRegisteredKnowledgeSourceReference(reference, registeredSources).resolved)
        throw new NotebookError('invalid_request');
      resolved.add(reference);
    }
    return resolved;
  };
  for (const path of Object.keys(files)) {
    const validation = validateNotebookReferenceClosure(
      { path, content: files[path]!, tree: 'candidate' },
      inspectPage,
      checked,
      active
    );
    for (;;) if (validation.next().done) break;
  }
  admitMemoryContext(context);
  const resolvedReferences = new Map(
    [...checked.values()].map(({ page, references }) => [page.path.slice(0, -3), references])
  );
  return {
    pageScopeId,
    scopeSchemaText,
    reviewRequiredPageIds:
      context.runtimeConfigManager
        .current()
        .userConfigs.find(({ userId }) => userId === context.userDb.userId)?.config
        .knowledgeMaintenance?.reviewRequiredPageIds ?? [],
    registeredSources,
    resolvedReferences,
    suppressedPageIds,
    admitEmbeddedCapture: (mount, knowledgeBaseId) =>
      deriveManagedSourceAccess({
        owner: { dataRoot: context.coreDb.dataRoot, ownerScope: owner.ownerScope },
        knowledgeBaseId,
        mount,
        consumer: 'native',
        mode: 'read-only',
        access: {
          coreDb: context.coreDb,
          actor: { kind: 'user', id: context.actor!.userId },
          requestActor: context.actor!,
        },
      }),
    admitEmbeddedSource: (id, digest) => {
      const source = readUserKnowledgeSourceMetadata(context, id, 'model');
      if (!source || (digest !== undefined && source.contentDigest !== digest))
        throw new NotebookError('invalid_request');
    },
  };
}
