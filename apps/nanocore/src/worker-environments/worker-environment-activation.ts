import { randomUUID } from 'node:crypto';
import {
  type ActivateWorkerEnvironmentRequest,
  ActivateWorkerEnvironmentRequestSchema,
  type ActivateWorkerEnvironmentResponse,
  ActivateWorkerEnvironmentResponseSchema,
  type RetainedActivateWorkerEnvironmentResponse,
  RetainedActivateWorkerEnvironmentResponseSchema,
  type WorkerEnvironmentAffectedStorage,
  type WorkerEnvironmentCandidateRef,
  type WorkerEnvironmentConfiguration,
  type WorkerEnvironmentReplaceNow,
  type WorkerEnvironmentTarget,
  workerEnvironmentActivationConfirmation,
} from '@openkit/app-api-schemas';
import {
  type AgentConfigV2,
  AgentConfigV2Schema,
  type AuthoredAgentConfig,
} from '@openkit/config-schema';
import { type ActorRef, compareCodeUnits } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { NativeEnvironmentRecordSchema } from '@openkit/worker-protocol';
import { auditAuthenticationFromActor } from '../auth/audit-attribution.js';
import type { Actor } from '../auth/identity.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { assertS2ConfigWriteAdmitted } from '../config/boot-config.js';
import { agentKindDescriptor } from '../config/config-kind-descriptors.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import type { PairedWorkerImage } from '../diagnostics/release-identity.js';
import {
  admitWorkerImageEnvironmentOffMain,
  readWorkerImageEnvironmentOffMain,
} from '../hosts/nanohost-desired-objects-storage-ops.js';
import { type OperationAdmissionOwner, workspaceAuthority } from '../operation-admission.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { isWorkspaceOperationAuthorized } from '../policy/operation-authorizer.js';
import { toStoragePolicyActor } from '../policy/policy-storage.js';
import type { WorkerEnvironmentRuntimeEffects } from '../runtime/worker-environment-runtime-effects.js';
import {
  readWorkerEnvironmentGroupOffMain,
  readWorkerStorageBindingsByRefsOffMain,
} from '../runtime/worker-storage-binding-storage-ops.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { coreTarget } from '../storage/workspace-target.js';
import { configStorageOperations } from '../storage-operations/config.js';
import { WorkerEnvironmentOperationError } from './worker-environment-operations.js';
import {
  type DeriveWorkerEnvironmentAffectedStorageInput,
  materializeRuntimeImage,
  type ReadSelectedAgentConfiguration,
  type ReadWorkerEnvironmentResolvedCandidate,
  type WorkerEnvironmentPreparation,
} from './worker-environment-preparation.js';
import {
  canonicalWorkerEnvAffectedStorage,
  checkWorkerEnvironmentActivateOffMain,
  finishWorkerEnvironmentActivateOffMain,
  readWorkerEnvironmentAudienceAndWorkOffMain,
  startWorkerEnvironmentActivateOffMain,
  workerImageSelections,
} from './worker-environment-storage-ops.js';
import { namedWorkerDigest, workerImageChoice } from './worker-image-choice.js';

type EstablishedConfiguration = NonNullable<ActivateWorkerEnvironmentResponse['configuration']>;
type AffectedResult = ActivateWorkerEnvironmentResponse['affected'][number];

const Sha256RevisionPattern = /^sha256:[a-f0-9]{64}$/;

/** Input to the ordered off-Main Core SQLite publisher for one selected Server Agent update (9007). */
export interface PublishSelectedAgentConfigInput {
  readonly actor: Actor;
  readonly actorRef: ActorRef;
  readonly caller: StorageCaller;
  readonly requestId: string;
  readonly agentId: string;
  readonly expectedRevisionId: string;
  readonly targetGeneration: string;
  readonly text: string;
  readonly reason: string;
  readonly expectedWorkerStorage?: readonly WorkerEnvironmentAffectedStorage[] | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Result of publishing a selected Server Agent revision through `applyTextCore` and reconciling live state. */
export interface PublishSelectedAgentConfigResult {
  readonly revisionId: string;
  readonly reconciled: boolean;
  /** True only when the exact published revision is still the active, unremoved head at the reviewed generation. */
  readonly publishedRevisionActive: boolean;
}

/** Off-Main ordered publication callback for one selected Server Agent update. */
export type PublishSelectedAgentConfiguration = (
  input: PublishSelectedAgentConfigInput
) => Promise<PublishSelectedAgentConfigResult>;

/**
 * Publishes an updated Server Agent revision through the ordered off-Main `applyTextCore`
 * transaction (checking current authority, generation, selected-key CAS, and recording real
 * `permission_decisions` + same-tx `audit_events`) and reconciles `runtimeConfig` ONLY against
 * the current committed SQLite head (9007, S2 §4.8).
 */
export async function publishSelectedAgentConfigurationOffMain(
  dependencies: {
    readonly dataRoot: string;
    readonly mode: 'local' | 'server';
    readonly runtimeConfig: RuntimeConfigManager;
  },
  input: PublishSelectedAgentConfigInput
): Promise<PublishSelectedAgentConfigResult> {
  const { dataRoot, mode, runtimeConfig } = dependencies;
  assertS2ConfigWriteAdmitted(dataRoot, runtimeConfig.hasActiveS2Config());
  const key = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'agent' as const,
    instanceId: input.agentId,
  };
  const client = getCoreStorageClient(dataRoot);
  const target = coreTarget(dataRoot);
  const writeResult = await client.write(
    target,
    configStorageOperations.ops.applyTextCore,
    {
      actor: toStoragePolicyActor(input.actor),
      actorRef: input.actorRef,
      caller: input.caller,
      serverMode: mode === 'server',
      requestId: input.requestId,
      key,
      expectedRevisionId: input.expectedRevisionId,
      text: input.text,
      remove: false,
      reason: input.reason,
      targetGeneration: input.targetGeneration,
      rollbackSourceRevisionId: null,
      approvedCandidateId: null,
      ...(input.expectedWorkerStorage && input.expectedWorkerStorage.length > 0
        ? { expectedWorkerStorage: canonicalWorkerEnvAffectedStorage(input.expectedWorkerStorage) }
        : {}),
    },
    { signal: input.signal }
  );
  const applied = writeResult.value;
  if (!applied.revision.decisionId || !applied.revision.auditEventId) {
    throw new WorkerEnvironmentOperationError(
      'recovery_required',
      'Committed Agent configuration revision is missing its linked authority evidence.'
    );
  }
  let reconciled = false;
  let publishedRevisionActive = false;
  try {
    const currentHead = await client.read(
      target,
      configStorageOperations.ops.readHeadOrRevisionWithGenerationCore,
      { key },
      { signal: input.signal }
    );
    if (currentHead.selected) {
      runtimeConfig.publishCommittedConfigRevision(
        key,
        currentHead.selected.document,
        currentHead.selected.removed,
        {
          revisionId: currentHead.selected.revisionId,
          documentDigest: currentHead.selected.documentDigest,
        }
      );
      reconciled = true;
      publishedRevisionActive =
        !currentHead.selected.removed &&
        currentHead.selected.revisionId === applied.revision.revisionId &&
        currentHead.targetGeneration === input.targetGeneration;
    }
  } catch {
    reconciled = false;
    publishedRevisionActive = false;
  }
  return { revisionId: applied.revision.revisionId, reconciled, publishedRevisionActive };
}

