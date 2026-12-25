import type { CoreServices } from '../composition/core-module.js';
import type { AdmittedOperationContext, OperationImplementations } from '../operation-contract.js';
import { callingWork } from '../operation-contract.js';
import { MEMORY_MAINTENANCE } from '../runtime/knowledge-work-operations.js';
import { getTurnMetadata, workspaceHistory } from '../runtime/work-history.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { userTarget, workspaceTarget } from '../storage/workspace-target.js';
import {
  knowledgeStorageOperations,
  userMemoryStorageOperations,
} from '../storage-operations/knowledge.js';
import type {
  Copy,
  MaintainedNotebook,
  MaintainNotebook,
  MaintenanceAsking,
  MaintenanceTask,
} from './knowledge-maintenance.js';
import { admitMemoryUse, readMemoryPages } from './memory-pages.js';
import { NotebookError } from './notebook.js';
import type { NotebookPages } from './notebook-pages.js';
import { OKF_PROFILE_KEYS, parseOkfDocument, updateOkfFrontmatter } from './okf.js';
import {
  ensureInitializedUserMemoryAsync,
  mapMemoryError,
  proposeMaintainedMemory,
  publishMaintainedMemory,
} from './user-memory-service.js';

/*
 * Maintenance of the Memory of a person by the Knowledge Manager.
 *
 * It is asked for in a private conversation of that person. The runs are in one private Thread of
 * their personal Workspace, so no other member of the Workspace that asks can see them.
 */

/**
 * Completes the pages that were made from something that the person told. A new page is ready for use,
 * and Core sets the times. An existing page keeps its state and the time of its creation, and an edit
 * that changes nothing else than times is no change.
 */
function completeTold(copy: Copy, { pages }: NotebookPages): Copy {
  const now = new Date().toISOString();
  const complete: Copy = new Map();
  for (const [path, content] of copy) {
    const page = content === null ? null : parseOkfDocument({ path, content });
    if (content === null || page?.document?.reserved) {
      complete.set(path, content);
      continue;
    }
    if (!page?.ok)
      throw new NotebookError(
        'invalid_request',
        undefined,
        page?.errors.map(({ code }) => code)
      );
    const before = pages.get(path.slice(0, -'.md'.length));
    const kept = before?.document?.frontmatter;
    const keptGenerated =
      kept?.generated && typeof kept.generated === 'object' && !Array.isArray(kept.generated)
        ? (kept.generated as Record<string, unknown>)
        : null;
    const currentGenerated =
      page.document.frontmatter.generated &&
      typeof page.document.frontmatter.generated === 'object' &&
      !Array.isArray(page.document.frontmatter.generated)
        ? (page.document.frontmatter.generated as Record<string, unknown>)
        : null;
    const updates = kept
      ? Object.fromEntries(
          ['status', 'superseded_by', 'generated', OKF_PROFILE_KEYS.reviewState].flatMap((name) =>
            kept[name] === undefined ? [] : [[name, kept[name]]]
          )
        )
      : {
          status: 'stable',
          generated: { ...(currentGenerated ?? { by: 'agent:knowledge-manager' }), at: now },
        };
    const told = updateOkfFrontmatter({ path, content, updates });
    if (told !== before?.content)
      complete.set(
        path,
        updateOkfFrontmatter({
          path,
          content: told,
          updates: {
            generated: {
              ...(keptGenerated ?? currentGenerated ?? { by: 'agent:knowledge-manager' }),
              at: now,
            },
          },
        })
      );
  }
  return complete;
}

/** The operations that give the Knowledge Manager work on the Memory of the person who asks. */
export function createMemoryMaintenanceOperations(
  { admission, dataRoot, runtimeConfig }: CoreServices,
  maintain: MaintainNotebook,
  registerSource: OperationImplementations['memory.source.register']
): Pick<OperationImplementations, 'memory.tell' | 'memory.maintain'> {
  /** The work that asks, with what is known about its influence. */
  async function askingOf(
    workspaceId: string,
    context: AdmittedOperationContext
  ): Promise<MaintenanceAsking | null> {
    const work = callingWork(context);
    if (!work?.turnId) return work;
    const { threadId, turnId } = work;
    const history = workspaceHistory(dataRoot, workspaceId, context.caller);
    const { externallyInfluenced } = await getTurnMetadata(history, turnId);
    return { threadId, turnId, externallyInfluenced };
  }

  async function request(
    askedIn: string,
    task: MaintenanceTask,
    context: AdmittedOperationContext
  ) {
    const { caller, userId } = await admitMemoryUse(dataRoot, askedIn, context);
    const asking = await askingOf(askedIn, context);
    const { personalWorkspace } = admission.readers;
    if (!personalWorkspace) throw new Error('No owner tells the personal Workspace of a person.');
    const workspaceId = await personalWorkspace(userId);
    const ownerScope = { kind: 'user' as const, userId };
    const home: MaintainedNotebook = {
      ownerScope,
      runsIn: { kind: 'workspace', workspaceId },
      threadName: MEMORY_MAINTENANCE,
      commands: { tell: 'memory.tell', maintain: 'memory.maintain' },
      readers: 'this person',
      currentRevision: async () =>
        (
          await ensureInitializedUserMemoryAsync(
            dataRoot,
            userId,
            caller,
            'memory-maintenance:first-use',
            context.signal
          )
        ).notebookRevision,
      read: (_threadId, signal) => readMemoryPages({ dataRoot, userId, caller, signal }),
      setting: () =>
        runtimeConfig.current().userConfigs.find((user) => user.userId === userId)?.config
          .knowledgeMaintenance,
      keepSource: async ({ content, requestId, title }, given) =>
        (await registerSource({ kind: 'document', requestId, title, content }, given)).source,
      completeTold,
      publish: (copy, delegation) =>
        publishMaintainedMemory(dataRoot, { ...copy, userId }, delegation),
      propose: (copy) => proposeMaintainedMemory(dataRoot, { ...copy, userId }),
      effect: async (requestId) => {
        const storage = getCoreStorageClient(dataRoot);
        const left = await storage.read(
          userTarget(dataRoot, userId),
          userMemoryStorageOperations.ops.maintenanceEffect,
          { userId, caller, requestId }
        );
        if (left.baseRevision) return left;
        // The revision that the request met is with its Turn, in the personal Workspace.
        const { baseRevision } = await storage.read(
          await workspaceTarget(dataRoot, workspaceId, { access: 'read' }),
          knowledgeStorageOperations.ops.maintenanceEffect,
          { workspaceId, caller, requestId }
        );
        return { ...left, baseRevision };
      },
      mapError: mapMemoryError,
    };
    return maintain(home, task, asking, context);
  }
  const refused = (work: Promise<Awaited<ReturnType<typeof request>>>) =>
    work.catch(mapMemoryError);

  return {
    'memory.tell': (input, context) =>
      refused(request(input.workspaceId, { kind: 'tell', input }, context)),
    'memory.maintain': (input, context) =>
      refused(request(input.workspaceId, { kind: 'maintain', input }, context)),
  };
}
