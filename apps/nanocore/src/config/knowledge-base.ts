import { constants, lstatSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  type KnowledgeMount,
  KnowledgeMountsSchema,
  OpenKitConfigSchema,
  UserConfigSchema,
  WorkspaceConfigSchema,
} from '@openkit/config-schema';
import {
  KnowledgeBaseIdSchema,
  type KnowledgeOwnerScope,
  KnowledgeOwnerScopeSchema,
  readRetainedV1,
} from '@openkit/protocol';
import { readCanonicalTextFile } from '@openkit/storage';
import { NotebookError } from '../knowledge/notebook-error.js';
import { serverKnowledgeRoot, userMemoryRoot } from '../storage/fs-layout.js';

import { parseJsoncObject } from './jsonc.js';
import { openKitConfigPath } from './openkit-config.js';

/** An already admitted logical owner; this internal identity lookup grants no content access. */
interface KnowledgeBaseOwner {
  readonly dataRoot: string;
  readonly scope: KnowledgeOwnerScope;
}

/** Resolves the existing configuration and content owners without creating storage. */
function configurationOwner(input: KnowledgeBaseOwner) {
  const scope = KnowledgeOwnerScopeSchema.parse(input.scope);
  if (scope.kind === 'workspace') {
    const root = join(input.dataRoot, 'workspaces', scope.workspaceId);
    return {
      path: join(root, 'config', 'workspace.jsonc'),
      notebookRoot: join(root, 'knowledge'),
      member: ['workspace', 'defaultKnowledgeBaseId'],
      mountsMember: ['workspace', 'knowledgeMounts'],
      schema: WorkspaceConfigSchema,
    };
  }
  const notebookRoot =
    scope.kind === 'user'
      ? userMemoryRoot(input.dataRoot, scope.userId)
      : serverKnowledgeRoot(input.dataRoot);
  return {
    path:
      scope.kind === 'user'
        ? join(input.dataRoot, 'users', scope.userId, 'config', 'user.jsonc')
        : openKitConfigPath(input.dataRoot),
    notebookRoot,
    member: ['defaultKnowledgeBaseId'],
    mountsMember: ['knowledgeMounts'],
    schema: scope.kind === 'user' ? UserConfigSchema : OpenKitConfigSchema,
  };
}

/** Reads only the retained binding from a validated owner configuration. */
function readBinding(
  owner: ReturnType<typeof configurationOwner>,
  source: string,
  members = owner.member
): unknown {
  let value: unknown = readRetainedV1(parseJsoncObject(source), (record) =>
    owner.schema.parse(record)
  );
  for (const member of members) {
    value =
      value && typeof value === 'object' ? (value as Record<string, unknown>)[member] : undefined;
  }
  return value;
}

/** Reads the exact established default ID; missing or invalid authority never allocates a replacement. */
export function readDefaultKnowledgeBaseId(input: KnowledgeBaseOwner): string {
  try {
    const owner = configurationOwner(input);
    return KnowledgeBaseIdSchema.parse(readBinding(owner, readCanonicalTextFile(owner.path)));
  } catch {
    throw new NotebookError('recovery_required');
  }
}

/**
 * Finds the established default ID without following a link, or null when the configuration names none.
 *
 * @throws NotebookError `recovery_required` when the configuration cannot be read.
 */
export async function findDefaultKnowledgeBaseIdAsync(
  input: KnowledgeBaseOwner
): Promise<string | null> {
  try {
    const owner = configurationOwner(input);
    const handle = await open(
      resolve(owner.path),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
      if (!(await handle.stat()).isFile()) throw new NotebookError('recovery_required');
      const id = readBinding(owner, await handle.readFile('utf8'));
      return id === undefined ? null : KnowledgeBaseIdSchema.parse(id);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    if (error instanceof NotebookError) throw error;
    throw new NotebookError('recovery_required', undefined, undefined, undefined, { cause: error });
  }
}

/** Reads explicit same-base mount declarations; lookup never creates a default or activates an unknown backend. */
export function readKnowledgeMounts(input: KnowledgeBaseOwner): readonly KnowledgeMount[] {
  try {
    const owner = configurationOwner(input);
    const source = readCanonicalTextFile(owner.path);
    const id = KnowledgeBaseIdSchema.parse(readBinding(owner, source));
    const mounts = KnowledgeMountsSchema.parse(readBinding(owner, source, owner.mountsMember));
    if (mounts.some((mount) => mount.knowledgeBaseId !== id))
      throw new NotebookError('recovery_required');
    assertKnowledgeMountNamespaces(owner.notebookRoot, mounts);
    return mounts;
  } catch {
    throw new NotebookError('recovery_required');
  }
}

/** The sole managed mount shape written by fresh scope Knowledge initialization. */
export function creationManagedKnowledgeMount(knowledgeBaseId: string): KnowledgeMount {
  return { name: 'managed', backend: 'local', root: 'raw', default: true, knowledgeBaseId };
}

/** Applies the same reserved mount namespace rule to canonical scopes and captured export roots. */
export function assertKnowledgeMountNamespaces(
  notebookRoot: string,
  mounts: readonly KnowledgeMount[]
): void {
  if (
    mounts.some(
      (mount) =>
        !mount.default &&
        lstatSync(join(notebookRoot, 'raw', mount.name), { throwIfNoEntry: false })
    )
  )
    throw new NotebookError('recovery_required');
}
