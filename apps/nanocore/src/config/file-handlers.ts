import { dirname } from 'node:path';
import type { KnowledgeMount } from '@openkit/config-schema';
import { allocateEntityId, KnowledgeBaseIdSchema } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { WorkerTaskError } from '../storage/file-worker-error.js';
import {
  type BootLaunchView,
  classifyDataRootConfigAuthority,
  compareBootLaunchView,
} from './boot-config.js';
import { assertKnowledgeMountNamespaces } from './knowledge-base.js';

export const configFileHandlers = {
  'ensure-workspace-kb-config'(request: {
    readonly workspaceRoot: string;
    readonly workspaceId: string;
    /** Reuse a carried-over mask's Knowledge Base ID when restoring a pre-notebook backup. */
    readonly preferredKnowledgeBaseId?: string | undefined;
  }) {
    const { workspaceRoot, preferredKnowledgeBaseId } = request;
    const dataRoot = dirname(dirname(workspaceRoot));
    const rootAuthority = classifyDataRootConfigAuthority(dataRoot);
    if (rootAuthority !== 's2-sqlite') {
      throw new WorkerTaskError(
        'recovery_required',
        'This Data Root comes from an earlier release. This release supports a fresh install only. Nothing was changed. Install a fresh Data Root, or restore only a whole-Server backup made by this release.'
      );
    }
    const kbId =
      preferredKnowledgeBaseId !== undefined
        ? KnowledgeBaseIdSchema.parse(preferredKnowledgeBaseId)
        : allocateEntityId('kb');
    return { knowledgeBaseId: kbId };
  },

  'assert-knowledge-mount-namespaces'(request: {
    readonly notebookRoot: string;
    readonly mounts: readonly KnowledgeMount[];
  }) {
    try {
      assertKnowledgeMountNamespaces(request.notebookRoot, request.mounts);
      return { ok: true };
    } catch (error) {
      logRedactedErrorCause('workspace_knowledge_mounts_unreadable', error);
      throw new WorkerTaskError('recovery_required', 'Workspace Knowledge mounts are unreadable.', {
        cause: error,
      });
    }
  },

  'inspect-boot-drift'(request: { readonly dataRoot: string; readonly captured: BootLaunchView }) {
    return compareBootLaunchView(request.dataRoot, request.captured);
  },
};
