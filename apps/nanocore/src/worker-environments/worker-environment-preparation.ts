import { createHash } from 'node:crypto';
import {
  isLegacyWorkerEnvironmentConfiguration,
  type PrepareWorkerEnvironmentRequest,
  PrepareWorkerEnvironmentRequestSchema,
  type PrepareWorkerEnvironmentResponse,
  PrepareWorkerEnvironmentResponseSchema,
  type RetainedWorkerEnvironmentAuthoredCandidateArtifact,
  RetainedWorkerEnvironmentAuthoredCandidateArtifactSchema,
  type RetainedWorkerEnvironmentResolvedCandidateArtifact,
  RetainedWorkerEnvironmentResolvedCandidateArtifactSchema,
  type WorkerEnvironmentAccepted,
  type WorkerEnvironmentAuthoredCandidateArtifact,
  WorkerEnvironmentAuthoredCandidateArtifactSchema,
  type WorkerEnvironmentCandidateRef,
  type WorkerEnvironmentConfiguration,
  type WorkerEnvironmentPreparationView,
  type WorkerEnvironmentReplaceNow,
  type WorkerEnvironmentResolvedCandidateArtifact,
  WorkerEnvironmentResolvedCandidateArtifactSchema,
  type WorkerEnvironmentTarget,
  workerEnvironmentActivationConfirmation,
} from '@openkit/app-api-schemas';
import {
  type AgentConfigV2,
  AgentConfigV2Schema,
  type AgentEnvironmentPackage,
  AuthoredAgentRuntimeSchema,
} from '@openkit/config-schema';
import { compareCodeUnits, type Turn } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import type { HostImageObjectSpec, HostObjectStatus } from '@openkit/worker-protocol';
import { ZodError } from 'zod';
import { auditAuthenticationFromActor } from '../auth/audit-attribution.js';
import type { Actor } from '../auth/identity.js';
import { agentKindDescriptor } from '../config/config-kind-descriptors.js';
import {
  NanoHostEffectNotEnqueuedError,
  workerEnvironmentEffectRequestId,
} from '../hosts/nanohost-effect-identity.js';
import { NanoHostObjectExchangeError } from '../hosts/nanohost-object-exchange.js';
import { IdempotencyKeyConflictError, OperationError } from '../operation-error.js';
import { WorkerReleaseIncompatibleError } from '../runtime/worker-contract-check.js';
import type {
  PreparedWorkerEnvironmentImage,
  WorkerEnvironmentRuntimeEffects,
} from '../runtime/worker-environment-runtime-effects.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { coreTarget } from '../storage/workspace-target.js';
import { configStorageOperations } from '../storage-operations/config.js';
import { boundErrorText, formatToolInputError } from '../tool-input.js';
import {
  imagePreparationFailed,
  imagePreparationInterrupted,
} from '../turns/turn-error-presentation.js';
import { WorkerEnvironmentOperationError } from './worker-environment-operations.js';
import {
  acceptWorkerEnvironmentPrepareOffMain,
  canonicalWorkerEnvAffectedStorage,
  checkWorkerEnvironmentPrepareOffMain,
  completeWorkerEnvironmentPrepareOffMain,
  failWorkerEnvironmentPrepareOffMain,
  listPendingWorkerEnvironmentPreparationsOffMain,
  type PendingWorkerEnvironmentPreparation,
  type PreparationCredentialRef,
  readWorkerEnvironmentAuthoredForRecoveryOffMain,
  readWorkerEnvironmentCandidatePairOffMain,
  readWorkerEnvironmentPreparationOffMain,
  recoverWorkerEnvironmentPrepareOffMain,
  type StoredWorkerEnvironmentCandidatePair,
  sameWorkerEnvCandidateBaseline,
  verifyPendingWorkerEnvironmentPrepareOffMain,
} from './worker-environment-storage-ops.js';

export type { PendingWorkerEnvironmentPreparation };

/** Parsed immutable candidate pair and its authorized private home. */
export interface ReadWorkerEnvironmentResolvedCandidate {
  readonly authored: WorkerEnvironmentAuthoredCandidateArtifact;
  readonly authoredCandidate: WorkerEnvironmentCandidateRef;
  readonly resolved: WorkerEnvironmentResolvedCandidateArtifact;
  readonly resolvedCandidate: WorkerEnvironmentCandidateRef;
  readonly threadId: string;
  readonly workspaceId: string;
}

/** Parsed immutable candidate pair for read-only evidence inspection (current or pre-9007 legacy). */
export interface RetainedWorkerEnvironmentCandidatePair {
  readonly authored: RetainedWorkerEnvironmentAuthoredCandidateArtifact;
  readonly authoredCandidate: WorkerEnvironmentCandidateRef;
  readonly resolved: RetainedWorkerEnvironmentResolvedCandidateArtifact;
  readonly resolvedCandidate: WorkerEnvironmentCandidateRef;
  readonly resolvedCreatedAt: string;
  readonly threadId: string;
  readonly workspaceId: string;
  readonly isLegacy: boolean;
}

/** Decodes one stored immutable authored candidate Artifact for read-only evidence inspection. */
export function parseRetainedWorkerEnvironmentAuthoredBody(
  bodyJson: string
): RetainedWorkerEnvironmentAuthoredCandidateArtifact {
  let value: unknown;
  try {
    value = JSON.parse(bodyJson);
  } catch (cause) {
    throw new WorkerEnvironmentOperationError(
      'candidate_conflict',
      'Authored candidate is invalid.',
      { cause }
    );
  }
  const parsed = RetainedWorkerEnvironmentAuthoredCandidateArtifactSchema.safeParse(value);
  if (!parsed.success || JSON.stringify(parsed.data) !== bodyJson) {
    throw new WorkerEnvironmentOperationError(
      'candidate_conflict',
      'Authored candidate is invalid.'
    );
  }
  return parsed.data;
}