/** Current caller context for one Worker environment activation. */
export interface WorkerEnvironmentActivationContext {
  readonly actor: Actor;
  readonly actorRef?: ActorRef | undefined;
  readonly caller: StorageCaller;
  readonly signal?: AbortSignal | undefined;
}

/** One current member of the exact resident Sandbox sharing group. */
export interface WorkerEnvironmentResidentMember {
  readonly turnId: string | null;
  readonly threadId: string;
}

/** Existing runtime-owner input for an immediate ordinary successor Turn. */
export interface ReplaceWorkerEnvironmentResidentWorkInput {
  readonly actor: Actor;
  readonly affectedStorage: readonly WorkerEnvironmentAffectedStorage[];
  readonly configuration: EstablishedConfiguration;
  readonly residentMembers: readonly WorkerEnvironmentResidentMember[];
  readonly replaceNow: WorkerEnvironmentReplaceNow;
  readonly requestId: string;
  readonly resolvedCandidate: WorkerEnvironmentCandidateRef;
  readonly target: WorkerEnvironmentTarget;
  readonly targetGeneration: string;
}

/** Callback for fencing writers and starting the ordinary successor Turn. */
export type ReplaceWorkerEnvironmentResidentWork = (
  input: ReplaceWorkerEnvironmentResidentWorkInput
) => Promise<readonly AffectedResult[]>;

/** Dependencies for current complete affected-group derivation off-Main. */
export interface CreateWorkerEnvironmentAffectedStorageDeriverInput {
  readonly dataRoot: string;
  readonly admission: OperationAdmissionOwner;
}

/** Dependencies for off-Main exact candidate activation. */
export interface CreateWorkerEnvironmentActivationInput {
  readonly dataRoot: string;
  readonly release: PairedWorkerImage | null;
  readonly admission: OperationAdmissionOwner;
  readonly runtimeEffects: Pick<WorkerEnvironmentRuntimeEffects, 'inspectImage'>;
  readonly readSelectedAgentConfig: ReadSelectedAgentConfiguration;
  readonly publishAgentConfig: PublishSelectedAgentConfiguration;
  readonly preparation: Pick<WorkerEnvironmentPreparation, 'readResolved'>;
  readonly requireCurrentAdministrator: (actor: Actor) => Promise<void>;
  readonly replaceResidentWork?: ReplaceWorkerEnvironmentResidentWork | undefined;
}

/** Shared activation operation consumed by the public route owner. */
export interface WorkerEnvironmentActivation {
  activate(
    context: WorkerEnvironmentActivationContext,
    request: ActivateWorkerEnvironmentRequest
  ): Promise<ActivateWorkerEnvironmentResponse>;
}

interface ResidentGroup {
  readonly affectedStorage: readonly WorkerEnvironmentAffectedStorage[];
  readonly members: readonly WorkerEnvironmentResidentMember[];
}

/** Creates the off-Main preparation-time affected-storage projection. */
export function createWorkerEnvironmentAffectedStorageDeriver(
  dependencies: CreateWorkerEnvironmentAffectedStorageDeriverInput
): (
  input: DeriveWorkerEnvironmentAffectedStorageInput
) => Promise<readonly WorkerEnvironmentAffectedStorage[]> {
  return async (input) =>
    input.replaceNow
      ? (
          await deriveResidentGroup(
            dependencies,
            { actor: input.actor, caller: input.caller, signal: input.signal },
            input.replaceNow
          )
        ).affectedStorage
      : [];
}

