import { join } from 'node:path';
import {
  KNOWLEDGE_NOTEBOOK_DIFF_TEXT_LIMIT_BYTES,
  type KNOWLEDGE_NOTEBOOK_OPERATION_DEFINITIONS,
  RestoreKnowledgeNotebookResponseSchema,
} from '@openkit/app-api-schemas';
import { readDefaultKnowledgeBaseId } from '../config/knowledge-base.js';
import type { OperationInvocationDependencies } from '../operation-composition.js';
import {
  type AdmittedOperationContext,
  type FamilyImplementations,
  publicOperationActor,
} from '../operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  type KnowledgeRetrievalAccess,
  knowledgeSourceAudienceReadable,
  knowledgeSourceLineageReadable,
  readAuthorizedWorkspaceNotebookPages,
  readAuthorizedWorkspaceNotebookPagesWithReader,
  readCurrentWorkspaceNotebookSelection,
} from '../retrieval-knowledge-adapter.js';
import { notebookOperationWritingContext } from '../security/notebook-influence.js';
import { type KnowledgeNotebook, NotebookError } from './notebook.js';
import type { WorkspaceNotebookRead } from './notebook-index-source.js';
import { humanPageBytes, publishWorkspaceNotebook } from './notebook-publication.js';
import { createWorkspaceNotebookPublicationRevalidator } from './notebook-workspace-owner.js';
import {
  prepareWorkspaceNotebookReads,
  type WorkspaceNotebookSelection,
} from './notebook-workspace-selection.js';
import { parseSourcePointer } from './source-pointers.js';

/** Existing native authority and publication dependencies; no history-owned state is retained. */
type Dependencies = Pick<
  OperationInvocationDependencies,
  'store' | 'coreDb' | 'repositoryWorkspaceDb' | 'inflightCommands' | 'runtimeConfigManager'
>;
type Handlers = Pick<
  FamilyImplementations<typeof KNOWLEDGE_NOTEBOOK_OPERATION_DEFINITIONS>,
  'knowledge.notebook.history' | 'knowledge.notebook.diff' | 'knowledge.notebook.restore'
>;
type Selection = {
  baseRevision: string;
  fromRevision: string;
  pageIds?: readonly string[] | undefined;
};
type Change = { path: string; before: string | null; after: string | null };