/** Decodes one stored immutable candidate pair for read-only evidence inspection (preserving pre-9007 Artifacts). */
export function parseRetainedWorkerEnvironmentCandidatePair(
  stored: StoredWorkerEnvironmentCandidatePair
): RetainedWorkerEnvironmentCandidatePair {
  const authored = parseRetainedWorkerEnvironmentAuthoredBody(stored.authoredBody);
  let resolvedValue: unknown;
  try {
    resolvedValue = JSON.parse(stored.resolvedBody);
  } catch (cause) {
    throw new WorkerEnvironmentOperationError(
      'candidate_conflict',
      'Resolved candidate is invalid.',
      { cause }
    );
  }
  const resolvedParsed =
    RetainedWorkerEnvironmentResolvedCandidateArtifactSchema.safeParse(resolvedValue);
  if (!resolvedParsed.success || JSON.stringify(resolvedParsed.data) !== stored.resolvedBody) {
    throw new WorkerEnvironmentOperationError(
      'candidate_conflict',
      'Resolved candidate is invalid.'
    );
  }
  if (!sameWorkerEnvCandidateBaseline(authored, resolvedParsed.data)) {
    throw new WorkerEnvironmentOperationError(
      'candidate_conflict',
      'Resolved candidate does not match its authored candidate.'
    );
  }
  return {
    authored,
    authoredCandidate: stored.authoredCandidate,
    resolved: resolvedParsed.data,
    resolvedCandidate: stored.resolvedCandidate,
    resolvedCreatedAt: stored.resolvedCreatedAt,
    threadId: stored.threadId,
    workspaceId: stored.workspaceId,
    isLegacy: isLegacyWorkerEnvironmentConfiguration(authored.configuration),
  };
}

function parseStoredAuthoredBody(bodyJson: string): WorkerEnvironmentAuthoredCandidateArtifact {
  const retained = parseRetainedWorkerEnvironmentAuthoredBody(bodyJson);
  if (isLegacyWorkerEnvironmentConfiguration(retained.configuration)) {
    throw new WorkerEnvironmentOperationError(
      'candidate_conflict',
      'Historic file-based Worker environment candidate cannot authorize current preparation.'
    );
  }
  const parsed = WorkerEnvironmentAuthoredCandidateArtifactSchema.safeParse(retained);
  if (!parsed.success || JSON.stringify(parsed.data) !== bodyJson) {
    throw new WorkerEnvironmentOperationError(
      'candidate_conflict',
      'Authored candidate is invalid.'
    );
  }
  return parsed.data;
}

function parseStoredCandidatePair(
  stored: StoredWorkerEnvironmentCandidatePair
): ReadWorkerEnvironmentResolvedCandidate & { readonly resolvedCreatedAt: string } {
  const retained = parseRetainedWorkerEnvironmentCandidatePair(stored);
  if (retained.isLegacy) {
    throw new WorkerEnvironmentOperationError(
      'candidate_conflict',
      'Historic file-based Worker environment candidate cannot authorize current activation or recovery.'
    );
  }
  const authoredParsed = WorkerEnvironmentAuthoredCandidateArtifactSchema.safeParse(
    retained.authored
  );
  const resolvedParsed = WorkerEnvironmentResolvedCandidateArtifactSchema.safeParse(
    retained.resolved
  );
  if (
    !authoredParsed.success ||
    !resolvedParsed.success ||
    JSON.stringify(authoredParsed.data) !== stored.authoredBody ||
    JSON.stringify(resolvedParsed.data) !== stored.resolvedBody
  ) {
    throw new WorkerEnvironmentOperationError(
      'candidate_conflict',
      'Resolved candidate is invalid.'
    );
  }
  return {
    authored: authoredParsed.data,
    authoredCandidate: stored.authoredCandidate,
    resolved: resolvedParsed.data,
    resolvedCandidate: stored.resolvedCandidate,
    resolvedCreatedAt: stored.resolvedCreatedAt,
    threadId: stored.threadId,
    workspaceId: stored.workspaceId,
  };
}

function buildPreparationResponse(
  requestId: string,
  pair: ReadWorkerEnvironmentResolvedCandidate & { readonly resolvedCreatedAt: string }
): PrepareWorkerEnvironmentResponse {
  return PrepareWorkerEnvironmentResponseSchema.parse({
    activationConfirmation: workerEnvironmentActivationConfirmation({
      affectedStorage: pair.resolved.affectedStorage,
      configuration: pair.resolved.configuration,
      image: pair.resolved.image,
      replaceNow: pair.resolved.replaceNow,
      resolvedCandidate: pair.resolvedCandidate,
      target: pair.resolved.target,
    }),
    affectedStorage: pair.resolved.affectedStorage,
    authoredCandidate: pair.authoredCandidate,
    configuration: pair.resolved.configuration,
    image: pair.resolved.image,
    preparedAt: pair.resolvedCreatedAt,
    replaceNow: pair.resolved.replaceNow,
    requestId,
    resolvedCandidate: pair.resolvedCandidate,
    target: pair.resolved.target,
  });
}

/** Snapshot of one selected Server Agent configuration revision read off-Main from Core SQLite (9007). */
export interface SelectedAgentConfigurationSnapshot {
  readonly agentId: string;
  readonly revisionId: string;
  readonly documentDigest: string;
  readonly targetGeneration: string;
  readonly document: AgentConfigV2;
  readonly text: string;
}

/** Off-Main reader for the currently selected Server Agent configuration head. */
export type ReadSelectedAgentConfiguration = (
  agentId: string,
  signal?: AbortSignal
) => Promise<SelectedAgentConfigurationSnapshot | null>;

type RuntimeImage = AgentEnvironmentPackage['runtime']['image'];