/** Creates the off-Main exact configuration-CAS and ordinary-replacement activation owner. */
export function createWorkerEnvironmentActivation(
  dependencies: CreateWorkerEnvironmentActivationInput
): WorkerEnvironmentActivation {
  const { dataRoot } = dependencies;
  return {
    async activate(context, unsafeRequest) {
      const request = ActivateWorkerEnvironmentRequestSchema.parse(unsafeRequest);
      await dependencies.requireCurrentAdministrator(context.actor);
      const candidate = await requireExactResolvedCandidate(dependencies, context, request);
      const home = { threadId: candidate.threadId, workspaceId: candidate.workspaceId };
      await requireCurrentCandidateAudiences(dependencies, context, request);

      const check = await checkActivate(dataRoot, context, home, request);
      if (check.status === 'replayed') {
        await dependencies.requireCurrentAdministrator(context.actor);
        await requireCurrentCandidateAudiences(dependencies, context, request);
        await requireExactResolvedCandidate(dependencies, context, request);
        return check.response;
      }

      const group = request.replaceNow
        ? await deriveResidentGroup(dependencies, context, request.replaceNow)
        : null;
      await dependencies.requireCurrentAdministrator(context.actor);
      const currentCandidate = await requireExactResolvedCandidate(dependencies, context, request);
      requireExactAffectedStorage(request.affectedStorage, group?.affectedStorage ?? []);

      const configurationUpdate = await prepareAgentConfigurationUpdate(
        dependencies.readSelectedAgentConfig,
        request.configuration,
        request.target,
        currentCandidate.resolved.image,
        context.signal
      );
      const confirmedDefaults = currentCandidate.resolved.image.environmentDefaults;
      if (
        !confirmedDefaults ||
        request.confirmation !==
          workerEnvironmentActivationConfirmation({
            ...request,
            image: currentCandidate.resolved.image,
          })
      ) {
        throw new WorkerEnvironmentOperationError(
          'candidate_conflict',
          'Exact image defaults confirmation is required.'
        );
      }

      const inspection = await dependencies.runtimeEffects.inspectImage({
        authorize: async () => {
          await dependencies.requireCurrentAdministrator(context.actor);
          await requireCurrentCandidateAudiences(dependencies, context, request);
          return true;
        },
        imageDigest: currentCandidate.resolved.image.digest,
        requestId: request.requestId,
        signal: context.signal,
      });
      if (
        !inspection.environmentDefaults ||
        workerImageChoice(inspection.imageDigest, dependencies.release).kind === 'index' ||
        inspection.imageDigest !== currentCandidate.resolved.image.digest ||
        inspection.environmentDefaults.defaultsDigest !== confirmedDefaults.defaultsDigest
      ) {
        throw new WorkerEnvironmentOperationError(
          'candidate_conflict',
          'Confirmed image defaults changed or are unavailable.'
        );
      }

      await dependencies.requireCurrentAdministrator(context.actor);
      await requireCurrentCandidateAudiences(dependencies, context, request);
      const recheck = await checkActivate(dataRoot, context, home, request);
      if (recheck.status === 'replayed') {
        return recheck.response;
      }
      const recheckedUpdate = await prepareAgentConfigurationUpdate(
        dependencies.readSelectedAgentConfig,
        request.configuration,
        request.target,
        currentCandidate.resolved.image,
        context.signal
      );

      // Check both keys before accepting the activation. The new choice is recorded only after save.
      const history = workerImageSelections(dataRoot);
      try {
        const previous = await activeWorkerDigest(
          dataRoot,
          configurationUpdate.previousImage,
          dependencies.release,
          inspection.layout.platform
        );
        if (previous) await history.record(request.target.agentId, previous);
        await history.has(request.target.agentId, inspection.imageDigest);
      } catch (cause) {
        throw new WorkerEnvironmentOperationError(
          'unavailable',
          'Core could not verify the Worker image selection history. The Agent file was not changed.',
          { cause }
        );
      }

      // Persist confirmed image defaults in nanohost.sqlite before config reload can resolve a package.
      await admitWorkerImageEnvironmentOffMain(
        dataRoot,
        {
          candidate: {
            authoredArtifactId: currentCandidate.authoredCandidate.artifactId,
            authoredArtifactVersion: 1,
            authoredContentDigest: currentCandidate.authoredCandidate.contentDigest,
            inputDigest: commandInputHash(
              materializeRuntimeImage(currentCandidate.authored.declaration)
            ),
          },
          environment: NativeEnvironmentRecordSchema.parse({
            imageDigest: inspection.imageDigest,
            ...inspection.environmentDefaults,
          }),
        },
        { signal: context.signal }
      );

      await dependencies.requireCurrentAdministrator(context.actor);
      await requireCurrentCandidateAudiences(dependencies, context, request);
      await startWorkerEnvironmentActivateOffMain(dataRoot, {
        workspaceId: home.workspaceId,
        caller: context.caller,
        threadId: home.threadId,
        request,
        signal: context.signal,
      });

      let configuration: EstablishedConfiguration | null = null;
      let affected = unchangedAffected(request.affectedStorage);
      let reloadApplied = false;
      let replacementAuthorized = false;
      try {
        await dependencies.requireCurrentAdministrator(context.actor);
        await requireCurrentCandidateAudiences(dependencies, context, request);
        if (request.replaceNow) {
          const currentGroup = await deriveResidentGroup(dependencies, context, request.replaceNow);
          requireExactAffectedStorage(request.affectedStorage, currentGroup.affectedStorage);
        }
        await dependencies.requireCurrentAdministrator(context.actor);
        await requireExactResolvedCandidate(dependencies, context, request);
        if (recheckedUpdate.text !== null) {
          const written = await dependencies.publishAgentConfig({
            actor: context.actor,
            actorRef: resolveActivationActorRef(context),
            caller: context.caller,
            requestId: deterministicActivationConfigRequestId(request.requestId),
            agentId: request.target.agentId,
            expectedRevisionId: request.configuration.expectedRevision,
            targetGeneration: request.configuration.targetGeneration,
            text: recheckedUpdate.text,
            reason: `Activate Worker environment image ${inspection.imageDigest} for Agent ${request.target.agentId}`,
            ...(request.replaceNow && request.affectedStorage.length > 0
              ? { expectedWorkerStorage: request.affectedStorage }
              : {}),
            signal: context.signal,
          });
          if (!Sha256RevisionPattern.test(written.revisionId)) {
            throw new WorkerEnvironmentOperationError(
              'recovery_required',
              'Agent configuration write result is inconsistent.'
            );
          }
          configuration = { revision: written.revisionId };
          await history.record(request.target.agentId, inspection.imageDigest);
          reloadApplied = written.reconciled;
          replacementAuthorized = written.reconciled && written.publishedRevisionActive;
        } else {
          const current = await dependencies.readSelectedAgentConfig(
            request.target.agentId,
            context.signal
          );
          if (
            !current ||
            current.revisionId !== request.configuration.expectedRevision ||
            current.targetGeneration !== request.configuration.targetGeneration
          ) {
            throw new WorkerEnvironmentOperationError(
              'revision_conflict',
              'Agent configuration revision or installation generation changed before activation.'
            );
          }
          configuration = recheckedUpdate.configuration;
          await history.record(request.target.agentId, inspection.imageDigest);
          reloadApplied = true;
          replacementAuthorized = true;
        }
      } catch (error) {
        if (configuration === null) {
          if (!isProvedNonCommitPublicationRefusal(error)) {
            throw new WorkerEnvironmentOperationError(
              'recovery_required',
              'Agent configuration activation outcome is unknown; inspect storage before retrying.',
              { cause: error }
            );
          }
          reloadApplied = false;
          replacementAuthorized = false;
        } else {
          // Publication already committed; keep the committed selection intact and skip replacement.
          reloadApplied = false;
          replacementAuthorized = false;
        }
      }

      if (configuration && reloadApplied && replacementAuthorized && request.replaceNow && group) {
        let currentGroup: ResidentGroup | null = null;
        if (dependencies.replaceResidentWork) {
          try {
            await dependencies.requireCurrentAdministrator(context.actor);
            await requireCurrentCandidateAudiences(dependencies, context, request);
            const selectedAfterPublish = await dependencies.readSelectedAgentConfig(
              request.target.agentId,
              context.signal
            );
            if (
              !selectedAfterPublish ||
              selectedAfterPublish.revisionId !== configuration.revision ||
              selectedAfterPublish.targetGeneration !== request.configuration.targetGeneration
            ) {
              throw new WorkerEnvironmentOperationError(
                'revision_conflict',
                'Selected Agent configuration changed after publication and before replacement.'
              );
            }
            const nextGroup = await deriveResidentGroup(dependencies, context, request.replaceNow);
            await dependencies.requireCurrentAdministrator(context.actor);
            await requireExactResolvedCandidate(dependencies, context, request);
            requireExactAffectedStorage(request.affectedStorage, nextGroup.affectedStorage);
            currentGroup = nextGroup;
          } catch {
            // Pre-interrupt recheck failed before any host effect; report honest observed state
            // ("fenced" if already idle/released on its own, otherwise "unchanged" — never "unknown").
            currentGroup = null;
            affected = await observePreInterruptAffected(dataRoot, request.affectedStorage);
          }
        }
        if (currentGroup && dependencies.replaceResidentWork) {
          try {
            affected = requireExactAffectedResult(
              request.affectedStorage,
              await dependencies.replaceResidentWork({
                actor: context.actor,
                affectedStorage: request.affectedStorage,
                configuration,
                residentMembers: currentGroup.members,
                replaceNow: request.replaceNow,
                requestId: request.requestId,
                resolvedCandidate: request.resolvedCandidate,
                target: request.target,
                targetGeneration: request.configuration.targetGeneration,
              })
            );
          } catch {
            affected = unknownAffected(request.affectedStorage);
          }
        }
      }

      const response = ActivateWorkerEnvironmentResponseSchema.parse({
        affected,
        configuration,
        replaceNow: request.replaceNow,
        requestId: request.requestId,
        resolvedCandidate: request.resolvedCandidate,
        target: request.target,
      });

      const recorded = await finishWorkerEnvironmentActivateOffMain(dataRoot, {
        workspaceId: home.workspaceId,
        caller: context.caller,
        authentication: auditAuthenticationFromActor(context.actor),
        threadId: home.threadId,
        request,
        response,
        signal: context.signal,
      });
      await dependencies.requireCurrentAdministrator(context.actor);
      await requireCurrentCandidateAudiences(dependencies, context, request);
      await requireExactResolvedCandidate(dependencies, context, request);
      return parseActivationResultBody(recorded.responseBodyJson, request);
    },
  };
}

