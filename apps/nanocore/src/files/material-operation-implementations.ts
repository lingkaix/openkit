import { createHash } from 'node:crypto';
import type {
  EVALUATION_JUDGEMENT_OPERATION_DEFINITIONS,
  MATERIAL_OPERATION_DEFINITIONS,
} from '@openkit/app-api-schemas';
import { responsibleUserIdForActor, UserActorRefSchema } from '@openkit/protocol';
import { workspaceHistory } from '../history/work-history.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import type { AdmittedOperationContext, FamilyImplementations } from '../operation-contract.js';
import { IdempotencyKeyConflictError, OperationError } from '../operation-error.js';
import { isCurrentDeploymentAdministrator } from '../policy/operation-authorizer.js';
import { readGivenMaterial } from '../runtime/worker-context-record.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import {
  ControlMaterialCommandInputSchema,
  executeControlMaterialCommand,
  getThreadMaterialAsync,
  getWorkspaceMaterialAsync,
  getWorkspaceMaterialRevisionAsync,
  listWorkspaceMaterialRevisionsAsync,
  listWorkspaceMaterialsAsync,
  readWorkspaceMaterialSensitivityAsync,
} from './workspace-materials.js';

/** Stable success identities returned by Thread Material binding commands. */
type BindingOutcome = 'bound' | 'unbound' | 'excluded' | 'included';

function callerFromContext(
  authorityOwner: { readonly dataRoot: string } | undefined,
  context: AdmittedOperationContext
): StorageCaller {
  if (context.caller) return context.caller;
  if (context.kind === 'public' || context.kind === 'coordinator') {
    return {
      kind: 'user',
      userId: context.actor.userId,
      isDeploymentAdministrator: Boolean(
        authorityOwner && isCurrentDeploymentAdministrator(authorityOwner, context.actor)
      ),
    };
  }
  const responsibleUserId = responsibleUserIdForActor(context.actorRef);
  return responsibleUserId
    ? { kind: 'user', userId: responsibleUserId, isDeploymentAdministrator: false }
    : CORE_CALLER;
}

