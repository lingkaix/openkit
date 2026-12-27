import {
  type ActivateWorkerEnvironmentRequest,
  ActivateWorkerEnvironmentRequestSchema,
  type ActivateWorkerEnvironmentResponse,
  ActivateWorkerEnvironmentResponseSchema,
  type WorkerEnvironmentAffectedStorage,
  type WorkerEnvironmentCandidateRef,
  type WorkerEnvironmentConfiguration,
  type WorkerEnvironmentReplaceNow,
  type WorkerEnvironmentTarget,
  workerEnvironmentActivationConfirmation,
} from '@openkit/app-api-schemas';
import { type AuthoredAgentConfig, AuthoredAgentConfigSchema } from '@openkit/config-schema';
import { compareCodeUnits } from '@openkit/protocol';
import { NativeEnvironmentRecordSchema } from '@openkit/worker-protocol';
import { applyEdits, modify, type ParseError, parse } from 'jsonc-parser';
import { auditAuthenticationFromActor } from '../auth/audit-attribution.js';
import type { Actor } from '../auth/identity.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import type { AsyncRuntimeConfigFileService } from '../config/runtime-config-files.js';
import type { PairedWorkerImage } from '../diagnostics/release-identity.js';
import {
  admitWorkerImageEnvironmentOffMain,
  readWorkerImageEnvironmentOffMain,
} from '../hosts/nanohost-desired-objects-storage-ops.js';
import { type OperationAdmissionOwner, workspaceAuthority } from '../operation-admission.js';
import { WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { isWorkspaceOperationAuthorized } from '../policy/operation-authorizer.js';
import type { WorkerEnvironmentRuntimeEffects } from '../runtime/worker-environment-runtime-effects.js';
import {
  readWorkerEnvironmentGroupOffMain,
  readWorkerStorageBindingsByRefsOffMain,
} from '../runtime/worker-storage-binding-storage-ops.js';
import { commandInputHash } from '../storage/control-store-input.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { WorkerEnvironmentOperationError } from './worker-environment-operations.js';
import {
  type DeriveWorkerEnvironmentAffectedStorageInput,
  materializeRuntimeImage,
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

type ConfigFiles = Pick<AsyncRuntimeConfigFileService, 'readFile' | 'updateFile'>;
type EstablishedConfiguration = NonNullable<ActivateWorkerEnvironmentResponse['configuration']>;
type AffectedResult = ActivateWorkerEnvironmentResponse['affected'][number];

/** Current caller context for one Worker environment activation. */
export interface WorkerEnvironmentActivationContext {
  readonly actor: Actor;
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
  readonly configFilesForActor: (actor: Actor) => ConfigFiles;
  readonly preparation: Pick<WorkerEnvironmentPreparation, 'readResolved'>;
  readonly requireCurrentAdministrator: (actor: Actor) => Promise<void>;
  readonly replaceResidentWork?: ReplaceWorkerEnvironmentResidentWork | undefined;
  readonly reloadRuntimeConfig: () =>
    | Awaited<ReturnType<RuntimeConfigManager['reload']>>
    | ReturnType<RuntimeConfigManager['reload']>;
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

      const configFiles = dependencies.configFilesForActor(context.actor);
      const configurationUpdate = await prepareAgentConfigurationUpdate(
        configFiles,
        request.configuration,
        request.target,
        currentCandidate.resolved.image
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
      await prepareAgentConfigurationUpdate(
        configFiles,
        request.configuration,
        request.target,
        currentCandidate.resolved.image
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
      try {
        await dependencies.requireCurrentAdministrator(context.actor);
        await requireCurrentCandidateAudiences(dependencies, context, request);
        if (request.replaceNow) {
          const currentGroup = await deriveResidentGroup(dependencies, context, request.replaceNow);
          requireExactAffectedStorage(request.affectedStorage, currentGroup.affectedStorage);
        }
        await dependencies.requireCurrentAdministrator(context.actor);
        await requireExactResolvedCandidate(dependencies, context, request);
        if (configurationUpdate.content !== null) {
          const written = await configFiles.updateFile({
            content: configurationUpdate.content,
            expectedRevision: request.configuration.expectedRevision,
            id: request.configuration.fileId,
            kind: 'agent',
          });
          if (
            written.file.id !== request.configuration.fileId ||
            written.file.kind !== 'agent' ||
            !written.file.revision
          ) {
            throw new Error('Agent configuration write result is inconsistent.');
          }
          configuration = { fileId: written.file.id, revision: written.file.revision };
        } else {
          configuration = configurationUpdate.configuration;
        }
        await history.record(request.target.agentId, inspection.imageDigest);
        reloadApplied = (await dependencies.reloadRuntimeConfig()).status === 'applied';
      } catch {
        reloadApplied = false;
      }

      if (configuration && reloadApplied && request.replaceNow && group) {
        try {
          if (!dependencies.replaceResidentWork) {
            throw new Error('Resident replacement runner is unavailable.');
          }
          await dependencies.requireCurrentAdministrator(context.actor);
          await requireCurrentCandidateAudiences(dependencies, context, request);
          const currentGroup = await deriveResidentGroup(dependencies, context, request.replaceNow);
          await dependencies.requireCurrentAdministrator(context.actor);
          await requireExactResolvedCandidate(dependencies, context, request);
          requireExactAffectedStorage(request.affectedStorage, currentGroup.affectedStorage);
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
            })
          );
        } catch {
          affected = unknownAffected(request.affectedStorage);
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
    ) !== JSON.stringify(canonicalWorkerEnvAffectedStorage(request.affectedStorage)) ||
    (parsed.data.configuration !== null &&
      parsed.data.configuration.fileId !== request.configuration.fileId)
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
      fileId: input.configuration.fileId,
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

async function prepareAgentConfigurationUpdate(
  configFiles: ConfigFiles,
  configuration: WorkerEnvironmentConfiguration,
  target: WorkerEnvironmentTarget,
  image: Pick<ReadWorkerEnvironmentResolvedCandidate['resolved']['image'], 'digest'>
) {
  let read: Awaited<ReturnType<ConfigFiles['readFile']>>;
  try {
    read = await configFiles.readFile(configuration.fileId);
  } catch (cause) {
    throw new WorkerEnvironmentOperationError(
      'revision_conflict',
      'Agent configuration revision changed before activation.',
      { cause }
    );
  }
  if (
    read.file.id !== configuration.fileId ||
    read.file.kind !== 'agent' ||
    read.file.revision !== configuration.expectedRevision
  ) {
    throw new WorkerEnvironmentOperationError(
      'revision_conflict',
      'Agent configuration revision changed before activation.'
    );
  }
  const current = parseAgentConfiguration(read.content, target);
  const previousImage = current.runtime.image;
  const pinnedImage = {
    kind: 'reference' as const,
    pullPolicy: 'never' as const,
    ref: image.digest,
  };
  if (JSON.stringify(current.runtime.image) === JSON.stringify(pinnedImage)) {
    return {
      previousImage,
      content: null,
      configuration: { fileId: read.file.id, revision: read.file.revision },
    };
  }
  let content: string;
  try {
    content = applyEdits(
      read.content,
      modify(read.content, ['runtime', 'image'], pinnedImage, {
        formattingOptions: { eol: '\n', insertSpaces: true, tabSize: 2 },
      })
    );
  } catch (cause) {
    throw new WorkerEnvironmentOperationError(
      'invalid_request',
      'Agent configuration cannot accept the resolved image digest.',
      { cause }
    );
  }
  const updated = parseAgentConfiguration(content, target);
  if (JSON.stringify(updated.runtime.image) !== JSON.stringify(pinnedImage)) {
    throw new WorkerEnvironmentOperationError(
      'invalid_request',
      'Agent configuration cannot accept the resolved image digest.'
    );
  }
  return { previousImage, content, configuration: null };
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

/** Compare the actual Agent file to the admitted manifest before preparing its revision-bound edit. */
export async function planWorkerImageSelection(
  files: AsyncRuntimeConfigFileService,
  agent: AuthoredAgentConfig,
  digest: string
) {
  const { files: entries } = await files.listFiles();
  for (const file of entries) {
    if (file.kind !== 'agent' || !file.revision) continue;
    const read = await files.readFile(file.id);
    const current = AuthoredAgentConfigSchema.safeParse(
      parse(read.content, [], { allowTrailingComma: true })
    );
    if (!current.success || current.data.id !== agent.id) continue;
    if (commandInputHash(current.data) !== commandInputHash(agent))
      throw new Error('Loaded Worker configuration changed.');
    const expectedRevision = file.revision;
    const { content } = await prepareAgentConfigurationUpdate(
      files,
      { fileId: file.id, expectedRevision },
      { kind: 'agent', agentId: agent.id },
      { digest }
    );
    if (!content) throw new Error('Worker image selection changed.');
    return async () => {
      const written = await files.updateFile({
        content,
        expectedRevision,
        id: file.id,
        kind: 'agent',
      });
      if (written.file.id !== file.id || written.file.kind !== 'agent' || !written.file.revision)
        throw new Error('Worker image selection outcome is unknown.');
    };
  }
  throw new Error('Worker Agent configuration not found.');
}

function parseAgentConfiguration(content: string, target: WorkerEnvironmentTarget) {
  const errors: ParseError[] = [];
  const parsedJson = parse(content, errors, { allowTrailingComma: true });
  const parsed = errors.length === 0 ? AuthoredAgentConfigSchema.safeParse(parsedJson) : null;
  if (!parsed?.success || parsed.data.id !== target.agentId) {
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
