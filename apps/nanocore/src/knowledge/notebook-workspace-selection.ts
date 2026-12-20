import { createHash } from 'node:crypto';
import { constants, lstatSync, realpathSync, type Stats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readDefaultKnowledgeBaseIdAsync } from '../config/knowledge-base.js';
import {
  type ControlKnowledgeHead,
  readControlKnowledgeHead,
} from '../storage/control-store-knowledge-heads.js';
import type { WorkspaceDb } from '../storage/db.js';
import { readImmutableContentBytes } from '../storage/immutable-content-read.js';
import { KnowledgeNotebook, NotebookError } from './notebook.js';
import { parseScopeKnowledgeSchema, type ScopeKnowledgeSchema } from './okf.js';

/** One exact Workspace SQL head and its verified immutable Git/schema content. */
export interface WorkspaceNotebookSelection {
  readonly workspaceRoot: string;
  readonly head: NonNullable<ReturnType<typeof readControlKnowledgeHead>>;
  readonly notebook: KnowledgeNotebook;
  readonly scopeSchemaText: string;
  readonly scopeSchema: ScopeKnowledgeSchema;
  /** True only when produced by an async live head + mount + repository verification in this call chain. */
  readonly verifiedAsync?: true | undefined;
}

/**
 * Selects the current Workspace Notebook and schema from one physical SQL owner.
 *
 * The caller supplies both real private roots under its existing admission. Paths,
 * Git refs and authored YAML never infer authority or replace a missing SQL head.
 */
/** Private-root inputs retained across immutable preparation, never across authority checks. */
export interface WorkspaceNotebookSelectionInput {
  readonly workspaceDb?: Pick<WorkspaceDb, 'scope' | 'sqlite' | 'workspaceId'> | undefined;
  /** Off-Main read-worker head reader supplied by the Knowledge owner when `workspaceDb` is omitted (MT-04). */
  readonly readHeadAsync?: (() => Promise<ControlKnowledgeHead | null>) | undefined;
  /** Actual admitted Workspace root; neither a database filename nor Git path may replace it. */
  readonly workspaceRoot: string;
  readonly knowledgeBaseId: string;
  /** Verified immutable facts from this call chain; never a retained admission decision. */
  readonly preparedSelection?: WorkspaceNotebookSelection | undefined;

  /** Final native admission must not fall back to synchronous Git after a changed head. */
  readonly requirePreparedMatch?: boolean;
  /** Additional exact historical revisions consumed by this publication/replay only. */
  readonly revisions?: readonly string[];
  /** Editors prepare only the exact selected body set; full publication leaves this absent. */
  readonly readPaths?: readonly string[];
  readonly sources?: boolean;
}

/** Reads the existing synchronous selection for callers that do not prepare immutable facts. */
export function readWorkspaceNotebookSelection(
  input: WorkspaceNotebookSelectionInput
): WorkspaceNotebookSelection {
  return selectWorkspaceNotebook(input, true);
}

async function verifyWorkspaceNotebookMountAsync(
  workspaceRoot: string,
  head: ControlKnowledgeHead
): Promise<{
  readonly contentRoot: string;
  readonly contentFilePath: string;
  readonly repositoryStat: Stats;
}> {
  const contentRoot = resolve(join(workspaceRoot, 'knowledge', 'content'));
  const relativeLocatorPath = head.schemaContent.reference.locator.path;
  if (isAbsolute(relativeLocatorPath)) throw new NotebookError('recovery_required');
  const contentFilePath = resolve(contentRoot, relativeLocatorPath);
  const rel = relative(contentRoot, contentFilePath);
  if (rel.startsWith('..') || isAbsolute(rel)) throw new NotebookError('recovery_required');
  const contentParent = dirname(contentFilePath);
  const repositoryPath = join(workspaceRoot, 'knowledge', 'notebook.git');
  const [resolvedRoot, resolvedParent, repositoryStat] = await Promise.all([
    realpath(contentRoot),
    realpath(contentParent),
    lstat(repositoryPath),
  ]);
  if (
    resolvedRoot !== contentRoot ||
    resolvedParent !== contentParent ||
    !repositoryStat.isDirectory() ||
    repositoryStat.isSymbolicLink()
  ) {
    throw new NotebookError('recovery_required');
  }
  return { contentRoot, contentFilePath, repositoryStat };
}