/** Reads the currently selected Server Agent head and trusted generation off-Main from Core SQLite. */
export async function readSelectedAgentConfigurationOffMain(
  dataRoot: string,
  agentId: string,
  signal?: AbortSignal
): Promise<SelectedAgentConfigurationSnapshot | null> {
  const key = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'agent' as const,
    instanceId: agentId,
  };
  const read = await getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    configStorageOperations.ops.readHeadOrRevisionWithGenerationCore,
    { key },
    { signal }
  );
  if (!read.selected || read.selected.removed) {
    return null;
  }
  const parsed = AgentConfigV2Schema.safeParse(read.selected.document);
  if (!parsed.success || parsed.data.id !== agentId) {
    throw new WorkerEnvironmentOperationError(
      'recovery_required',
      'Selected Agent configuration in Core storage is invalid.'
    );
  }
  return {
    agentId,
    revisionId: read.selected.revisionId,
    documentDigest: read.selected.documentDigest,
    targetGeneration: read.targetGeneration,
    document: parsed.data,
    text: agentKindDescriptor.formatExportText(parsed.data),
  };
}

/** Current caller context for one private environment preparation operation. */
export interface WorkerEnvironmentPreparationContext {
  /** Authenticated user whose current administrator authority is rechecked. */
  readonly actor: Actor;
  /** Admitted storage caller passed into off-Main Workspace operations. */
  readonly caller: StorageCaller;
  /** Optional request cancellation signal. */
  readonly signal?: AbortSignal | undefined;
}

/** Current affected association derivation owned by replacement admission. */
export interface DeriveWorkerEnvironmentAffectedStorageInput {
  readonly actor: Actor;
  readonly caller: StorageCaller;
  readonly configuration: WorkerEnvironmentConfiguration;
  readonly replaceNow: WorkerEnvironmentReplaceNow | null;
  readonly target: WorkerEnvironmentTarget;
  readonly signal?: AbortSignal | undefined;
}

type ImageBinding = {
  readonly objectId: string;
  readonly operation: 'image.acquire' | 'image.build';
  readonly spec: HostImageObjectSpec;
  readonly dockerfileBody?: Buffer | undefined;
  readonly settlementMeta: {
    readonly operation: 'image.acquire' | 'image.build';
    readonly authoredArtifactId: string;
    readonly authoredArtifactVersion: 1;
    readonly authoredContentDigest: string;
    readonly inputDigest: string;
  };
};

type DesiredImage = {
  readonly targetId: string;
  readonly objectId: string;
  readonly kind: string;
  readonly spec: Record<string, unknown>;
  readonly settlementMeta: Record<string, unknown> | null;
  readonly lastStatus: HostObjectStatus | null;
  readonly settledAt: string | null;
};

// The Host sends free text. Only these static NanoHost diagnostics can enter operator fields.
const imageRefusalReasons = [
  'image.acquire reference invalid',
  'image.acquire rejected',
  'image.acquire failed',
  'image.acquire digest mismatch',
  'image.acquire invalid OCI result',
  'image.acquire import failed',
  'image.acquire result rejected',
  'unsupported archive header',
  'unsupported manifest media type',
  'image index has no host platform',
  'image index host platform is ambiguous',
  'image.build spec invalid',
  'image.build rejected',
  'image.build context rejected',
  'image.build arguments rejected',
  'image.build lineage rejected',
  'image.build failed',
  'image.build import failed',
  'image.build result rejected',
  'image.inspect digest invalid',
  'image.inspect digest mismatch',
  'image.inspect result invalid',
  'image.inspect config invalid',
  'image.inspect numeric user invalid',
  'image.inspect WorkingDir invalid',
  'image.inspect Volumes missing',
  'image.inspect storage layout invalid',
  'image.inspect platform invalid',
  'image.inspect environment invalid',
];

class ImageAdmissionPending extends Error {}
class ImagePreparationError extends Error {
  constructor(
    readonly failure: typeof imagePreparationFailed | typeof imagePreparationInterrupted,
    readonly reason: string,
    options: ErrorOptions
  ) {
    super(failure.message, options);
  }
}

/** Dependencies for off-Main immutable Worker environment preparation. */
export interface CreateWorkerEnvironmentPreparationInput {
  /** Data root owning Core, NanoHost, and Workspace databases. */
  readonly dataRoot: string;
  /** Durable Host desired-image owner adapter. */
  readonly imageObjects: {
    waitForReady(signal?: AbortSignal): Promise<void>;
    describe(
      operation: ImageBinding['operation'],
      image: RuntimeImage
    ): Pick<ImageBinding, 'spec' | 'dockerfileBody'>;
    read(objectId: string): Promise<DesiredImage | null>;
    admit(
      input: ImageBinding & {
        readonly authorize: () => Promise<boolean>;
      }
    ): Promise<void>;
    result(input: DesiredImage): Promise<unknown>;
  };
  /** Process shutdown AbortSignal so background continuations stop cleanly. */
  readonly shutdown?: AbortSignal | undefined;
  /** Rechecks current usable deployment-administrator authority for a live caller or throws. */
  readonly requireCurrentAdministrator: (actor: Actor) => Promise<void>;
  /** Rehydrates and rechecks the exact initiating credential reference for background continuation. */
  readonly resumeActor: (
    workspaceId: string,
    userId: string,
    originalAuth: PreparationCredentialRef
  ) => Promise<WorkerEnvironmentPreparationContext | null>;
  /** Resolves the authenticated user's personal Workspace id off-Main. */
  readonly resolvePersonalWorkspaceId: (userId: string) => Promise<string>;
  /** Derives the exact current resident association group selected by replaceNow. */
  readonly deriveAffectedStorage: (
    input: DeriveWorkerEnvironmentAffectedStorageInput
  ) => Promise<readonly { readonly expectedRevision: number; readonly storageRef: string }[]>;
  /** Reads the currently selected Server Agent revision off-Main from Core SQLite. */
  readonly readSelectedAgentConfig: ReadSelectedAgentConfiguration;
  /** Existing image inspection and result-only recovery effects. */
  readonly runtimeEffects: WorkerEnvironmentRuntimeEffects;
}