/** Bound display text without changing retained bytes or using a partial destructive confirmation. */
export function boundedNotebookDiff(changes: Change[], requireComplete: boolean) {
  const bytes = changes.reduce(
    (size, { before, after }) =>
      size + Buffer.byteLength(before ?? '') + Buffer.byteLength(after ?? ''),
    0
  );
  const truncated = bytes > KNOWLEDGE_NOTEBOOK_DIFF_TEXT_LIMIT_BYTES;
  if (truncated && requireComplete)
    throw new OperationError(
      'invalid_request',
      'Selected Notebook diff exceeds the 64 KiB display limit. Select fewer pages.',
      400
    );
  let remaining = KNOWLEDGE_NOTEBOOK_DIFF_TEXT_LIMIT_BYTES;
  const prefix = (text: string | null): string | null => {
    if (text === null) return null;
    const bytes = Buffer.from(text);
    let end = Math.min(bytes.length, remaining);
    // An output prefix must end between UTF-8 code points, not inside continuation bytes.
    while (end > 0 && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
    remaining -= end;
    return bytes.subarray(0, end).toString('utf8');
  };
  return {
    truncated,
    changes: truncated
      ? changes.map(({ path, before, after }) => ({
          path,
          before: prefix(before),
          after: prefix(after),
        }))
      : changes,
  };
}

/** One immutable inventory pair, with bodies obtained only through the current canonical reader. */
export class AuthorizedHistory {
  constructor(
    readonly notebook: KnowledgeNotebook,
    readonly dataRoot: string,
    readonly workspaceId: string,
    readonly workspaceSelection: WorkspaceNotebookSelection,
    readonly access: KnowledgeRetrievalAccess
  ) {
    this.read(notebook.publishedRevision(), []);
  }

  /** Carries request-local immutable bytes into the synchronous authority boundary without carrying its grant. */
  private notebookRead(revision: string, paths: readonly string[]): WorkspaceNotebookRead {
    const selectedInspection = this.notebook.inspectRevision(revision);
    const pagePaths = paths.filter((path) => !path.startsWith('@sources/'));
    const files = this.notebook.readRevision(
      revision,
      pagePaths.filter((path) => Object.hasOwn(selectedInspection.entries, path))
    ).files;
    const selected = { ...selectedInspection, files };
    const currentRevision = this.workspaceSelection.head.notebookCommit;
    return {
      workspaceRoot: this.workspaceSelection.workspaceRoot,
      notebook: this.notebook,
      selection: this.workspaceSelection,
      current:
        revision === currentRevision
          ? selected
          : { ...this.notebook.inspectRevision(currentRevision), files: {} },
      selected,
      scopeSchemaText: this.workspaceSelection.scopeSchemaText,
      schemaContentDigest: this.workspaceSelection.head.schemaContent.reference.contentDigest,
    };
  }

  private collectAuthorizedFiles(
    revision: string,
    paths: readonly string[],
    pages: ReturnType<typeof readAuthorizedWorkspaceNotebookPages>['pages']
  ): Map<string, string> {
    const files = new Map(pages.map(({ path, content }) => [path, content]));
    for (const path of paths.filter((path) => path.startsWith('@sources/'))) {
      const id = path.slice('@sources/'.length, -3);
      if (
        !knowledgeSourceAudienceReadable({ workspaceId: this.workspaceId, access: this.access }, id)
      )
        throw new OperationError(
          WORKSPACE_ACCESS_DENIED.code,
          'Notebook Source history is unavailable.',
          WORKSPACE_ACCESS_DENIED.status
        );
      const content = this.notebook.readContent(revision, [path])[path]!;
      const pointer = parseSourcePointer(
        {
          dataRoot: this.dataRoot,
          ownerScope: { kind: 'workspace', workspaceId: this.workspaceId },
        },
        id,
        content,
        this.workspaceSelection
      );
      if (
        !knowledgeSourceLineageReadable(
          { workspaceId: this.workspaceId, access: this.access },
          pointer.source
        )
      )
        throw new OperationError(
          WORKSPACE_ACCESS_DENIED.code,
          'Notebook Source history is unavailable.',
          WORKSPACE_ACCESS_DENIED.status
        );
      files.set(path, content);
    }
    if (
      [...files.values()].reduce((size, content) => size + Buffer.byteLength(content), 0) >
      32 * 1024 * 1024
    )
      throw new NotebookError('invalid_request');
    return files;
  }

  /** Read each selected existing path under current source and destination authority. */
  private read(
    revision: string,
    paths: readonly string[],
    readNativeBackendHandoff?: Parameters<
      typeof readAuthorizedWorkspaceNotebookPages
    >[0]['readNativeBackendHandoff']
  ): Map<string, string> {
    const result = readAuthorizedWorkspaceNotebookPages({
      dataRoot: this.dataRoot,
      workspaceId: this.workspaceId,
      access: this.access,
      notebookRevision: revision,
      notebookRead: this.notebookRead(revision, paths),
      readNativeBackendHandoff,
      pageIds: paths
        .filter((path) => !path.startsWith('@sources/'))
        .map((path) => path.slice(0, -3)),
    });
    return this.collectAuthorizedFiles(revision, paths, result.pages);
  }

  /** Async twin using fresh off-Main Native handoff snapshots for completed-work references. */
  private async readWithReader(revision: string, paths: readonly string[]) {
    const result = await readAuthorizedWorkspaceNotebookPagesWithReader({
      dataRoot: this.dataRoot,
      workspaceId: this.workspaceId,
      access: this.access,
      notebookRevision: revision,
      notebookRead: this.notebookRead(revision, paths),
      pageIds: paths
        .filter((path) => !path.startsWith('@sources/'))
        .map((path) => path.slice(0, -3)),
    });
    return {
      files: this.collectAuthorizedFiles(revision, paths, result.value.pages),
      readNativeBackendHandoff: result.readNativeBackendHandoff,
    };
  }

  private resolveDiffPaths(input: Selection): {
    readonly base: Record<string, string>;
    readonly target: Record<string, string>;
    readonly paths: readonly string[];
  } {
    this.notebook.history({ revision: input.baseRevision, limit: 1 });
    this.notebook.history({ revision: input.fromRevision, limit: 1 });
    const selectedPaths = input.pageIds?.map((id) => `${id}.md`);
    // Ordinary selections need only entry presence here; this.read admits their exact bytes.
    const ordinaryPages = selectedPaths?.every((path) => !path.startsWith('@sources/'));
    const base = ordinaryPages
      ? this.notebook.inspectRevision(input.baseRevision).entries
      : this.notebook.readContent(input.baseRevision);
    const target = ordinaryPages
      ? this.notebook.inspectRevision(input.fromRevision).entries
      : this.notebook.readContent(input.fromRevision);
    const paths =
      selectedPaths ??
      [...new Set([...Object.keys(base), ...Object.keys(target)])]
        .filter((path) => base[path] !== target[path])
        .sort();
    if (paths.length > 256) throw new NotebookError('invalid_request');
    if (paths.some((path) => !Object.hasOwn(base, path) && !Object.hasOwn(target, path)))
      throw new OperationError(
        WORKSPACE_ACCESS_DENIED.code,
        'Knowledge page is unavailable.',
        WORKSPACE_ACCESS_DENIED.status
      );
    return { base, target, paths };
  }

  /** Compare published ancestry only; an unpublished Proposal commit is never a history target. */
  diff(
    input: Selection,
    forRestore = false,
    handoffs?: {
      readonly readBefore?: Parameters<
        typeof readAuthorizedWorkspaceNotebookPages
      >[0]['readNativeBackendHandoff'];
      readonly readAfter?: Parameters<
        typeof readAuthorizedWorkspaceNotebookPages
      >[0]['readNativeBackendHandoff'];
    }
  ): Change[] {
    const { base, target, paths } = this.resolveDiffPaths(input);
    const before = this.read(
      input.baseRevision,
      paths.filter((path) => Object.hasOwn(base, path)),
      handoffs?.readBefore
    );
    const after = this.read(
      input.fromRevision,
      paths.filter((path) => Object.hasOwn(target, path)),
      handoffs?.readAfter
    );
    return paths
      .filter((path) => before.get(path) !== after.get(path))
      .map((path) => {
        const target = after.get(path);
        return {
          path,
          before: before.get(path) ?? null,
          after:
            target === undefined
              ? null
              : forRestore
                ? humanPageBytes(path, target, this.workspaceId)
                : target,
        };
      });
  }

  /** Async diff returning both changes and single-use handoff readers for paired sync admission. */
  async diffWithReader(input: Selection, forRestore = false) {
    const { base, target, paths } = this.resolveDiffPaths(input);
    const before = await this.readWithReader(
      input.baseRevision,
      paths.filter((path) => Object.hasOwn(base, path))
    );
    const after = await this.readWithReader(
      input.fromRevision,
      paths.filter((path) => Object.hasOwn(target, path))
    );
    const changes: Change[] = paths
      .filter((path) => before.files.get(path) !== after.files.get(path))
      .map((path) => {
        const targetContent = after.files.get(path);
        return {
          path,
          before: before.files.get(path) ?? null,
          after:
            targetContent === undefined
              ? null
              : forRestore
                ? humanPageBytes(path, targetContent, this.workspaceId)
                : targetContent,
        };
      });
    return {
      changes,
      readBefore: before.readNativeBackendHandoff,
      readAfter: after.readNativeBackendHandoff,
    };
  }

  /** Async diff using fresh off-Main Native handoff snapshots. */
  async diffAsync(input: Selection, forRestore = false): Promise<Change[]> {
    return (await this.diffWithReader(input, forRestore)).changes;
  }

  /** Async history using fresh off-Main Native handoff snapshots. */
  async historyAsync(input: { revision?: string | undefined; limit?: number | undefined }) {
    const notebookRevision = this.notebook.publishedRevision();
    const history = this.notebook.history({
      ...(input.revision ? { revision: input.revision } : {}),
      ...(input.limit ? { limit: input.limit } : {}),
    });
    const revisions = [];
    for (const revision of history.revisions) {
      const identity = { revision: revision.revision, parentRevision: revision.parentRevision };
      try {
        let changedPaths: string[];
        if (revision.parentRevision) {
          changedPaths = (
            await this.diffAsync({
              baseRevision: revision.parentRevision,
              fromRevision: revision.revision,
            })
          ).map(({ path }) => path);
        } else {
          changedPaths = Object.keys(this.notebook.readContent(revision.revision)).sort();
          await this.readWithReader(revision.revision, changedPaths);
        }
        changedPaths.sort();
        revisions.push({
          ...identity,
          availability: 'available' as const,
          summary: revision.metadata.summary,
          producer: revision.metadata.producer,
          changedPaths,
        });
      } catch (error) {
        if (!(error instanceof OperationError) || error.status !== 403) throw error;
        revisions.push({ ...identity, availability: 'unavailable' as const });
      }
    }
    await this.readWithReader(notebookRevision, []);
    return { notebookRevision, revisions, nextRevision: history.nextRevision };
  }

  /** Redact metadata when the commit's complete changed disclosure closure is unavailable now. */
  history(input: { revision?: string | undefined; limit?: number | undefined }) {
    const notebookRevision = this.notebook.publishedRevision();
    const history = this.notebook.history({
      ...(input.revision ? { revision: input.revision } : {}),
      ...(input.limit ? { limit: input.limit } : {}),
    });
    const revisions = history.revisions.map((revision) => {
      const identity = { revision: revision.revision, parentRevision: revision.parentRevision };
      try {
        let changedPaths: string[];
        if (revision.parentRevision) {
          changedPaths = this.diff({
            baseRevision: revision.parentRevision,
            fromRevision: revision.revision,
          }).map(({ path }) => path);
        } else {
          changedPaths = Object.keys(this.notebook.readContent(revision.revision)).sort();
          this.read(revision.revision, changedPaths);
        }
        changedPaths.sort();
        return {
          ...identity,
          availability: 'available' as const,
          summary: revision.metadata.summary,
          producer: revision.metadata.producer,
          changedPaths,
        };
      } catch (error) {
        if (!(error instanceof OperationError) || error.status !== 403) throw error;
        return { ...identity, availability: 'unavailable' as const };
      }
    });
    // Source denial may redact one row; current Workspace denial still refuses the whole response.
    this.read(notebookRevision, []);
    return { notebookRevision, revisions, nextRevision: history.nextRevision };
  }
}

/** Join ordinary public history, diff and restore to current readers and the common publisher. */
export function createNotebookHistoryOperations(
  dependencies: Dependencies,
  failure: (error: unknown) => never
): Handlers {
  const { store, coreDb } = dependencies;
  const open = async (workspaceId: string, context: AdmittedOperationContext) => {
    const dataRoot = store?.getDataRoot();
    if (!store || !coreDb || !dataRoot || !dependencies.repositoryWorkspaceDb)
      throw new OperationError('recovery_required', 'Notebook storage is unavailable.', 503);
    const workspaceDb = dependencies.repositoryWorkspaceDb(workspaceId);
    try {
      const selection = await prepareWorkspaceNotebookReads({
        workspaceDb,
        workspaceRoot: join(dataRoot, 'workspaces', workspaceId),
        knowledgeBaseId: readDefaultKnowledgeBaseId({
          dataRoot,
          scope: { kind: 'workspace', workspaceId },
        }),
        readPaths: [],
        sources: false,
      });
      return new AuthorizedHistory(selection.notebook, dataRoot, workspaceId, selection, {
        store,
        coreDb,
        actor: context.actorRef,
        requestActor: publicOperationActor(context),
        outputThreadId: context.queryContext?.threadId,
        outputTurnId: context.queryContext?.turnId,
      });
    } finally {
      workspaceDb.sqlite.close();
    }
  };
  const openFresh = (workspaceId: string, context: AdmittedOperationContext) => {
    const dataRoot = store?.getDataRoot();
    if (!store || !coreDb || !dataRoot || !dependencies.repositoryWorkspaceDb)
      throw new OperationError('recovery_required', 'Notebook storage is unavailable.', 503);
    const workspaceDb = dependencies.repositoryWorkspaceDb(workspaceId);
    try {
      const selection = readCurrentWorkspaceNotebookSelection({
        workspaceDb,
        dataRoot,
        workspaceId,
      });
      return new AuthorizedHistory(selection.notebook, dataRoot, workspaceId, selection, {
        store,
        coreDb,
        actor: context.actorRef,
        requestActor: publicOperationActor(context),
        outputThreadId: context.queryContext?.threadId,
        outputTurnId: context.queryContext?.turnId,
      });
    } finally {
      workspaceDb.sqlite.close();
    }
  };
  const run = async <T>(action: () => T | Promise<T>): Promise<T> => {
    try {
      return await action();
    } catch (error) {
      return failure(error);
    }
  };
  return {
    'knowledge.notebook.history': async (input, context) =>
      run(async () => (await open(input.workspaceId, context)).historyAsync(input)),
    'knowledge.notebook.diff': async (input, context) =>
      run(async () => ({
        baseRevision: input.baseRevision,
        fromRevision: input.fromRevision,
        forRestore: input.forRestore === true,
        ...boundedNotebookDiff(
          await (await open(input.workspaceId, context)).diffAsync(input, input.forRestore),
          input.forRestore === true
        ),
      })),
    'knowledge.notebook.restore': async (input, context) =>
      run(async () => {
        const history = openFresh(input.workspaceId, context);
        const { changes } = boundedNotebookDiff(await history.diffAsync(input, true), true);
        const actor = context.actorRef;
        const { runtimeConfigManager, repositoryWorkspaceDb, inflightCommands } = dependencies;
        if (
          !store ||
          !coreDb ||
          !runtimeConfigManager ||
          !repositoryWorkspaceDb ||
          !inflightCommands ||
          actor.kind !== 'user'
        )
          throw new OperationError(
            'workspace_access_denied',
            'Notebook publication access denied.',
            403
          );
        const request = {
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          baseRevision: input.baseRevision,
          summary: input.summary,
          changes: changes.map(({ path, after }) => ({ path, content: after })),
        };
        const confirmedRemovals = Object.fromEntries(
          changes
            .filter(
              (change) => input.confirmRemoval && change.after === null && change.before !== null
            )
            .map(({ path, before }) => [path, before!])
        );
        const workspaceDb = repositoryWorkspaceDb(input.workspaceId);
        let preparedDiffHandoffs:
          | Pick<
              Awaited<ReturnType<AuthorizedHistory['diffWithReader']>>,
              'readBefore' | 'readAfter'
            >
          | undefined;
        const publicationRevalidator = createWorkspaceNotebookPublicationRevalidator(() => ({
          store,
          coreDb,
          workspaceDb,
          notebook: history.notebook,
          scopeSchemaText: history.workspaceSelection.scopeSchemaText,
          request,
          requestActor: publicOperationActor(context),
          actor,
          runtimeConfigManager,
        }));
        try {
          return RestoreKnowledgeNotebookResponseSchema.parse(
            await publishWorkspaceNotebook(
              {
                command: { name: 'knowledge.notebook.restore', input },
                store,
                workspaceDb,
                notebook: history.notebook,
                producer: actor,
                ...notebookOperationWritingContext(context),
                actor,
                inflightCommands,
                confirmedRemovals,
                revalidate: () => {
                  // Current source access applies to removed old bytes as well as restored target bytes.
                  history.diff(input, true, preparedDiffHandoffs);
                  return publicationRevalidator.revalidate();
                },
                revalidateAsync: async () => {
                  const diffed = await history.diffWithReader(input, true);
                  preparedDiffHandoffs = {
                    readBefore: diffed.readBefore,
                    readAfter: diffed.readAfter,
                  };
                  return publicationRevalidator.revalidateAsync();
                },
                clearPreparedRevalidate: () => {
                  preparedDiffHandoffs = undefined;
                  publicationRevalidator.clearPreparedRevalidate();
                },
              },
              request
            )
          );
        } finally {
          workspaceDb.sqlite.close();
        }
      }),
  };
}