/** Decodes one stored immutable activation result Artifact for read-only evidence inspection (preserving pre-9007 Artifacts). */
export function parseRetainedActivationResultBody(
  bodyJson: string
): RetainedActivateWorkerEnvironmentResponse {
  let value: unknown;
  try {
    value = JSON.parse(bodyJson);
  } catch (cause) {
    throw new WorkerEnvironmentOperationError(
      'recovery_required',
      'Activation result Artifact is invalid.',
      { cause }
    );
  }
  const parsed = RetainedActivateWorkerEnvironmentResponseSchema.safeParse(value);
  if (!parsed.success || JSON.stringify(parsed.data) !== bodyJson) {
    throw new WorkerEnvironmentOperationError(
      'recovery_required',
      'Activation result Artifact is inconsistent.'
    );
  }
  return parsed.data;
}

function parseActivationResultBody(
  bodyJson: string,
  request: ActivateWorkerEnvironmentRequest
): ActivateWorkerEnvironmentResponse {
  let value: unknown;
  try {
    value = JSON.parse(bodyJson);
  } catch (cause) {
    throw new WorkerEnvironmentOperationError(
      'recovery_required',
      'Activation result Artifact is invalid.',
      { cause }
    );
  }
  const parsed = ActivateWorkerEnvironmentResponseSchema.safeParse(value);
  if (
    !parsed.success ||
    JSON.stringify(parsed.data) !== bodyJson ||
    parsed.data.requestId !== request.requestId ||
    JSON.stringify(parsed.data.resolvedCandidate) !== JSON.stringify(request.resolvedCandidate) ||
    JSON.stringify(parsed.data.target) !== JSON.stringify(request.target) ||
    JSON.stringify(parsed.data.replaceNow) !== JSON.stringify(request.replaceNow) ||
    JSON.stringify(
      canonicalWorkerEnvAffectedStorage(
        parsed.data.affected.map(({ expectedRevision, storageRef }) => ({
          expectedRevision,
          storageRef,
        }))
      )
    ) !== JSON.stringify(canonicalWorkerEnvAffectedStorage(request.affectedStorage))
  ) {
    throw new WorkerEnvironmentOperationError(
      'recovery_required',
      'Activation result Artifact is inconsistent.'
    );
  }
  return parsed.data;
}