/** Immutable preparation service shared by public operations and `turn.read`. */
export interface WorkerEnvironmentPreparation {
  /** Accept one direct preparation; the publication Turn owns its continuation. */
  accept(
    context: WorkerEnvironmentPreparationContext,
    request: Extract<PrepareWorkerEnvironmentRequest, { mode: 'prepare' }>
  ): Promise<WorkerEnvironmentAccepted>;
  /** Read the exact preparation result in an authorized administration Turn, with that Turn as the same read saw it. */
  observe(
    context: WorkerEnvironmentPreparationContext,
    input: { readonly workspaceId: string; readonly threadId: string; readonly turnId: string }
  ): Promise<
    { readonly turn: Turn; readonly preparation: WorkerEnvironmentPreparationView } | undefined
  >;
  /** Recovers a previously accepted candidate without acquiring or building an image. */
  recover(
    context: WorkerEnvironmentPreparationContext,
    request: Extract<PrepareWorkerEnvironmentRequest, { mode: 'recover' }>
  ): Promise<PrepareWorkerEnvironmentResponse>;
  /** Reads one exact resolved candidate pair after current private-home authorization. */
  readResolved(
    context: WorkerEnvironmentPreparationContext,
    resolvedCandidate: WorkerEnvironmentCandidateRef
  ): Promise<ReadWorkerEnvironmentResolvedCandidate>;
  /** Resumes any unfinished direct preparations across the given Workspaces after boot. */
  resumePendingInWorkspaces(workspaceIds: readonly string[]): Promise<void>;
}