async function readVerifiedSchemaAsync(
  workspaceRoot: string,
  head: ControlKnowledgeHead
): Promise<{ readonly scopeSchemaText: string; readonly scopeSchema: ScopeKnowledgeSchema }> {
  const { contentFilePath } = await verifyWorkspaceNotebookMountAsync(workspaceRoot, head);
  const handle = await open(
    contentFilePath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  let bytes: Buffer;
  try {
    const fileStat = await handle.stat();
    if (!fileStat.isFile() || fileStat.size !== head.schemaContent.byteLength) {
      throw new NotebookError('recovery_required');
    }
    bytes = await handle.readFile();
  } finally {
    await handle.close();
  }
  if (bytes.byteLength !== head.schemaContent.byteLength) {
    throw new NotebookError('recovery_required');
  }
  const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  if (digest !== head.schemaContent.reference.contentDigest) {
    throw new NotebookError('recovery_required');
  }
  const scopeSchemaText = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const parsed = parseScopeKnowledgeSchema(scopeSchemaText);
  if (!parsed.ok) throw new NotebookError('recovery_required');
  return { scopeSchemaText, scopeSchema: parsed.schema };
}

/**
 * Re-verifies a prepared selection against the live SQL head (off Main via read worker) and
 * live mount/repository roots (async FS) right before synchronous disclosure (MT-04).
 */
export async function verifyPreparedWorkspaceNotebookSelectionAsync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly expectedKnowledgeBaseId?: string | undefined;
  readonly readHeadAsync: (knowledgeBaseId: string) => Promise<ControlKnowledgeHead | null>;
  readonly selection: WorkspaceNotebookSelection;
}): Promise<WorkspaceNotebookSelection> {
  try {
    const workspaceRoot = join(input.dataRoot, 'workspaces', input.workspaceId);
    if (input.selection.workspaceRoot !== workspaceRoot) {
      throw new NotebookError('recovery_required');
    }
    const knowledgeBaseId = await readDefaultKnowledgeBaseIdAsync({
      dataRoot: input.dataRoot,
      scope: { kind: 'workspace', workspaceId: input.workspaceId },
    });
    if (
      (input.expectedKnowledgeBaseId !== undefined &&
        input.expectedKnowledgeBaseId !== knowledgeBaseId) ||
      input.selection.head.knowledgeBaseId !== knowledgeBaseId
    ) {
      throw new NotebookError('recovery_required');
    }
    const currentHead = await input.readHeadAsync(knowledgeBaseId);
    if (!currentHead) throw new NotebookError('recovery_required');
    if (!isDeepStrictEqual(currentHead, input.selection.head)) {
      throw new NotebookError('conflict');
    }
    const { repositoryStat } = await verifyWorkspaceNotebookMountAsync(workspaceRoot, currentHead);
    // Re-verify the schema leaf via a no-follow descriptor read on verify too so a leaf replaced
    // by a symlink between prepare and verify is refused (MT-04 A4).
    const { scopeSchemaText, scopeSchema } = await readVerifiedSchemaAsync(
      workspaceRoot,
      currentHead
    );
    const verifiedNotebook = input.selection.notebook.withVerifiedPreparedRoot(repositoryStat);
    return {
      ...input.selection,
      head: currentHead,
      scopeSchemaText,
      scopeSchema,
      notebook: verifiedNotebook,
      verifiedAsync: true,
    };
  } catch (error) {
    if (error instanceof NotebookError) throw error;
    throw new NotebookError('recovery_required', undefined, undefined, undefined, { cause: error });
  }
}