async function checkActivate(
  dataRoot: string,
  context: WorkerEnvironmentActivationContext,
  home: { readonly workspaceId: string; readonly threadId: string },
  request: ActivateWorkerEnvironmentRequest
): Promise<
  | { readonly status: 'replayed'; readonly response: ActivateWorkerEnvironmentResponse }
  | { readonly status: 'ready' }
> {
  const result = await checkWorkerEnvironmentActivateOffMain(dataRoot, {
    workspaceId: home.workspaceId,
    caller: context.caller,
    threadId: home.threadId,
    request,
    signal: context.signal,
  });
  if (result.status === 'replayed') {
    return {
      status: 'replayed',
      response: parseActivationResultBody(result.responseBodyJson, request),
    };
  }
  return result;
}

async function requireWorkspaceAuthority(
  admission: OperationAdmissionOwner,
  actor: Actor,
  workspaceId: string
): Promise<void> {
  await withWorkerWorkspaceMembership(
    admission,
    { ...workspaceAuthority(admission, actor), mode: 'workspace', workspaceId },
    () => {
      if (
        !isWorkspaceOperationAuthorized(admission, actor, workspaceId, {
          mutating: true,
          policyOperation: 'workspace.configure',
        })
      ) {
        throw new WorkerEnvironmentOperationError(
          WORKSPACE_ACCESS_DENIED.code,
          WORKSPACE_ACCESS_DENIED.message
        );
      }
    }
  );
}

async function deriveResidentGroup(
  dependencies: CreateWorkerEnvironmentAffectedStorageDeriverInput,
  context: WorkerEnvironmentActivationContext,
  replaceNow: WorkerEnvironmentReplaceNow
): Promise<ResidentGroup> {
  const { dataRoot, admission } = dependencies;
  await requireWorkspaceAuthority(admission, context.actor, replaceNow.workspaceId);
  const initialThreads = await readWorkerEnvironmentAudienceAndWorkOffMain(dataRoot, {
    workspaceId: replaceNow.workspaceId,
    caller: context.caller,
    threadIds: [replaceNow.threadId],
    turnIds: [],
    signal: context.signal,
  });
  if (!initialThreads.visibleThreadIds.includes(replaceNow.threadId)) {
    throw new WorkerEnvironmentOperationError(
      WORKSPACE_ACCESS_DENIED.code,
      WORKSPACE_ACCESS_DENIED.message
    );
  }
  const evidence = await readWorkerEnvironmentGroupOffMain(dataRoot, {
    workspaceId: replaceNow.workspaceId,
    threadId: replaceNow.threadId,
  });
  await requireWorkspaceAuthority(admission, context.actor, replaceNow.workspaceId);
  if (!evidence) {
    throw unavailable('The selected Thread has no unique resident Worker environment.');
  }
  const { selected, memberRows, binding } = evidence;
  if (
    memberRows.length === 0 ||
    memberRows.some((member) => member.workspaceId !== replaceNow.workspaceId) ||
    new Set(memberRows.map((member) => member.threadId)).size !== memberRows.length
  ) {
    throw unavailable('The resident Worker environment sharing group is inconsistent.');
  }
  const threadIds = [
    replaceNow.threadId,
    ...memberRows.map((member) => member.threadId),
    ...(binding?.contributors.map((contributor) => contributor.threadId) ?? []),
  ];
  const { visibleThreadIds } = await readWorkerEnvironmentAudienceAndWorkOffMain(dataRoot, {
    workspaceId: replaceNow.workspaceId,
    caller: context.caller,
    threadIds,
    turnIds: [],
    signal: context.signal,
  });
  const visible = new Set(visibleThreadIds);
  if (!visible.has(replaceNow.threadId) || memberRows.some((m) => !visible.has(m.threadId))) {
    throw new WorkerEnvironmentOperationError(
      WORKSPACE_ACCESS_DENIED.code,
      WORKSPACE_ACCESS_DENIED.message
    );
  }
  if (
    !binding ||
    binding.workspaceId !== replaceNow.workspaceId ||
    !['attached', 'unknown'].includes(binding.state) ||
    binding.currentSandboxBindingRef !== selected.sandboxBindingRef ||
    binding.contributors.length === 0 ||
    !binding.contributors.every(
      (contributor) =>
        contributor.workspaceId === replaceNow.workspaceId &&
        contributor.responsibleUserId === context.actor.userId &&
        visible.has(contributor.threadId)
    ) ||
    memberRows.some(
      (member) =>
        !binding.contributors.some(
          (contributor) =>
            contributor.workspaceId === member.workspaceId &&
            contributor.threadId === member.threadId &&
            contributor.responsibleUserId === context.actor.userId
        )
    )
  ) {
    throw unavailable('The resident Worker environment source audience is unavailable.');
  }
  return {
    affectedStorage: [{ expectedRevision: binding.revision, storageRef: binding.storageRef }],
    members: memberRows.map(({ threadId, turnId }) => ({ threadId, turnId })),
  };
}