/** Reads and validates one exact currently selected Server Agent revision off Main (9007). */
export async function readWorkerEnvironmentTargetManifest(
  readSelectedAgentConfig: ReadSelectedAgentConfiguration,
  input: {
    readonly configuration: WorkerEnvironmentConfiguration;
    readonly target: WorkerEnvironmentTarget;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<SelectedAgentConfigurationSnapshot> {
  let selected: SelectedAgentConfigurationSnapshot | null;
  try {
    selected = await readSelectedAgentConfig(input.target.agentId, input.signal);
  } catch (error) {
    if (
      error instanceof WorkerEnvironmentOperationError ||
      error instanceof StorageOperationRefusalError ||
      error instanceof ControlStoreWorkerError ||
      (error instanceof OperationError && error.code === 'recovery_required')
    ) {
      throw error;
    }
    throw new WorkerEnvironmentOperationError(
      'revision_conflict',
      error instanceof Error ? error.message : 'Agent configuration is unavailable.',
      { cause: error }
    );
  }
  if (
    !selected ||
    selected.revisionId !== input.configuration.expectedRevision ||
    selected.targetGeneration !== input.configuration.targetGeneration
  ) {
    throw new WorkerEnvironmentOperationError(
      'revision_conflict',
      'Agent configuration revision or installation generation changed before preparation.'
    );
  }
  const parsed = AgentConfigV2Schema.safeParse(selected.document);
  if (!parsed.success || parsed.data.id !== input.target.agentId) {
    throw new WorkerEnvironmentOperationError(
      'invalid_request',
      'Agent configuration does not match the requested target.'
    );
  }
  return selected;
}

/** Materializes the authored manifest image into the content-addressed runtime effect shape. */
export function materializeRuntimeImage(
  image: WorkerEnvironmentAuthoredCandidateArtifact['declaration']
): RuntimeImage {
  if (image.kind === 'reference') return image;
  const argumentsJson = JSON.stringify(
    Object.fromEntries(
      Object.entries(image.arguments).sort(([left], [right]) => compareCodeUnits(left, right))
    )
  );
  return {
    ...image,
    argumentsDigest: digest(argumentsJson),
    input: { ...image.input, digest: digest(image.input.content) },
  };
}

/** Creates the off-Main immutable Worker environment preparation owner. */
export function createWorkerEnvironmentPreparation(
  dependencies: CreateWorkerEnvironmentPreparationInput
): WorkerEnvironmentPreparation {
  const { dataRoot, imageObjects, shutdown } = dependencies;
  const continuations = new Map<string, Promise<void>>();

  function imageBinding(
    workspaceId: string,
    requestId: string,
    candidate: WorkerEnvironmentCandidateRef,
    image: RuntimeImage
  ): ImageBinding {
    const operation = image.kind === 'build' ? 'image.build' : 'image.acquire';
    return {
      objectId: commandInputHash({
        command: 'worker_environment.prepare',
        workspaceId,
        requestId,
      }).slice('sha256:'.length),
      operation,
      ...imageObjects.describe(operation, image),
      settlementMeta: {
        operation,
        authoredArtifactId: candidate.artifactId,
        authoredArtifactVersion: 1,
        authoredContentDigest: candidate.contentDigest,
        inputDigest: commandInputHash(image),
      },
    };
  }

  async function readBoundImage(binding: ImageBinding): Promise<DesiredImage | null> {
    const row = await imageObjects.read(binding.objectId);
    if (
      row &&
      (row.objectId !== binding.objectId ||
        row.kind !== 'image' ||
        commandInputHash(row.spec) !== commandInputHash(binding.spec) ||
        Object.entries(binding.settlementMeta).some(
          ([key, value]) => row.settlementMeta?.[key] !== value
        ))
    ) {
      throw recoveryRequired('Desired image does not match the accepted candidate.');
    }
    return row;
  }

  async function requireLiveBaseline(
    context: WorkerEnvironmentPreparationContext,
    authored: WorkerEnvironmentAuthoredCandidateArtifact
  ): Promise<void> {
    await dependencies.requireCurrentAdministrator(context.actor);
    const current = canonicalWorkerEnvAffectedStorage(
      await dependencies.deriveAffectedStorage({
        actor: context.actor,
        caller: context.caller,
        configuration: authored.configuration,
        replaceNow: authored.replaceNow,
        target: authored.target,
        signal: context.signal,
      })
    );
    if (JSON.stringify(current) !== JSON.stringify(authored.affectedStorage)) {
      throw new WorkerEnvironmentOperationError(
        'revision_conflict',
        'Affected Worker environment revisions changed during preparation.'
      );
    }
    await dependencies.requireCurrentAdministrator(context.actor);
    await readWorkerEnvironmentTargetManifest(dependencies.readSelectedAgentConfig, {
      configuration: authored.configuration,
      target: authored.target,
      signal: context.signal,
    });
  }

  async function requirePendingBaseline(
    pending: PendingWorkerEnvironmentPreparation,
    authored: WorkerEnvironmentAuthoredCandidateArtifact
  ): Promise<WorkerEnvironmentPreparationContext> {
    if (!pending.originalAuth) {
      throw recoveryRequired('Missing exact preparation acceptance.');
    }
    const verified = await verifyPendingWorkerEnvironmentPrepareOffMain(dataRoot, {
      workspaceId: pending.workspaceId,
      userId: pending.userId,
      threadId: pending.threadId,
      turnId: pending.turnId,
      requestId: pending.requestId,
      authoredCandidate: pending.authoredCandidate,
      originalAuth: pending.originalAuth,
      signal: shutdown,
    });
    if (!verified.valid) {
      throw recoveryRequired('Missing exact preparation acceptance.');
    }
    const resumed = await dependencies.resumeActor(
      pending.workspaceId,
      pending.userId,
      pending.originalAuth
    );
    if (!resumed) {
      throw recoveryRequired('Preparation authority unavailable.');
    }
    await requireLiveBaseline(resumed, authored);
    return resumed;
  }

  async function desiredImage(
    binding: ImageBinding,
    image: RuntimeImage,
    authorize: () => Promise<boolean>,
    allowAdmission: boolean
  ): Promise<PreparedWorkerEnvironmentImage> {
    let admitted = await readBoundImage(binding);
    if (!admitted) {
      if (!allowAdmission) throw recoveryRequired('The original image object is missing.');
      if (!(await authorize())) throw recoveryRequired('Preparation authority unavailable.');
      let cause: unknown;
      try {
        await imageObjects.admit({ ...binding, authorize });
      } catch (error) {
        cause = error;
      }
      admitted = await readBoundImage(binding);
      if (!admitted) {
        if (cause instanceof WorkerReleaseIncompatibleError) throw cause;
        if (isLastingAdmissionRefusal(cause)) {
          throw new WorkerEnvironmentOperationError(
            'invalid_request',
            lastingFailureMessage(cause),
            { cause }
          );
        }
        throw new ImageAdmissionPending('Image admission unconfirmed.', { cause });
      }
    }
    let result: unknown;
    try {
      result = await imageObjects.result(admitted);
    } catch (error) {
      const current = await readBoundImage(binding);
      if (current?.lastStatus?.phase === 'failed' && current.settledAt) {
        const { cause } = current.lastStatus;
        throw new ImagePreparationError(
          imagePreparationFailed,
          imageRefusalReasons.includes(cause) ? cause : 'unrecognized',
          { cause: error }
        );
      }
      throw error;
    }
    const imageDigest =
      result && typeof result === 'object' && 'digest' in result
        ? (result as { readonly digest?: unknown }).digest
        : undefined;
    const settled = await readBoundImage(binding);
    if (
      !settled?.settledAt ||
      settled.targetId !== admitted.targetId ||
      settled.lastStatus?.phase !== 'succeeded' ||
      settled.lastStatus.result.digest !== imageDigest ||
      typeof imageDigest !== 'string' ||
      !/^sha256:[0-9a-f]{64}$/.test(imageDigest) ||
      (image.kind === 'reference' &&
        image.pullPolicy === 'never' &&
        /^sha256:[0-9a-f]{64}$/.test(image.ref) &&
        imageDigest !== image.ref)
    ) {
      throw recoveryRequired('Invalid image object settlement.');
    }
    try {
      return await dependencies.runtimeEffects.inspectImage({
        requestId: binding.objectId,
        imageDigest,
        authorize,
        signal: shutdown,
      });
    } catch (error) {
      // Only the direct inspection deadline identifies an interrupted image check.
      if (
        allowAdmission &&
        error instanceof Error &&
        error.cause instanceof DOMException &&
        error.cause.name === 'TimeoutError'
      ) {
        throw new ImagePreparationError(imagePreparationInterrupted, 'inspection_timeout', {
          cause: error,
        });
      }
      throw error;
    }
  }

  function startContinuation(
    pending: PendingWorkerEnvironmentPreparation,
    waitForHost: boolean
  ): Promise<void> {
    const existing = continuations.get(pending.turnId);
    if (existing) return existing;
    const job = runContinuation(pending, waitForHost).finally(() => {
      continuations.delete(pending.turnId);
    });
    continuations.set(pending.turnId, job);
    return job;
  }

  /** Tells the operator about a preparation that does not go on. The next start of Core tries it again. */
  function notContinued(error: unknown, subject: { workspaceId: string; turnId?: string }): void {
    if (!shutdown?.aborted)
      logRedactedErrorCause('worker_environment_preparation_not_continued', error, subject);
  }

  function continueInBackground(
    pending: PendingWorkerEnvironmentPreparation,
    waitForHost: boolean
  ): void {
    const { workspaceId, turnId } = pending;
    startContinuation(pending, waitForHost).catch((error) =>
      notContinued(error, { workspaceId, turnId })
    );
  }

  async function runContinuation(
    pending: PendingWorkerEnvironmentPreparation,
    waitForHost: boolean
  ): Promise<void> {
    if (shutdown?.aborted) return;
    let binding: ImageBinding | undefined;
    try {
      if (!pending.originalAuth) {
        throw recoveryRequired('Missing exact preparation acceptance.');
      }
      const verified = await verifyPendingWorkerEnvironmentPrepareOffMain(dataRoot, {
        workspaceId: pending.workspaceId,
        userId: pending.userId,
        threadId: pending.threadId,
        turnId: pending.turnId,
        requestId: pending.requestId,
        authoredCandidate: pending.authoredCandidate,
        originalAuth: pending.originalAuth,
        signal: shutdown,
      });
      if (!verified.valid) {
        throw recoveryRequired('Missing exact preparation acceptance.');
      }
      if (pending.hasResolvedArtifact || verified.hasResolvedArtifact) {
        // Closeout-only recovery when the resolved Artifact was already stored before crash.
        await failWorkerEnvironmentPrepareOffMain(dataRoot, {
          workspaceId: pending.workspaceId,
          userId: pending.userId,
          threadId: pending.threadId,
          turnId: pending.turnId,
          authoredCandidate: pending.authoredCandidate,
          error: {
            code: 'recovery_required',
            message: 'Inspect the original Worker environment preparation.',
          },
          signal: shutdown,
        });
        return;
      }
      if (waitForHost) {
        await imageObjects.waitForReady(shutdown);
        if (shutdown?.aborted) return;
      }
      const authoredBody = parseStoredAuthoredBody(pending.authoredBodyJson);
      const runtimeImage = materializeRuntimeImage(authoredBody.declaration);
      binding = imageBinding(
        pending.workspaceId,
        pending.requestId,
        pending.authoredCandidate,
        runtimeImage
      );
      const initialAuthority = await dependencies.resumeActor(
        pending.workspaceId,
        pending.userId,
        pending.originalAuth
      );
      if (!initialAuthority) {
        // Withdrawal of original authority stops new admission and B publication without discarding an already-admitted desire.
        const admitted = await readBoundImage(binding);
        if (admitted) await imageObjects.result(admitted).catch(() => {});
        throw recoveryRequired('Preparation authority unavailable.');
      }
      await requirePendingBaseline(pending, authoredBody);
      if (shutdown?.aborted) return;

      const authorize = async (): Promise<boolean> => {
        try {
          if (shutdown?.aborted) return false;
          await requirePendingBaseline(pending, authoredBody);
          return !shutdown?.aborted;
        } catch {
          return false;
        }
      };

      const inspected = await desiredImage(binding, runtimeImage, authorize, true);
      if (shutdown?.aborted) return;
      await requirePendingBaseline(pending, authoredBody);
      if (shutdown?.aborted) return;

      const resolvedBody = WorkerEnvironmentResolvedCandidateArtifactSchema.parse({
        affectedStorage: authoredBody.affectedStorage,
        authoredCandidate: pending.authoredCandidate,
        configuration: authoredBody.configuration,
        image: imageInspection(inspected),
        kind: 'worker-environment-resolved-candidate',
        replaceNow: authoredBody.replaceNow,
        schemaVersion: 1,
        target: authoredBody.target,
      });

      await completeWorkerEnvironmentPrepareOffMain(dataRoot, {
        workspaceId: pending.workspaceId,
        userId: pending.userId,
        threadId: pending.threadId,
        turnId: pending.turnId,
        requestId: pending.requestId,
        authoredCandidate: pending.authoredCandidate,
        resolvedBody,
        signal: shutdown,
      });
    } catch (error) {
      if (shutdown?.aborted) return;
      if (error instanceof ImageAdmissionPending) return;
      const failure = preparationFailure(error);
      if (
        binding &&
        (failure === imagePreparationFailed || failure === imagePreparationInterrupted)
      ) {
        const { objectId } = binding;
        logRedactedErrorCause(
          'worker_environment_image_preparation_failed',
          error instanceof ImagePreparationError ? error.cause : error,
          {
            workspaceId: pending.workspaceId,
            turnId: pending.turnId,
            code: failure.code,
            imageObjectId: objectId,
            reason: imageFailureReason(error),
            // Inspection can fail during either the local digest lookup or the check itself.
            ...(failure === imagePreparationFailed && !(error instanceof ImagePreparationError)
              ? {
                  lookupObjectId: workerEnvironmentEffectRequestId(objectId, 'image.acquire'),
                  inspectionObjectId: workerEnvironmentEffectRequestId(objectId, 'image.inspect'),
                }
              : {}),
          }
        );
      }
      await failWorkerEnvironmentPrepareOffMain(dataRoot, {
        workspaceId: pending.workspaceId,
        userId: pending.userId,
        threadId: pending.threadId,
        turnId: pending.turnId,
        authoredCandidate: pending.authoredCandidate,
        error: failure,
        signal: shutdown,
      }).catch((failure) =>
        notContinued(failure, { workspaceId: pending.workspaceId, turnId: pending.turnId })
      );
    }
  }

  return {
    async accept(context, unsafeRequest) {
      const request = PrepareWorkerEnvironmentRequestSchema.parse(unsafeRequest);
      if (request.mode !== 'prepare') throw new IdempotencyKeyConflictError();
      await dependencies.requireCurrentAdministrator(context.actor);
      const workspaceId = await dependencies.resolvePersonalWorkspaceId(context.actor.userId);
      const existing = await checkWorkerEnvironmentPrepareOffMain(dataRoot, {
        workspaceId,
        caller: context.caller,
        threadId: request.administrationThreadId,
        requestId: request.requestId,
        semanticInput: request,
        signal: context.signal,
      });
      if (existing.status === 'replayed') {
        if (existing.pending && !continuations.has(existing.accepted.turnId)) {
          continueInBackground(existing.pending, false);
        }
        return existing.accepted;
      }
      const credentialRef = credentialRefFromActor(context.actor);
      const declaration = requireExactAuthoredImage(request.declaration);
      const affectedStorage = canonicalWorkerEnvAffectedStorage(
        await dependencies.deriveAffectedStorage({
          actor: context.actor,
          caller: context.caller,
          configuration: request.configuration,
          replaceNow: request.replaceNow,
          target: request.target,
          signal: context.signal,
        })
      );
      await dependencies.requireCurrentAdministrator(context.actor);
      await readWorkerEnvironmentTargetManifest(dependencies.readSelectedAgentConfig, {
        configuration: request.configuration,
        target: request.target,
        signal: context.signal,
      });
      const authoredBody = WorkerEnvironmentAuthoredCandidateArtifactSchema.parse({
        affectedStorage,
        configuration: request.configuration,
        declaration,
        kind: 'worker-environment-authored-candidate',
        replaceNow: request.replaceNow,
        schemaVersion: 1,
        target: request.target,
      });
      const accepted = await acceptWorkerEnvironmentPrepareOffMain(dataRoot, {
        workspaceId,
        caller: context.caller,
        threadId: request.administrationThreadId,
        requestId: request.requestId,
        authoredBody,
        credentialRef,
        semanticInput: request,
        signal: context.signal,
      });
      if (!accepted.replayed) {
        const authoredBodyJson = JSON.stringify(authoredBody);
        const pending: PendingWorkerEnvironmentPreparation = accepted.pending ?? {
          workspaceId: accepted.workspaceId,
          threadId: request.administrationThreadId,
          turnId: accepted.turnId,
          userId: context.actor.userId,
          requestId: request.requestId,
          authoredCandidate: {
            artifactId: accepted.authoredArtifactId,
            artifactVersion: 1,
            contentDigest: digest(authoredBodyJson),
          },
          authoredBodyJson,
          hasResolvedArtifact: false,
          originalAuth: credentialRef,
        };
        continueInBackground(pending, false);
      } else if (accepted.pending && !continuations.has(accepted.turnId)) {
        continueInBackground(accepted.pending, false);
      }
      return { workspaceId: accepted.workspaceId, turnId: accepted.turnId };
    },

    async observe(context, input) {
      let observed: Awaited<ReturnType<typeof readWorkerEnvironmentPreparationOffMain>>;
      try {
        observed = await readWorkerEnvironmentPreparationOffMain(dataRoot, {
          workspaceId: input.workspaceId,
          caller: context.caller,
          threadId: input.threadId,
          turnId: input.turnId,
          signal: context.signal,
        });
      } catch (error) {
        if (error instanceof OperationError && error.code === 'not_found') {
          return undefined;
        }
        throw error;
      }
      if (!observed) return undefined;
      const { turn } = observed;
      if (observed.state === 'pending') {
        if (!continuations.has(input.turnId)) {
          continueInBackground(observed.resume, true);
        }
        return { turn, preparation: { state: 'pending' } };
      }
      if (observed.state === 'resolved') {
        const retainedPair = parseRetainedWorkerEnvironmentCandidatePair(observed.pair);
        if (retainedPair.isLegacy) {
          // Historic pre-9007 candidate evidence stays readable via Turn/Artifact records without
          // minting a current activation confirmation or reporting the completed Turn as failed.
          return undefined;
        }
        const pair = parseStoredCandidatePair(observed.pair);
        return {
          turn,
          preparation: {
            state: 'resolved',
            result: buildPreparationResponse(observed.requestId, pair),
          },
        };
      }
      if (observed.state === 'failed') {
        return { turn, preparation: { state: 'failed' } };
      }
      return {
        turn,
        preparation: {
          state: 'recovery-required',
          authoredCandidate: observed.authoredCandidate,
        },
      };
    },

    async recover(context, unsafeRequest) {
      const request = PrepareWorkerEnvironmentRequestSchema.parse(unsafeRequest);
      if (request.mode !== 'recover') throw new IdempotencyKeyConflictError();
      await dependencies.requireCurrentAdministrator(context.actor);
      const workspaceId = await dependencies.resolvePersonalWorkspaceId(context.actor.userId);
      const inspected = await readWorkerEnvironmentAuthoredForRecoveryOffMain(dataRoot, {
        workspaceId,
        caller: context.caller,
        administrationThreadId: request.administrationThreadId,
        requestId: request.requestId,
        recoverFrom: request.recoverFrom,
        semanticInput: request,
        signal: context.signal,
      });
      if (inspected.status === 'replayed') {
        return buildPreparationResponse(
          request.requestId,
          parseStoredCandidatePair(inspected.pair)
        );
      }
      if (inspected.status === 'existing-resolved') {
        const parsedPair = parseStoredCandidatePair(inspected.pair);
        const recovered = await recoverWorkerEnvironmentPrepareOffMain(dataRoot, {
          workspaceId,
          caller: context.caller,
          authentication: auditAuthenticationFromActor(context.actor),
          administrationThreadId: request.administrationThreadId,
          requestId: request.requestId,
          authoredCandidate: inspected.authoredCandidate,
          authoredRequestId: inspected.authoredRequestId,
          resolvedBody: parsedPair.resolved,
          semanticInput: request,
          signal: context.signal,
        });
        return buildPreparationResponse(request.requestId, parseStoredCandidatePair(recovered));
      }
      const authored = parseStoredAuthoredBody(inspected.authoredBodyJson);
      await requireLiveBaseline(context, authored);
      const runtimeImage = materializeRuntimeImage(authored.declaration);
      let image: PreparedWorkerEnvironmentImage;
      const authorize = async (): Promise<boolean> => {
        try {
          if (shutdown?.aborted) return false;
          await requireLiveBaseline(context, authored);
          return !shutdown?.aborted;
        } catch {
          return false;
        }
      };
      if (inspected.sourceWasDirect) {
        const binding = imageBinding(
          workspaceId,
          inspected.authoredRequestId,
          inspected.authoredCandidate,
          runtimeImage
        );
        image = await desiredImage(binding, runtimeImage, authorize, false);
      } else {
        const result = await dependencies.runtimeEffects.recoverImageEffect({
          candidate: inspected.authoredCandidate,
          image: runtimeImage,
          operation: runtimeImage.kind === 'build' ? 'image.build' : 'image.acquire',
        });
        const imageDigest =
          result && typeof result === 'object' && 'digest' in result
            ? (result as { readonly digest?: unknown }).digest
            : undefined;
        if (typeof imageDigest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(imageDigest)) {
          throw recoveryRequired('Prepared image settlement is unavailable.');
        }
        image = await dependencies.runtimeEffects.inspectImage({
          requestId: request.requestId,
          imageDigest,
          authorize,
          signal: shutdown,
        });
      }
      await requireLiveBaseline(context, authored);
      const resolvedBody = WorkerEnvironmentResolvedCandidateArtifactSchema.parse({
        affectedStorage: authored.affectedStorage,
        authoredCandidate: inspected.authoredCandidate,
        configuration: authored.configuration,
        image: imageInspection(image),
        kind: 'worker-environment-resolved-candidate',
        replaceNow: authored.replaceNow,
        schemaVersion: 1,
        target: authored.target,
      });
      const recovered = await recoverWorkerEnvironmentPrepareOffMain(dataRoot, {
        workspaceId,
        caller: context.caller,
        authentication: auditAuthenticationFromActor(context.actor),
        administrationThreadId: request.administrationThreadId,
        requestId: request.requestId,
        authoredCandidate: inspected.authoredCandidate,
        authoredRequestId: inspected.authoredRequestId,
        resolvedBody,
        semanticInput: request,
        signal: context.signal,
      });
      return buildPreparationResponse(request.requestId, parseStoredCandidatePair(recovered));
    },

    async readResolved(context, resolvedCandidate) {
      await dependencies.requireCurrentAdministrator(context.actor);
      const workspaceId = await dependencies.resolvePersonalWorkspaceId(context.actor.userId);
      const stored = await readWorkerEnvironmentCandidatePairOffMain(dataRoot, {
        workspaceId,
        caller: context.caller,
        resolvedCandidate,
        signal: context.signal,
      });
      const { resolvedCreatedAt: _createdAt, ...pair } = parseStoredCandidatePair(stored);
      return pair;
    },

    async resumePendingInWorkspaces(workspaceIds) {
      for (const workspaceId of workspaceIds) {
        if (shutdown?.aborted) return;
        let pendingList: PendingWorkerEnvironmentPreparation[];
        try {
          pendingList = await listPendingWorkerEnvironmentPreparationsOffMain(
            dataRoot,
            workspaceId,
            shutdown
          );
        } catch (error) {
          notContinued(error, { workspaceId });
          continue;
        }
        for (const pending of pendingList) continueInBackground(pending, true);
      }
    },
  };
}

function credentialRefFromActor(actor: Actor): PreparationCredentialRef {
  if (actor.kind === 'local') return { kind: 'local' };
  if (actor.kind === 'session') {
    if (!actor.sessionId) {
      throw recoveryRequired('A durable initiating credential is required.');
    }
    return { kind: 'session', id: actor.sessionId };
  }
  if (!actor.tokenId || actor.tokenScope !== 'server-admin') {
    throw recoveryRequired('A durable initiating credential is required.');
  }
  return { kind: 'token', id: actor.tokenId };
}

function imageInspection(image: PreparedWorkerEnvironmentImage) {
  const { platform, ...storageLayout } = image.layout;
  return {
    digest: image.imageDigest,
    platform,
    storageLayout,
    ...(image.environmentDefaults
      ? {
          environmentDefaults: {
            defaultsDigest: image.environmentDefaults.defaultsDigest,
            names: Object.keys(image.environmentDefaults.values).sort(),
            classification: 'unadmitted' as const,
          },
        }
      : {}),
  };
}

function requireExactAuthoredImage(
  declaration: WorkerEnvironmentAuthoredCandidateArtifact['declaration']
): WorkerEnvironmentAuthoredCandidateArtifact['declaration'] {
  const parsed = AuthoredAgentRuntimeSchema.shape.image.safeParse(declaration);
  if (!parsed.success) {
    throw new WorkerEnvironmentOperationError(
      'invalid_request',
      'Worker image declaration does not satisfy the Server Agent configuration contract.'
    );
  }
  return parsed.data;
}

function digest(value: string): string {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

function recoveryRequired(
  message: string,
  options?: ErrorOptions
): WorkerEnvironmentOperationError {
  return new WorkerEnvironmentOperationError('recovery_required', message, options);
}

const LASTING_ADMISSION_REFUSAL_CODES = new Set([
  'invalid_request',
  'nanohost_build_input_invalid',
  'nanohost_object_payload_too_large',
  'nanohost_object_spec_conflict',
]);

/** True only when admission failed for a named permanent input or contract refusal that retrying cannot cure. */
function isLastingAdmissionRefusal(error: unknown): boolean {
  if (error instanceof NanoHostEffectNotEnqueuedError) return false;
  if (error instanceof WorkerReleaseIncompatibleError) return true;
  if (error instanceof ZodError) return true;
  if (
    error instanceof WorkerEnvironmentOperationError ||
    error instanceof NanoHostObjectExchangeError ||
    error instanceof OperationError ||
    error instanceof StorageOperationRefusalError
  ) {
    return LASTING_ADMISSION_REFUSAL_CODES.has(error.code);
  }
  return false;
}

function lastingFailureMessage(error: unknown): string {
  if (error instanceof ZodError) return boundErrorText(formatToolInputError(error));
  if (error instanceof Error && error.message.trim().length > 0) {
    return boundErrorText(error.message.trim());
  }
  return 'Worker environment preparation failed.';
}

function imageFailureReason(error: unknown): string {
  if (error instanceof ImagePreparationError) return error.reason;
  // Lookup and inspection return an exchange error instead of the stored Host status.
  if (error instanceof NanoHostObjectExchangeError && error.code === 'effect_failed') {
    for (const reason of imageRefusalReasons) {
      if (error.message === `NanoHost effect failed: ${reason}.`) return reason;
    }
  }
  return 'unrecognized';
}

function preparationFailure(error: unknown) {
  if (error instanceof WorkerReleaseIncompatibleError) {
    return { code: 'worker_release_incompatible', message: error.message } as const;
  }
  if (error instanceof ImagePreparationError) return error.failure;
  if (
    (error instanceof NanoHostObjectExchangeError && error.code === 'effect_failed') ||
    (error instanceof Error &&
      error.message === 'NanoHost image inspection returned a different digest.')
  ) {
    return imagePreparationFailed;
  }
  if (error instanceof NanoHostObjectExchangeError && error.code === 'recovery_required') {
    return imagePreparationInterrupted;
  }
  if (
    error instanceof WorkerEnvironmentOperationError &&
    !['recovery_required', 'effect_failed'].includes(error.code)
  ) {
    return {
      code: 'effect_failed',
      message: boundErrorText(error.message.trim()) || 'Worker environment preparation failed.',
    } as const;
  }
  return {
    code: 'recovery_required',
    message: 'Inspect the original Worker environment preparation.',
  } as const;
}