/** Prepares one current immutable selection, with at most one fresh read after a concurrent head change. */
export async function prepareWorkspaceNotebookReads(
  input: WorkspaceNotebookSelectionInput,
  mode?: 'inventory'
): Promise<WorkspaceNotebookSelection> {
  if (input.readHeadAsync && !input.workspaceDb) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let head: ControlKnowledgeHead | null;
      let scopeSchemaText: string;
      let scopeSchema: ScopeKnowledgeSchema;
      try {
        head = await input.readHeadAsync();
        if (!head) throw new NotebookError('recovery_required');
        const schema = await readVerifiedSchemaAsync(input.workspaceRoot, head);
        scopeSchemaText = schema.scopeSchemaText;
        scopeSchema = schema.scopeSchema;
      } catch (error) {
        if (error instanceof NotebookError) throw error;
        throw new NotebookError('recovery_required', undefined, undefined, undefined, {
          cause: error,
        });
      }
      const baseNotebook = new KnowledgeNotebook({
        repositoryPath: join(input.workspaceRoot, 'knowledge', 'notebook.git'),
        selectedRevision: head.notebookCommit,
      });
      const notebook = await baseNotebook.withPreparedReadsAsync(
        [...new Set([head.notebookCommit, ...(input.revisions ?? [])])],
        mode ?? {
          ...(input.readPaths ? { paths: input.readPaths } : {}),
          ...(input.sources !== undefined ? { sources: input.sources } : {}),
        }
      );
      let currentHead: ControlKnowledgeHead | null;
      try {
        currentHead = await input.readHeadAsync();
      } catch (error) {
        if (error instanceof NotebookError) throw error;
        throw new NotebookError('recovery_required', undefined, undefined, undefined, {
          cause: error,
        });
      }
      if (isDeepStrictEqual(currentHead, head)) {
        return {
          workspaceRoot: input.workspaceRoot,
          head,
          notebook,
          scopeSchemaText,
          scopeSchema,
        };
      }
    }
    throw new NotebookError('conflict');
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const selection = selectWorkspaceNotebook(
      { ...input, preparedSelection: undefined, requirePreparedMatch: false },
      false
    );
    const notebook = await selection.notebook.withPreparedReadsAsync(
      [...new Set([selection.head.notebookCommit, ...(input.revisions ?? [])])],
      mode ?? {
        ...(input.readPaths ? { paths: input.readPaths } : {}),
        ...(input.sources !== undefined ? { sources: input.sources } : {}),
      }
    );
    if (
      isDeepStrictEqual(
        readControlKnowledgeHead(input.workspaceDb!, input.knowledgeBaseId),
        selection.head
      )
    )
      return { ...selection, notebook };
  }
  throw new NotebookError('conflict');
}

/** Schema/root selection shares the original synchronous checks; only Git scheduling differs. */
function selectWorkspaceNotebook(
  input: WorkspaceNotebookSelectionInput,
  inspect: boolean
): WorkspaceNotebookSelection {
  try {
    if (!input.workspaceDb) throw new NotebookError('recovery_required');
    const head = readControlKnowledgeHead(input.workspaceDb, input.knowledgeBaseId);
    if (!head) throw new NotebookError('recovery_required');
    if (
      input.preparedSelection?.workspaceRoot === input.workspaceRoot &&
      isDeepStrictEqual(input.preparedSelection.head, head)
    ) {
      // Reuse verified bytes, not the mount/path or Git-root checks of the live readers.
      const contentRoot = join(input.workspaceRoot, 'knowledge', 'content');
      const contentParent = dirname(
        resolve(contentRoot, head.schemaContent.reference.locator.path)
      );
      if (
        realpathSync(contentRoot) !== resolve(contentRoot) ||
        realpathSync(contentParent) !== contentParent
      )
        throw new NotebookError('recovery_required');
      const repository = lstatSync(join(input.workspaceRoot, 'knowledge', 'notebook.git'));
      if (!repository.isDirectory() || repository.isSymbolicLink())
        throw new NotebookError('recovery_required');
      return { ...input.preparedSelection, head };
    }
    if (input.requirePreparedMatch) throw new NotebookError('conflict');
    const owner = { kind: 'workspace' as const, workspaceId: input.workspaceDb.workspaceId };
    const bytes = readImmutableContentBytes(
      {
        root: join(input.workspaceRoot, 'knowledge', 'content'),
        knowledgeBaseId: input.knowledgeBaseId,
        mount: head.schemaContent.reference.locator.mount,
      },
      owner,
      head.schemaContent,
      head.schemaContent.byteLength
    );
    const scopeSchemaText = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const parsed = parseScopeKnowledgeSchema(scopeSchemaText);
    if (!parsed.ok) throw new NotebookError('recovery_required');
    const notebook = new KnowledgeNotebook({
      repositoryPath: join(input.workspaceRoot, 'knowledge', 'notebook.git'),
      selectedRevision: head.notebookCommit,
    });
    if (inspect) notebook.inspectRevision(head.notebookCommit);
    return {
      workspaceRoot: input.workspaceRoot,
      head,
      notebook,
      scopeSchemaText,
      scopeSchema: parsed.schema,
    };
  } catch (error) {
    if (error instanceof NotebookError) throw error;
    throw new NotebookError('recovery_required');
  }
}