async function requireCurrentCandidateAudiences(
  dependencies: CreateWorkerEnvironmentActivationInput,
  context: WorkerEnvironmentActivationContext,
  request: ActivateWorkerEnvironmentRequest
): Promise<void> {
  const replacement = request.replaceNow;
  if (!replacement) return;
  const { dataRoot, admission } = dependencies;
  await requireWorkspaceAuthority(admission, context.actor, replacement.workspaceId);
  const initialThreads = await readWorkerEnvironmentAudienceAndWorkOffMain(dataRoot, {
    workspaceId: replacement.workspaceId,
    caller: context.caller,
    threadIds: [replacement.threadId],
    turnIds: [],
    signal: context.signal,
  });
  if (!initialThreads.visibleThreadIds.includes(replacement.threadId)) {
    throw new WorkerEnvironmentOperationError(
      WORKSPACE_ACCESS_DENIED.code,
      WORKSPACE_ACCESS_DENIED.message
    );
  }
  if (!request.affectedStorage.length) return;
  const bindings = await readWorkerStorageBindingsByRefsOffMain(
    dataRoot,
    request.affectedStorage.map(({ storageRef }) => storageRef)
  );
  await dependencies.requireCurrentAdministrator(context.actor);
  await requireWorkspaceAuthority(admission, context.actor, replacement.workspaceId);
  if (bindings.length !== request.affectedStorage.length) {
    throw unavailable('Worker environment source access is unavailable.');
  }
  const threadIds = [
    replacement.threadId,
    ...bindings.flatMap(
      (binding) => binding?.contributors.map((contributor) => contributor.threadId) ?? []
    ),
  ];
  const { visibleThreadIds } = await readWorkerEnvironmentAudienceAndWorkOffMain(dataRoot, {
    workspaceId: replacement.workspaceId,
    caller: context.caller,
    threadIds,
    turnIds: [],
    signal: context.signal,
  });
  const visible = new Set(visibleThreadIds);
  if (!visible.has(replacement.threadId)) {
    throw new WorkerEnvironmentOperationError(
      WORKSPACE_ACCESS_DENIED.code,
      WORKSPACE_ACCESS_DENIED.message
    );
  }
  for (const [index, binding] of bindings.entries()) {
    if (
      !binding ||
      binding.storageRef !== request.affectedStorage[index]?.storageRef ||
      binding.workspaceId !== replacement.workspaceId ||
      binding.state === 'purged' ||
      binding.contributors.length === 0 ||
      !binding.contributors.every(
        (contributor) =>
          contributor.workspaceId === replacement.workspaceId &&
          contributor.responsibleUserId === context.actor.userId &&
          visible.has(contributor.threadId)
      )
    ) {
      throw new WorkerEnvironmentOperationError(
        WORKSPACE_ACCESS_DENIED.code,
        'Worker environment source access is unavailable.'
      );
    }
  }
}

async function requireExactResolvedCandidate(
  dependencies: Pick<CreateWorkerEnvironmentActivationInput, 'preparation'>,
  context: WorkerEnvironmentActivationContext,
  request: ActivateWorkerEnvironmentRequest
): Promise<ReadWorkerEnvironmentResolvedCandidate> {
  const candidate = await dependencies.preparation.readResolved(context, request.resolvedCandidate);
  const requestFacts = canonicalCandidateFacts(request);
  const resolvedFacts = canonicalCandidateFacts(candidate.resolved);
  const authoredFacts = canonicalCandidateFacts(candidate.authored);
  if (
    JSON.stringify(requestFacts) !== JSON.stringify(resolvedFacts) ||
    JSON.stringify(resolvedFacts) !== JSON.stringify(authoredFacts) ||
    JSON.stringify(candidate.resolved.authoredCandidate) !==
      JSON.stringify(candidate.authoredCandidate) ||
    JSON.stringify(candidate.resolvedCandidate) !== JSON.stringify(request.resolvedCandidate)
  ) {
    throw new WorkerEnvironmentOperationError(
      'candidate_conflict',
      'Activation request does not match its immutable candidate.'
    );
  }
  return candidate;
}

function canonicalCandidateFacts(input: {
  readonly affectedStorage: readonly WorkerEnvironmentAffectedStorage[];
  readonly configuration: WorkerEnvironmentConfiguration;
  readonly replaceNow: WorkerEnvironmentReplaceNow | null;
  readonly target: WorkerEnvironmentTarget;
}) {
  return {
    affectedStorage: canonicalWorkerEnvAffectedStorage(input.affectedStorage),
    configuration: {
      expectedRevision: input.configuration.expectedRevision,
      targetGeneration: input.configuration.targetGeneration,
    },
    replaceNow: input.replaceNow
      ? {
          prompt: input.replaceNow.prompt,
          threadId: input.replaceNow.threadId,
          workspaceId: input.replaceNow.workspaceId,
        }
      : null,
    target: { agentId: input.target.agentId, kind: 'agent' as const },
  };
}

function resolveActivationActorRef(context: WorkerEnvironmentActivationContext): ActorRef {
  if (context.actorRef) return context.actorRef;
  if (context.actor.kind === 'local' || context.actor.kind === 'session') {
    return { kind: 'user', id: context.actor.userId };
  }
  throw new WorkerEnvironmentOperationError(
    'invalid_request',
    'Authenticated actor reference is required to publish Agent configuration.'
  );
}