/** Joins Material definitions to off-Main canonical storage operations on the shared path. */
export function createMaterialOperationImplementations({
  admission,
  coreDb,
  dataRoot: suppliedDataRoot,
}: {
  readonly admission?: { readonly dataRoot: string } | undefined;
  readonly coreDb?: { readonly dataRoot: string } | undefined;
  readonly dataRoot?: string | undefined;
}) {
  const authorityOwner = admission ?? coreDb;
  const resolveDataRoot = (): string => {
    const root = suppliedDataRoot ?? admission?.dataRoot ?? coreDb?.dataRoot;
    if (!root) {
      throw new OperationError('operation_storage_unavailable', 'Storage is unavailable.', 503);
    }
    return root;
  };

  async function withMaterialBoundary<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error: unknown) {
      if (error instanceof OperationError) throw error;
      if (error instanceof IdempotencyKeyConflictError) {
        throw new OperationError(error.code, error.message, error.status, { cause: error });
      }
      if (error instanceof StoreRecordNotFoundError) {
        throw new OperationError('not_found', error.message, 404, { cause: error });
      }
      const candidate = error as { code?: string; message?: string } | null;
      if (
        candidate &&
        typeof candidate.message === 'string' &&
        ['source_digest_mismatch', 'conflict', 'recovery_required', 'stale'].includes(
          candidate.code ?? ''
        )
      ) {
        throw new OperationError(
          candidate.code!,
          candidate.message,
          candidate.code === 'source_digest_mismatch' ? 400 : 409,
          { cause: error }
        );
      }
      throw error;
    }
  }

  /** Refuses model delivery before exact content access, digest processing, or command replay. */
  function preflight(context: AdmittedOperationContext, sensitivity: string): void {
    if (context.delivery === 'model' && sensitivity === 'restricted') {
      throw new OperationError(
        'sensitive_content',
        'Restricted Material content is unavailable through model delivery.',
        409
      );
    }
  }

  function makeReceiptMeta(
    command:
      | 'material.create'
      | 'material.save'
      | 'material.bind'
      | 'material.unbind'
      | 'material.exclude'
      | 'material.restore'
      | 'material.range-correct',
    requestId: string,
    scope: Record<string, string>,
    responseKind:
      | 'material'
      | 'material_revision'
      | 'thread_material_binding'
      | 'evaluation_judgement'
  ) {
    const createdAt = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    return { command, requestId, scope, responseKind, createdAt, expiresAt };
  }

  function binding<const Outcome extends BindingOutcome>(
    input: { workspaceId: string; threadId: string; materialId: string; requestId: string },
    context: AdmittedOperationContext,
    command: 'material.bind' | 'material.unbind' | 'material.exclude' | 'material.restore',
    expected: object,
    outcome: Outcome
  ) {
    const { workspaceId, threadId, materialId } = input;
    const mode = command.slice('material.'.length);
    return withMaterialBoundary(async () => {
      const dataRoot = resolveDataRoot();
      const caller = callerFromContext(authorityOwner, context);
      const receipt = makeReceiptMeta(
        command,
        input.requestId,
        { workspaceId, threadId, materialId },
        'thread_material_binding'
      );
      const result = await executeControlMaterialCommand(
        { dataRoot, workspaceId },
        ControlMaterialCommandInputSchema.parse({
          mode,
          input: {
            ...expected,
            requestId: input.requestId,
            threadId,
            materialId,
            acceptedAt: receipt.createdAt,
          },
          receipt,
        }),
        caller
      );
      if (
        !('outcome' in result.value) ||
        !('materialId' in result.value) ||
        !('threadId' in result.value) ||
        result.value.outcome !== outcome ||
        result.value.materialId !== materialId ||
        result.value.threadId !== threadId
      ) {
        throw new OperationError(
          'recovery_required',
          'The Material binding acknowledgement has invalid lineage.',
          409
        );
      }
      return { materialId, threadId, outcome };
    });
  }

  return {
    'material.list': (input, context) =>
      withMaterialBoundary(async () => ({
        materials: await listWorkspaceMaterialsAsync(
          resolveDataRoot(),
          input.workspaceId,
          callerFromContext(authorityOwner, context)
        ),
      })),
    'material.create': (input, context) =>
      withMaterialBoundary(async () => {
        preflight(context, input.sensitivity);
        const receipt = makeReceiptMeta(
          'material.create',
          input.requestId,
          { workspaceId: input.workspaceId },
          'material'
        );
        const result = await executeControlMaterialCommand(
          { dataRoot: resolveDataRoot(), workspaceId: input.workspaceId },
          {
            mode: 'create',
            input: {
              requestId: input.requestId,
              title: input.title,
              kind: input.kind,
              sensitivity: input.sensitivity,
              acceptedAt: receipt.createdAt,
              actor: context.actorRef,
            },
            receipt: { ...receipt, command: 'material.create', responseKind: 'material' },
          },
          callerFromContext(authorityOwner, context)
        );
        return result.value;
      }),
    'material.read': (input, context) =>
      withMaterialBoundary(async () => ({
        material: await getWorkspaceMaterialAsync(
          resolveDataRoot(),
          input.workspaceId,
          input.materialId,
          callerFromContext(authorityOwner, context)
        ),
      })),
    'material.revision-list': (input, context) =>
      withMaterialBoundary(async () => ({
        revisions: await listWorkspaceMaterialRevisionsAsync(
          resolveDataRoot(),
          input.workspaceId,
          input.materialId,
          callerFromContext(authorityOwner, context)
        ),
      })),
    'material.revision-save': (input, context) =>
      withMaterialBoundary(async () => {
        const dataRoot = resolveDataRoot();
        const caller = callerFromContext(authorityOwner, context);
        if (context.delivery === 'model') {
          const sensitivity = await readWorkspaceMaterialSensitivityAsync(
            dataRoot,
            input.workspaceId,
            input.materialId,
            caller
          );
          preflight(context, sensitivity);
        }
        assertVerifiedContentDigest(input.content, input.contentDigest);
        const receipt = makeReceiptMeta(
          'material.save',
          input.requestId,
          { workspaceId: input.workspaceId, materialId: input.materialId },
          'material_revision'
        );
        const result = await executeControlMaterialCommand(
          { dataRoot, workspaceId: input.workspaceId },
          {
            mode: 'save',
            input: {
              requestId: input.requestId,
              expectedRevisionId: input.expectedRevisionId,
              contentDigest: input.contentDigest,
              content: input.content,
              materialId: input.materialId,
              acceptedAt: receipt.createdAt,
              actor: context.actorRef,
            },
            receipt: {
              ...receipt,
              command: 'material.save',
              responseKind: 'material_revision',
            },
          },
          caller
        );
        return result.value;
      }),
    'material.revision-read': (input, context) =>
      withMaterialBoundary(async () => {
        const dataRoot = resolveDataRoot();
        const caller = callerFromContext(authorityOwner, context);
        if (context.delivery === 'model') {
          const sensitivity = await readWorkspaceMaterialSensitivityAsync(
            dataRoot,
            input.workspaceId,
            input.materialId,
            caller
          );
          preflight(context, sensitivity);
        }
        return {
          revision: await getWorkspaceMaterialRevisionAsync(
            dataRoot,
            input.workspaceId,
            input.materialId,
            input.revisionId,
            caller
          ),
        };
      }),
    'material.thread-read': (input, context) =>
      withMaterialBoundary(async () => {
        const caller = callerFromContext(authorityOwner, context);
        const { workspaceId, threadId } = input;
        const material = await getThreadMaterialAsync(
          resolveDataRoot(),
          workspaceId,
          threadId,
          caller
        );
        if (!material) return { material };
        const given = await readGivenMaterial(
          { ...workspaceHistory(resolveDataRoot(), workspaceId, caller), signal: context.signal },
          threadId,
          material.resource.materialId
        );
        return {
          material: {
            ...material,
            lastWorkerSeenRevisionId: given.last,
            currentTurnRevisionId: given.current,
          },
        };
      }),
    'material.bind': (input, context) =>
      binding(
        input,
        context,
        'material.bind',
        { expectedBindingState: input.expectedBindingState },
        'bound'
      ),
    'material.unbind': (input, context) =>
      binding(
        input,
        context,
        'material.unbind',
        { expectedBindingState: input.expectedBindingState },
        'unbound'
      ),
    'material.exclude': (input, context) =>
      binding(
        input,
        context,
        'material.exclude',
        {
          expectedBindingState: input.expectedBindingState,
          expectedInclusionState: input.expectedInclusionState,
          expectedQueuedRevisionId: input.expectedQueuedRevisionId,
        },
        'excluded'
      ),
    'material.restore': (input, context) =>
      binding(
        input,
        context,
        'material.restore',
        {
          expectedBindingState: input.expectedBindingState,
          expectedInclusionState: input.expectedInclusionState,
        },
        'included'
      ),
    'material.range-correct': (input, context) =>
      withMaterialBoundary(async () => {
        const dataRoot = resolveDataRoot();
        const caller = callerFromContext(authorityOwner, context);
        if (context.delivery === 'model') {
          const sensitivity = await readWorkspaceMaterialSensitivityAsync(
            dataRoot,
            input.workspaceId,
            input.target.materialId,
            caller
          );
          preflight(context, sensitivity);
        }
        const actor = UserActorRefSchema.parse(context.actorRef);
        const receipt = makeReceiptMeta(
          'material.range-correct',
          input.requestId,
          { workspaceId: input.workspaceId },
          'evaluation_judgement'
        );
        const result = await executeControlMaterialCommand(
          { dataRoot, workspaceId: input.workspaceId },
          {
            mode: 'range-correct',
            input: {
              ...input,
              actor,
              acceptedAt: receipt.createdAt,
            },
            receipt: {
              ...receipt,
              command: 'material.range-correct',
              responseKind: 'evaluation_judgement',
            },
          },
          caller
        );
        if (result.mode !== 'range-correct') {
          throw new Error('Material range correction returned the wrong result.');
        }
        return result.value;
      }),
  } satisfies FamilyImplementations<typeof MATERIAL_OPERATION_DEFINITIONS> &
    Pick<
      FamilyImplementations<typeof EVALUATION_JUDGEMENT_OPERATION_DEFINITIONS>,
      'material.range-correct'
    >;
}

/** Verifies exact Material bytes before posting off-Main. */
function assertVerifiedContentDigest(content: string, expectedDigest: string): void {
  const digest = `sha256:${createHash('sha256').update(content).digest('hex')}`;
  if (digest !== expectedDigest) {
    throw new OperationError(
      'source_digest_mismatch',
      'Material content does not match its digest.',
      400
    );
  }
}