function deterministicActivationConfigRequestId(requestId: string): string {
  const hex = sha256CanonicalJson(['worker_environment.activate.config', requestId]);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `5${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}

async function prepareAgentConfigurationUpdate(
  readSelectedAgentConfig: ReadSelectedAgentConfiguration,
  configuration: WorkerEnvironmentConfiguration,
  target: WorkerEnvironmentTarget,
  image: Pick<ReadWorkerEnvironmentResolvedCandidate['resolved']['image'], 'digest'>,
  signal?: AbortSignal
) {
  let selected: Awaited<ReturnType<ReadSelectedAgentConfiguration>>;
  try {
    selected = await readSelectedAgentConfig(target.agentId, signal);
  } catch (cause) {
    if (
      cause instanceof WorkerEnvironmentOperationError ||
      cause instanceof StorageOperationRefusalError ||
      cause instanceof ControlStoreWorkerError ||
      (cause instanceof OperationError && cause.code === 'recovery_required')
    ) {
      throw cause;
    }
    throw new WorkerEnvironmentOperationError(
      'revision_conflict',
      'Agent configuration revision changed before activation.',
      { cause }
    );
  }
  if (
    !selected ||
    selected.revisionId !== configuration.expectedRevision ||
    selected.targetGeneration !== configuration.targetGeneration
  ) {
    throw new WorkerEnvironmentOperationError(
      'revision_conflict',
      'Agent configuration revision or installation generation changed before activation.'
    );
  }
  const current = parseAgentConfiguration(selected.document, target);
  const previousImage = current.runtime.image;
  const pinnedImage = {
    kind: 'reference' as const,
    pullPolicy: 'never' as const,
    ref: image.digest,
  };
  if (JSON.stringify(current.runtime.image) === JSON.stringify(pinnedImage)) {
    return {
      previousImage,
      text: null,
      targetGeneration: configuration.targetGeneration,
      configuration: { revision: selected.revisionId },
    };
  }
  const updatedCandidate: AgentConfigV2 = {
    ...current,
    runtime: {
      ...current.runtime,
      image: pinnedImage,
    },
  };
  const updated = parseAgentConfiguration(updatedCandidate, target);
  if (JSON.stringify(updated.runtime.image) !== JSON.stringify(pinnedImage)) {
    throw new WorkerEnvironmentOperationError(
      'invalid_request',
      'Agent configuration cannot accept the resolved image digest.'
    );
  }
  const text = agentKindDescriptor.formatExportText(updated);
  return {
    previousImage,
    text,
    targetGeneration: configuration.targetGeneration,
    configuration: null,
  };
}

/** An index reference is not the platform image that the Host selected. */
export async function activeWorkerDigest(
  dataRoot: string,
  image: AuthoredAgentConfig['runtime']['image'],
  release: PairedWorkerImage | null,
  host?: { os: string; architecture: string }
) {
  const ref = image.kind === 'reference' ? image.ref : null;
  const pin = namedWorkerDigest(ref);
  const choice = workerImageChoice(pin, release);
  if (choice.kind === 'index' && host) {
    const platform = `${host.os}/${host.architecture}`;
    return release?.platforms.find((p) => p.platform === platform)?.digest ?? null;
  }
  if (choice.kind === 'platform') return choice.key;
  const inputDigest = commandInputHash(materializeRuntimeImage(image));
  const settled = async (imageDigest: string | null) => {
    const { defaults } = await readWorkerImageEnvironmentOffMain(dataRoot, {
      imageDigest,
      inputDigest,
      mode: 'defaults',
    });
    return defaults?.imageDigest ?? null;
  };
  // An index can settle to a different digest. Activation then pins that platform in
  // the Agent file, so its declaration no longer has the original acquisition hash.
  const digest = await settled(null);
  if (digest) {
    const resolved = workerImageChoice(digest, release);
    if (resolved.kind === 'index' || (choice.kind === 'index' && resolved.kind !== 'platform'))
      return null;
    return digest;
  }
  if (!pin || choice.kind === 'index') return null;
  return (await settled(pin)) === pin ? pin : null;
}

/** Verified standing `worker-environment-maintenance` Policy grant identity (Decision 9087). */
export interface WorkerMaintenanceGrantIdentity {
  readonly statementId: string;
  readonly statementDigest: string;
  readonly responsibleUserId: string;
}

/**
 * Plans and returns an ordered Core SQLite Agent image update executed strictly under the verified
 * standing `worker-environment-maintenance` Policy grant inside the winning Core write transaction
 * (Decision 9087). Binds exact `expectedRevisionId`, `targetGeneration`, `agentId`, and standing
 * grant identity; refuses mismatch, revocation, expiry, or stale generation with `conflict` and
 * zero published writes, and fails closed explicitly on unknown commit outcomes.
 */
export async function planWorkerImageSelection(input: {
  readonly dataRoot: string;
  readonly readSelectedAgentConfig: ReadSelectedAgentConfiguration;
  readonly agent: AuthoredAgentConfig | AgentConfigV2;
  readonly digest: string;
  readonly permission: WorkerMaintenanceGrantIdentity;
  readonly requestId?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}) {
  const { dataRoot, readSelectedAgentConfig, agent, digest, permission, signal } = input;
  const selected = await readSelectedAgentConfig(agent.id, signal);
  if (!selected) {
    throw new Error('Worker Agent configuration not found.');
  }
  const { schemaVersion: _selectedSchemaVersion, ...selectedComparable } = selected.document;
  const { schemaVersion: _agentSchemaVersion, ...agentComparable } = agent;
  if (commandInputHash(selectedComparable) !== commandInputHash(agentComparable)) {
    throw new Error('Loaded Worker configuration changed.');
  }
  const { text } = await prepareAgentConfigurationUpdate(
    readSelectedAgentConfig,
    { expectedRevision: selected.revisionId, targetGeneration: selected.targetGeneration },
    { kind: 'agent', agentId: agent.id },
    { digest },
    signal
  );
  if (!text) throw new Error('Worker image selection changed.');
  const requestId = input.requestId ?? randomUUID();
  return async () => {
    try {
      const writeResult = await getCoreStorageClient(dataRoot).write(
        coreTarget(dataRoot),
        configStorageOperations.ops.applyWorkerMaintenanceAgentCore,
        {
          requestId,
          agentId: agent.id,
          expectedRevisionId: selected.revisionId,
          targetGeneration: selected.targetGeneration,
          targetImageDigest: digest,
          text,
          reason: `Automatic Worker image selection ${digest} for Agent ${agent.id} under standing grant ${permission.statementId}`,
          grant: {
            statementId: permission.statementId,
            statementDigest: permission.statementDigest,
            responsibleUserId: permission.responsibleUserId,
          },
        },
        { signal }
      );
      if (!writeResult.value.revision.decisionId || !writeResult.value.revision.auditEventId) {
        throw new WorkerEnvironmentOperationError(
          'recovery_required',
          'Committed automatic Worker image selection is missing its linked authority evidence.'
        );
      }
    } catch (error) {
      if (
        (error instanceof ControlStoreWorkerError && error.commit === 'unknown') ||
        (error instanceof StorageOperationRefusalError && error.code === 'recovery_required') ||
        (error instanceof OperationError && error.code === 'recovery_required')
      ) {
        throw new WorkerEnvironmentOperationError(
          'recovery_required',
          'Automatic Worker image selection outcome is unknown; inspect storage before retrying.',
          { cause: error }
        );
      }
      throw error;
    }
  };
}

function parseAgentConfiguration(
  document: unknown,
  target: WorkerEnvironmentTarget
): AgentConfigV2 {
  const parsed = AgentConfigV2Schema.safeParse(document);
  if (!parsed.success || parsed.data.id !== target.agentId) {
    throw new WorkerEnvironmentOperationError(
      'invalid_request',
      'Agent configuration does not match the requested target.'
    );
  }
  return parsed.data;
}

function requireExactAffectedStorage(
  expected: readonly WorkerEnvironmentAffectedStorage[],
  current: readonly WorkerEnvironmentAffectedStorage[]
): void {
  if (
    JSON.stringify(canonicalWorkerEnvAffectedStorage(expected)) !==
    JSON.stringify(canonicalWorkerEnvAffectedStorage(current))
  ) {
    throw new WorkerEnvironmentOperationError(
      'revision_conflict',
      'Affected Worker environment revisions changed before activation.'
    );
  }
}

function requireExactAffectedResult(
  expected: readonly WorkerEnvironmentAffectedStorage[],
  result: readonly AffectedResult[]
): AffectedResult[] {
  const allowedDispositions = new Set(['fenced', 'reattached', 'unchanged', 'unknown']);
  const expectedKeys = canonicalWorkerEnvAffectedStorage(expected).map(affectedKey);
  const parsed = result.map((entry) => ({
    disposition: entry.disposition,
    expectedRevision: entry.expectedRevision,
    storageRef: entry.storageRef,
  }));
  if (
    parsed.some((entry) => !allowedDispositions.has(entry.disposition)) ||
    JSON.stringify(expectedKeys) !==
      JSON.stringify(canonicalAffectedResult(parsed).map(affectedKey))
  ) {
    throw new Error('Runtime replacement result does not match the confirmed group.');
  }
  return canonicalAffectedResult(parsed);
}

function canonicalAffectedResult(values: readonly AffectedResult[]): AffectedResult[] {
  return values
    .map(({ disposition, expectedRevision, storageRef }) => ({
      disposition,
      expectedRevision,
      storageRef,
    }))
    .sort((left, right) => compareCodeUnits(left.storageRef, right.storageRef));
}

function affectedKey(value: WorkerEnvironmentAffectedStorage): string {
  return `${value.storageRef}:${value.expectedRevision}`;
}

function isProvedNonCommitPublicationRefusal(error: unknown): boolean {
  if (error instanceof WorkerEnvironmentOperationError) {
    return error.code !== 'recovery_required';
  }
  if (error instanceof StorageOperationRefusalError) {
    return error.code !== 'recovery_required';
  }
  if (error instanceof OperationError) {
    return (
      error.code !== 'recovery_required' &&
      (error.status === 400 ||
        error.status === 401 ||
        error.status === 403 ||
        error.status === 404 ||
        error.status === 409)
    );
  }
  if (error instanceof ControlStoreWorkerError) {
    return error.commit === 'not-committed';
  }
  return false;
}

async function observePreInterruptAffected(
  dataRoot: string,
  values: readonly WorkerEnvironmentAffectedStorage[]
): Promise<AffectedResult[]> {
  const canonical = canonicalWorkerEnvAffectedStorage(values);
  if (canonical.length === 0) return [];
  try {
    const bindings = await readWorkerStorageBindingsByRefsOffMain(
      dataRoot,
      canonical.map(({ storageRef }) => storageRef)
    );
    return canonical.map((value, index) => {
      const binding = bindings[index];
      const disposition =
        binding &&
        binding.storageRef === value.storageRef &&
        binding.state === 'idle' &&
        binding.currentSandboxBindingRef === null
          ? ('fenced' as const)
          : ('unchanged' as const);
      return { ...value, disposition };
    });
  } catch {
    return unchangedAffected(canonical);
  }
}

function unchangedAffected(values: readonly WorkerEnvironmentAffectedStorage[]): AffectedResult[] {
  return canonicalWorkerEnvAffectedStorage(values).map((value) => ({
    ...value,
    disposition: 'unchanged',
  }));
}

function unknownAffected(values: readonly WorkerEnvironmentAffectedStorage[]): AffectedResult[] {
  return canonicalWorkerEnvAffectedStorage(values).map((value) => ({
    ...value,
    disposition: 'unknown',
  }));
}

function unavailable(message: string): WorkerEnvironmentOperationError {
  return new WorkerEnvironmentOperationError('unavailable', message);
}
