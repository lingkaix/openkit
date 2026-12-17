import { createHash } from 'node:crypto';
import {
  type PrepareWorkerEnvironmentRequest,
  PrepareWorkerEnvironmentRequestSchema,
  type PrepareWorkerEnvironmentResponse,
  PrepareWorkerEnvironmentResponseSchema,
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
  type AgentEnvironmentPackage,
  type AuthoredAgentConfig,
  AuthoredAgentConfigSchema,
  AuthoredAgentRuntimeSchema,
} from '@openkit/config-schema';
import {
  allocateEntityId,
  canonicalIdentifierName,
  compareCodeUnits,
  deriveEntityId,
  isSealedTurnTerminal,
  responsibleUserIdForActor,
  workspaceIdForOwner,
} from '@openkit/protocol';
import type { HostImageObjectSpec, HostObjectStatus } from '@openkit/worker-protocol';
import { type ParseError, parse } from 'jsonc-parser';
import type { z } from 'zod';
import {
  readAdministrationPolicyContext,
  recordAdministrationAuthorityDecision,
  SECURITY_INVESTIGATION_AGENT_ID,
} from '../administration/authority-decision.js';
import type { Actor } from '../auth/identity.js';
import type { RuntimeConfigFileService } from '../config/runtime-config-files.js';
import type { FsStore } from '../lib/store.js';
import { OperationError } from '../operation-error.js';
import {
  IdempotencyKeyConflictError,
  type InflightIdempotentCommand,
  runIdempotentCommand,
} from '../runtime/idempotent-command.js';
import type {
  PreparedWorkerEnvironmentImage,
  WorkerEnvironmentRuntimeEffects,
} from '../runtime/worker-environment-runtime-effects.js';
import { WorkerReleaseIncompatibleError } from '../runtime/worker-release-identity.js';
import { commandInputHash } from '../storage/control-store-input.js';
import type { CoreDb } from '../storage/db.js';
import { WorkerEnvironmentOperationError } from './worker-environment-operations.js';

type ConfigFiles = Pick<RuntimeConfigFileService, 'readFile'>;
type CandidateArtifact = ReturnType<FsStore['getArtifact']>;
type TurnOutputCandidateArtifact = CandidateArtifact & {
  readonly origin: Extract<CandidateArtifact['origin'], { readonly kind: 'turn-output' }>;
};
type RuntimeImage = AgentEnvironmentPackage['runtime']['image'];

/** Current caller context for one private environment preparation operation. */
export interface WorkerEnvironmentPreparationContext {
  /** Authenticated user whose current administrator authority is rechecked. */
  readonly actor: Actor;
  /** Actual running administration Turn when invoked by the private Assistant. */
  readonly administrationTurnId?: string | undefined;
}

/** Current affected association derivation owned by replacement admission. */
export interface DeriveWorkerEnvironmentAffectedStorageInput {
  readonly actor: Actor;
  readonly configuration: WorkerEnvironmentConfiguration;
  readonly replaceNow: WorkerEnvironmentReplaceNow | null;
  readonly target: WorkerEnvironmentTarget;
}

type ImageBinding = {
  objectId: string;
  operation: 'image.acquire' | 'image.build';
  spec: HostImageObjectSpec;
  dockerfileBody?: Buffer;
  settlementMeta: {
    operation: 'image.acquire' | 'image.build';
    authoredArtifactId: string;
    authoredArtifactVersion: 1;
    authoredContentDigest: string;
    inputDigest: string;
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

class ImageAdmissionPending extends Error {}
class ImageFailed extends Error {}

/** Dependencies for immutable Worker environment preparation. */
export interface CreateWorkerEnvironmentPreparationInput {
  /** Only the public operation owns a desired image; tools stay on their caller's Turn. */
  readonly imageObjects?: {
    waitForReady(signal?: AbortSignal): Promise<void>;
    describe(
      operation: ImageBinding['operation'],
      image: RuntimeImage
    ): Pick<ImageBinding, 'spec' | 'dockerfileBody'>;
    read(objectId: string): Promise<DesiredImage | null> | DesiredImage | null;
    admit(
      input: ImageBinding & {
        actor: { kind: 'user'; id: string };
        workId: string;
        authorize: () => boolean | Promise<boolean>;
      }
    ): Promise<void>;
    result(input: DesiredImage): Promise<unknown>;
  };

  /** Rehydrate through the original scheduler credential owner, never from userId alone. */
  readonly resumeActor?: (
    workspaceId: string,
    userId: string,
    credentialRef: Exclude<
      NonNullable<ReturnType<FsStore['getCommandRequest']>>['response']['credentialRef'],
      undefined
    >
  ) => Actor | null;
  /** The process owns background work until shutdown, independently of the HTTP request. */
  readonly shutdown?: AbortSignal;
  /** Existing Core owner used by the canonical linked permission/Audit recorder. */
  readonly coreDb: CoreDb;
  /** Rechecks the current usable deployment-administrator authority or throws. */
  readonly requireCurrentAdministrator: (actor: Actor) => void;
  /** Rechecks that one exact Thread/Turn remains in the current user's private home. */
  readonly authorizePrivateHome: (input: {
    readonly actor: Actor;
    readonly threadId: string;
    readonly turnId: string;
    readonly workspaceId: string;
  }) => boolean;
  /** Derives the exact current resident association group selected by replaceNow. */
  readonly deriveAffectedStorage: (
    input: DeriveWorkerEnvironmentAffectedStorageInput
  ) => Promise<readonly { readonly expectedRevision: number; readonly storageRef: string }[]>;
  /** Supplies the existing current-user configuration service. */
  readonly configFilesForActor: (actor: Actor) => ConfigFiles;
  /** Actual loaded Policy collection; saved candidate bytes alone supply no agent authority. */
  readonly readPolicy: () => unknown;
  /** Derives the built-in private personal Workspace from the authenticated user. */
  readonly privateWorkspaceIdForUser: (userId: string) => string;
  /** Existing image preparation and result-only recovery effects. */
  readonly runtimeEffects: WorkerEnvironmentRuntimeEffects;
  /** Durable app-local Artifact, Turn, Item, and command-receipt owner. */
  readonly store: FsStore;
  /** Optional shared process-local duplicate collapse map. */
  readonly inflightCommands?: WeakMap<FsStore, Map<string, InflightIdempotentCommand>>;
  /** Optional deterministic clock for focused tests. */
  readonly now?: () => string;
}

/** Parsed immutable candidate pair and its authorized private home. */
export interface ReadWorkerEnvironmentResolvedCandidate {
  readonly authored: WorkerEnvironmentAuthoredCandidateArtifact;
  readonly authoredCandidate: WorkerEnvironmentCandidateRef;
  readonly resolved: WorkerEnvironmentResolvedCandidateArtifact;
  readonly resolvedCandidate: WorkerEnvironmentCandidateRef;
  readonly threadId: string;
  readonly workspaceId: string;
}

/** Immutable preparation service shared by public and private administration entry points. */
export interface WorkerEnvironmentPreparation {
  /** Accept one direct operation; the publication Turn owns its continuation. */
  accept(
    context: { actor: Actor },
    request: Extract<PrepareWorkerEnvironmentRequest, { mode: 'prepare' }>
  ): Promise<WorkerEnvironmentAccepted>;
  /** Read the exact result in an authorized administration Turn. */
  observe(
    actor: Actor,
    input: { workspaceId: string; threadId: string; turnId: string },
    turn?: ReturnType<FsStore['getTurn']>
  ): WorkerEnvironmentPreparationView | undefined;
  /** Join accepted work at boot or on an authorized observation. */
  resume(input: { workspaceId: string; threadId: string; turnId: string }): Promise<void>;
  /** Creates or recovers one exact authored/resolved candidate pair. */
  prepare(
    context: WorkerEnvironmentPreparationContext,
    request: PrepareWorkerEnvironmentRequest
  ): Promise<PrepareWorkerEnvironmentResponse>;
  /** Reads one exact resolved candidate after current private-home authorization. */
  readResolved(
    context: { readonly actor: Actor },
    resolvedCandidate: WorkerEnvironmentCandidateRef
  ): ReadWorkerEnvironmentResolvedCandidate;
}

/** Reads and validates one exact current Server Agent manifest revision. */
export function readWorkerEnvironmentTargetManifest(
  configFiles: ConfigFiles,
  input: {
    readonly configuration: WorkerEnvironmentConfiguration;
    readonly target: WorkerEnvironmentTarget;
  }
): AuthoredAgentConfig {
  let read: ReturnType<ConfigFiles['readFile']>;
  try {
    read = configFiles.readFile(input.configuration.fileId);
  } catch (error) {
    throw new WorkerEnvironmentOperationError(
      'revision_conflict',
      error instanceof Error ? error.message : 'Agent configuration is unavailable.',
      { cause: error }
    );
  }
  if (
    read.file.id !== input.configuration.fileId ||
    read.file.kind !== 'agent' ||
    read.file.revision !== input.configuration.expectedRevision
  ) {
    throw new WorkerEnvironmentOperationError(
      'revision_conflict',
      'Agent configuration revision changed before preparation.'
    );
  }
  const errors: ParseError[] = [];
  const value = parse(read.content, errors, { allowTrailingComma: true });
  const parsed = errors.length === 0 ? AuthoredAgentConfigSchema.safeParse(value) : null;
  if (!parsed?.success || parsed.data.id !== input.target.agentId) {
    throw new WorkerEnvironmentOperationError(
      'invalid_request',
      'Agent configuration does not match the requested target.'
    );
  }
  return parsed.data;
}

/** Creates the immutable Worker environment preparation owner. */
export function createWorkerEnvironmentPreparation(
  dependencies: CreateWorkerEnvironmentPreparationInput
): WorkerEnvironmentPreparation {
  const inflightCommands =
    dependencies.inflightCommands ?? new WeakMap<FsStore, Map<string, InflightIdempotentCommand>>();
  const now = dependencies.now ?? (() => new Date().toISOString());

  const requirePrivateHome = (
    actor: Actor,
    workspaceId: string,
    artifact: TurnOutputCandidateArtifact
  ): void => {
    requirePrivateTurn(actor, workspaceId, artifact.origin.threadId, artifact.origin.turnId, true);
  };

  const requirePrivateTurn = (
    actor: Actor,
    workspaceId: string,
    threadId: string,
    turnId: string,
    requireExistingTurn: boolean
  ): void => {
    try {
      const workspace = dependencies.store.getWorkspace(workspaceId);
      const thread = dependencies.store.getThread(workspaceId, threadId);
      if (requireExistingTurn) dependencies.store.getTurn(workspaceId, threadId, turnId);
      if (
        workspace.kind !== 'personal' ||
        thread.entryPath !== 'administration' ||
        !dependencies.authorizePrivateHome({
          actor,
          threadId,
          turnId,
          workspaceId,
        })
      ) {
        throw new Error();
      }
    } catch (cause) {
      throw new WorkerEnvironmentOperationError(
        'not_found',
        'Preparation candidate was not found.',
        { cause }
      );
    }
  };

  const readCandidatePair = (
    actor: Actor,
    resolvedRef: WorkerEnvironmentCandidateRef
  ): ReadWorkerEnvironmentResolvedCandidate => {
    dependencies.requireCurrentAdministrator(actor);
    const workspaceId = dependencies.privateWorkspaceIdForUser(actor.userId);
    const resolvedArtifact = requireCandidateArtifact(
      dependencies.store,
      workspaceId,
      resolvedRef,
      'resolved'
    );
    requirePrivateHome(actor, workspaceId, resolvedArtifact);
    const resolved = parseCandidateBody(
      resolvedArtifact,
      WorkerEnvironmentResolvedCandidateArtifactSchema,
      'resolved'
    );
    if (resolvedArtifact.id !== resolvedArtifactId(resolved.authoredCandidate)) {
      throw candidateConflict('Resolved candidate identity is inconsistent.');
    }
    const authoredArtifact = requireCandidateArtifact(
      dependencies.store,
      workspaceId,
      resolved.authoredCandidate,
      'authored'
    );
    requirePrivateHome(actor, workspaceId, authoredArtifact);
    const authored = parseCandidateBody(
      authoredArtifact,
      WorkerEnvironmentAuthoredCandidateArtifactSchema,
      'authored'
    );
    if (!sameCandidateBaseline(authored, resolved)) {
      throw candidateConflict('Resolved candidate does not match its authored candidate.');
    }
    return {
      authored,
      authoredCandidate: candidateRef(authoredArtifact),
      resolved,
      resolvedCandidate: candidateRef(resolvedArtifact),
      threadId: resolvedArtifact.origin.threadId,
      workspaceId,
    };
  };

  /** Reads only the actual invocation and loaded declaration, including at physical dispatch. */
  function readInvestigationPolicy(
    context: WorkerEnvironmentPreparationContext,
    threadId: string,
    workspaceId: string,
    mode: 'prepare' | 'recover'
  ) {
    if (!context.administrationTurnId) return;
    const execution = dependencies.store.getTurn(
      workspaceId,
      threadId,
      context.administrationTurnId
    );
    if (execution.agentId !== SECURITY_INVESTIGATION_AGENT_ID) return;
    return readAdministrationPolicyContext(
      dependencies.coreDb,
      {
        principal: { kind: 'agent', id: SECURITY_INVESTIGATION_AGENT_ID },
        onBehalfOf: context.actor.userId,
        responsibleHumanId: context.actor.userId,
        credentialKind: context.actor.kind,
        actor: {
          kind: 'agent',
          id: SECURITY_INVESTIGATION_AGENT_ID,
          responsibleUserId: responsibleUserIdForActor(execution.triggerActor),
        },
        process: { workspaceId, threadId: execution.threadId, turnId: execution.id },
      },
      `worker-environment.${mode}`,
      dependencies.readPolicy(),
      Date.parse(now())
    );
  }

  /** Applies E7 at the effect owner using the actual private invocation, never report text. */
  function requireInvestigationGrant(
    context: WorkerEnvironmentPreparationContext,
    request: PrepareWorkerEnvironmentRequest,
    workspaceId: string
  ): Promise<never> | undefined {
    const policyContext = readInvestigationPolicy(
      context,
      request.administrationThreadId,
      workspaceId,
      request.mode
    );
    if (!policyContext) return;
    const decision = policyContext.decision;
    if (decision.effect === 'allow') return;
    const process = policyContext.subject.process!;
    const action = policyContext.operation;
    return recordAdministrationAuthorityDecision(
      {
        coreDb: dependencies.coreDb,
        decisionId: allocateEntityId('pd'),
        ownerScope: 'server',
        policyEngineVersion: 'nanocore-policy:v1',
        policySnapshotId: `sha256:${createHash('sha256').update(canonicalIdentifierName(policyContext.policy.document)).digest('hex')}`,
        subjectSummary: policyContext.subject,
        action,
        resourceSummary: { workspaceId, administrationThreadId: process.threadId },
        contextSummary: {
          threadId: process.threadId,
          turnId: process.turnId,
          requestId: request.requestId,
          entry: 'administration',
          effectScope: 'private',
        },
        enforcementPoint: action,
        auditActor: policyContext.subject.actor,
        now: new Date(now()),
      },
      decision,
      true
    ).then(() => {
      throw new OperationError(
        'not_granted',
        'The investigation grant does not permit environment preparation or recovery.',
        403
      );
    });
  }

  const { store } = dependencies;
  type Publication = ReturnType<FsStore['getTurn']>;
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
      ...dependencies.imageObjects!.describe(operation, image),
      settlementMeta: {
        operation,
        authoredArtifactId: candidate.artifactId,
        authoredArtifactVersion: 1,
        authoredContentDigest: candidate.contentDigest,
        inputDigest: commandInputHash(image),
      },
    };
  }

  async function readBoundImage(binding: ImageBinding) {
    const row = await dependencies.imageObjects!.read(binding.objectId);

    if (
      row &&
      (row.objectId !== binding.objectId ||
        row.kind !== 'image' ||
        commandInputHash(row.spec) !== commandInputHash(binding.spec) ||
        // Acquire also carries the object owner's originalExecutionRef.
        Object.entries(binding.settlementMeta).some(
          ([key, value]) => row.settlementMeta?.[key] !== value
        ))
    ) {
      throw recoveryRequired('Desired image does not match the accepted candidate.');
    }
    return row;
  }

  type Admission = { workspaceId: string; threadId: string; turnId: string };
  type Authored = {
    artifact: TurnOutputCandidateArtifact;
    body: WorkerEnvironmentAuthoredCandidateArtifact;
  };
  type Direct = Authored & { turn: Publication };
  const continuations = new Map<string, Promise<PrepareWorkerEnvironmentResponse>>();
  const activeResumes = new Map<string, Promise<void>>();
  type Outcome =
    | {
        id: string;
        accepted: WorkerEnvironmentAccepted;
        completion?: Promise<PrepareWorkerEnvironmentResponse>;
      }
    | { id: string; result: PrepareWorkerEnvironmentResponse };

  function scopeOf(actorId: string, workspaceId: string, threadId: string) {
    return { actorId, workspaceId, threadId };
  }

  function readAuthored(workspaceId: string, artifactId: string): Authored {
    const value = requireArtifactById(store, workspaceId, artifactId);
    const artifact = requireCandidateArtifact(store, workspaceId, candidateRef(value), 'authored');
    const body = parseCandidateBody(
      artifact,
      WorkerEnvironmentAuthoredCandidateArtifactSchema,
      'authored'
    );
    return { artifact, body };
  }

  /** Identify only a direct preparation. Neither Item display text nor a user-provided id proves ownership. */
  function directSource(workspaceId: string, turn: Publication): Direct | undefined {
    if (turn.triggerActor.kind !== 'user' || turn.agentId) return;
    const threadId = turn.threadId;
    const userId = turn.triggerActor.id;
    for (const item of turn.items) {
      if (item.type !== 'artifact-reference' || item.artifactVersion !== 1) continue;
      const requestId = item.lastMutationRequestId;
      if (
        turn.id !== preparationTurnId(userId, threadId, requestId) ||
        item.artifactId !== authoredArtifactId(workspaceId, threadId, requestId)
      )
        continue;
      const value = readAuthored(workspaceId, item.artifactId);
      const { origin } = value.artifact;
      if (
        origin.requestId !== requestId ||
        origin.turnId !== turn.id ||
        origin.threadId !== threadId
      )
        throw candidateConflict('Preparation lineage changed.');
      return { ...value, turn };
    }
  }

  /** B belongs to this observation only when the original request published it. */
  function readResult(actor: Actor, source: Direct) {
    const { artifact, turn } = source;
    const workspaceId = artifact.workspaceId;
    const id = resolvedArtifactId(candidateRef(artifact));
    if (
      !turn.items.some(
        (item) =>
          item.type === 'artifact-reference' && item.artifactId === id && item.artifactVersion === 1
      )
    )
      return;
    const resolved = requireTurnOutputArtifact(
      requireArtifactById(store, workspaceId, id),
      'resolved'
    );
    if (
      resolved.origin.requestId !== artifact.origin.requestId ||
      resolved.origin.turnId !== turn.id ||
      resolved.origin.threadId !== turn.threadId
    )
      throw candidateConflict('Preparation result origin changed.');
    const pair = readCandidatePair(actor, candidateRef(resolved));
    return responseFromCandidate(
      artifact.origin.requestId,
      pair.authoredCandidate,
      pair.resolvedCandidate,
      resolved.createdAt,
      pair.resolved
    );
  }

  function observe(
    actor: Actor,
    input: Admission,
    detail?: Publication
  ): WorkerEnvironmentPreparationView | undefined {
    const { workspaceId, threadId, turnId } = input;
    const turn = detail ?? store.getTurn(workspaceId, threadId, turnId);
    const source = directSource(workspaceId, turn);
    if (!source) return;
    try {
      dependencies.requireCurrentAdministrator(actor);
    } catch (cause) {
      throw new OperationError(
        'deployment_admin_required',
        'Current deployment administrator authority is required.',
        403,
        { cause }
      );
    }
    requirePrivateHome(actor, workspaceId, source.artifact);
    if (!isSealedTurnTerminal(turn.status)) {
      if (!continuations.has(turnId) && dependencies.imageObjects) {
        void resume(input).catch(() => {});
      }
      return { state: 'pending' };
    }
    if (turn.status === 'completed') {
      const result = readResult(actor, source);
      if (result) return { state: 'resolved', result };
    }
    if (turn.status === 'failed' && turn.error?.code !== 'recovery_required')
      return { state: 'failed' };
    return { state: 'recovery-required', authoredCandidate: candidateRef(source.artifact) };
  }

  function replayAcceptance(
    actor: Actor,
    workspaceId: string,
    threadId: string,
    requestId: string,
    id: string
  ) {
    const turnId = preparationTurnId(actor.userId, threadId, requestId);
    requirePrivateTurn(actor, workspaceId, threadId, turnId, true);
    const turn = store.getTurn(workspaceId, threadId, turnId);

    const source = directSource(workspaceId, turn);
    if (!source || source.artifact.id !== id || source.artifact.origin.requestId !== requestId)
      throw recoveryRequired('Preparation acceptance is inconsistent.');
    return { id, accepted: { workspaceId, turnId } };
  }

  async function run(
    context: WorkerEnvironmentPreparationContext,
    unsafeRequest: PrepareWorkerEnvironmentRequest,
    mode: 'accept' | 'prepare'
  ): Promise<Outcome> {
    const request = PrepareWorkerEnvironmentRequestSchema.parse(unsafeRequest);
    dependencies.requireCurrentAdministrator(context.actor);
    const workspaceId = dependencies.privateWorkspaceIdForUser(context.actor.userId);
    const threadId = request.administrationThreadId;
    requireAdministrationThread(store, workspaceId, threadId);
    const denial = requireInvestigationGrant(context, request, workspaceId);
    if (denial) await denial;
    const scope = scopeOf(context.actor.userId, workspaceId, threadId);
    const direct = request.mode === 'prepare' && !context.administrationTurnId;
    const outcome = await runIdempotentCommand<Outcome>({
      command: 'worker_environment.prepare',
      requestId: request.requestId,
      scope,
      store,
      inflightCommands,
      input: request,
      responseKind: 'artifact',
      responseId: (outcome) => outcome.id,
      replay: (record) => {
        if (record.response.kind !== 'artifact')
          throw recoveryRequired('Preparation receipt does not identify a candidate.');
        const { id } = record.response;
        if (direct) {
          if (record.response.credentialRef === undefined) throw new IdempotencyKeyConflictError();
          return replayAcceptance(context.actor, workspaceId, threadId, request.requestId, id);
        }
        if (record.response.credentialRef !== undefined) throw new IdempotencyKeyConflictError();
        const resolved = requireArtifactById(store, workspaceId, id);
        const pair = readCandidatePair(context.actor, candidateRef(resolved));
        return {
          id,
          result: responseFromCandidate(
            request.requestId,
            pair.authoredCandidate,
            pair.resolvedCandidate,
            resolved.createdAt,
            pair.resolved
          ),
        };
      },
      execute: async ({ responseKind, ...original }) => {
        const { actor } = context;
        dependencies.requireCurrentAdministrator(actor);
        const refusal = requireInvestigationGrant(context, request, workspaceId);
        if (refusal) await refusal;
        const receipt = { ...original, command: 'worker_environment.prepare' as const, scope };
        let result: PrepareWorkerEnvironmentResponse;
        if (request.mode === 'recover')
          result = await executeRecovery(context, request, workspaceId);
        else {
          // Replaying a receipt needs no Host. Only a new public acceptance
          // requires the durable object owner rather than the synchronous tool.
          if (mode === 'accept' && !dependencies.imageObjects)
            throw recoveryRequired('Image object owner unavailable.');
          const source = await publishAuthored(context, request, workspaceId);
          if (direct) {
            const { turn, artifact } = source;
            const id = artifact.id;
            const credentialRef =
              actor.kind === 'local'
                ? null
                : {
                    kind: actor.kind,
                    id: actor.kind === 'session' ? actor.sessionId : actor.tokenId,
                  };
            if (credentialRef && !credentialRef.id)
              throw recoveryRequired('A durable initiating credential is required.');
            let publicationError: unknown;
            try {
              dependencies.requireCurrentAdministrator(actor);
              requirePrivateHome(actor, workspaceId, artifact);
              requireRunningAdministrationTurn(store, workspaceId, threadId, turn.id);
              await store.publishCommandReceipt({
                ...receipt,
                response: {
                  kind: 'artifact',
                  id,
                  credentialRef: credentialRef
                    ? { kind: credentialRef.kind, id: credentialRef.id! }
                    : null,
                },
              });
            } catch (error) {
              publicationError = error;
            }
            // Verify the original durable binding even when the receipt write returned success.
            // An unknown commit cannot authorize dispatch or be treated as a rollback.
            const prior = store.getCommandRequest(receipt.command, request.requestId, scope);
            if (
              !prior ||
              prior.inputHash !== receipt.inputHash ||
              prior.response.id !== id ||
              prior.response.kind !== 'artifact' ||
              prior.response.credentialRef === undefined ||
              prior.response.credentialRef?.kind !== credentialRef?.kind ||
              prior.response.credentialRef?.id !== credentialRef?.id
            ) {
              if (
                !(
                  publicationError instanceof Error &&
                  'commit' in publicationError &&
                  publicationError.commit === 'unknown'
                )
              )
                await failDirect(turn, true);
              throw publicationError ?? recoveryRequired('Missing durable preparation acceptance.');
            }
            const accepted = replayAcceptance(actor, workspaceId, threadId, request.requestId, id);
            // A verified receipt survives writer loss, but the lost ACK is not
            // a live writer fence. Boot or observation will join the native owner.
            if (publicationError) return accepted;
            const completion = continueDirect(actor, source);
            void completion.catch(() => {}); // The publication Turn owns the outcome, not the HTTP caller.
            return { ...accepted, completion };
          }
          result = await prepareAndPublish(
            context,
            request.requestId,
            workspaceId,
            source.artifact,
            source.body,
            source.turn
          );
        }
        const id = result.resolvedCandidate.artifactId;
        if (store.getDataRoot() !== null)
          await store.publishCommandReceipt({ ...receipt, response: { kind: 'artifact', id } });
        return { id, result };
      },
    });
    dependencies.requireCurrentAdministrator(context.actor);
    if ('accepted' in outcome)
      requirePrivateTurn(context.actor, workspaceId, threadId, outcome.accepted.turnId, true);
    else readCandidatePair(context.actor, outcome.result.resolvedCandidate);
    return outcome;
  }

  return {
    async accept(context, request) {
      const outcome = await run(context, request, 'accept');
      if (!('accepted' in outcome)) throw new IdempotencyKeyConflictError();
      return outcome.accepted;
    },
    async prepare(context, request) {
      const outcome = await run(context, request, 'prepare');
      if ('result' in outcome) return outcome.result;
      if (outcome.completion) return outcome.completion;
      const view = observe(context.actor, {
        ...outcome.accepted,
        threadId: request.administrationThreadId,
      });
      if (view?.state === 'resolved') return view.result;
      throw recoveryRequired('Preparation has not resolved.');
    },
    observe,
    resume,
    readResolved(context, resolvedCandidate) {
      return readCandidatePair(context.actor, resolvedCandidate);
    },
  };

  /** Close only an owned direct Turn. An uncertain delivery is not a failed Host result. */
  async function failDirect(turn: Publication, unknown: boolean, cause?: unknown) {
    if (dependencies.shutdown?.aborted) return;
    const current = store.getTurn(workspaceIdForOwner(turn.owner), turn.threadId, turn.id);
    if (current.status !== 'running') return;
    await store.updateTurn(turn.id, {
      status: 'failed',
      completedAt: now(),
      error: unknown
        ? {
            code: 'recovery_required',
            message: 'Inspect the original Worker environment preparation.',
          }
        : cause instanceof WorkerReleaseIncompatibleError
          ? { code: cause.code, message: cause.message }
          : { code: 'effect_failed', message: 'Worker environment preparation failed.' },
    });
  }

  function continueDirect(actor: Actor, source: Direct) {
    const id = source.turn.id;
    const active = continuations.get(id);
    if (active) return active;
    const completion = finishDirect(actor, source).finally(() => continuations.delete(id));
    continuations.set(id, completion);
    return completion;
  }

  async function finishDirect(actor: Actor, source: Direct) {
    const { turn, artifact, body } = source;
    const workspaceId = artifact.workspaceId;
    try {
      dependencies.shutdown?.throwIfAborted();
      dependencies.requireCurrentAdministrator(actor);
      await requireCurrentBaseline(actor, body);
      dependencies.shutdown?.throwIfAborted();
      requirePrivateHome(actor, workspaceId, artifact);
      requireRunningAdministrationTurn(store, workspaceId, turn.threadId, turn.id);

      return await prepareAndPublish(
        { actor },
        artifact.origin.requestId,
        workspaceId,
        artifact,
        body,
        turn,
        dependencies.imageObjects ? 'admit' : undefined
      );
    } catch (error) {
      dependencies.shutdown?.throwIfAborted();
      if (error instanceof ImageAdmissionPending) throw error;
      const current = store.getTurn(workspaceId, turn.threadId, turn.id);
      // A lost B acknowledgement may leave only closeout. Do not republish the Artifact.
      if (
        current.items.some(
          (item) =>
            item.type === 'artifact-reference' &&
            item.artifactId === resolvedArtifactId(candidateRef(artifact))
        )
      ) {
        const result = readResult(actor, { ...source, turn: current });
        if (result) {
          if (current.status === 'running')
            await store.updateTurn(turn.id, {
              status: 'completed',
              completedAt: result.preparedAt,
            });
          return result;
        }
      }
      await failDirect(
        turn,
        !(
          error instanceof WorkerReleaseIncompatibleError ||
          error instanceof ImageFailed ||
          (error instanceof WorkerEnvironmentOperationError &&
            !['recovery_required', 'effect_failed'].includes(error.code))
        ),
        error
      );
      throw error;
    }
  }

  /** Boot and authorized observation reconcile the same receipt, never a transport request. */
  function resume(input: Admission): Promise<void> {
    const existingResume = activeResumes.get(input.turnId);
    if (existingResume) return existingResume;
    const runResume = executeResume(input).finally(() => activeResumes.delete(input.turnId));
    activeResumes.set(input.turnId, runResume);
    return runResume;
  }

  async function executeResume(input: Admission): Promise<void> {
    if (dependencies.shutdown?.aborted) return;
    const { threadId, turnId, workspaceId } = input;
    const turn = store.getTurn(workspaceId, threadId, turnId);
    if (turn.status !== 'running' || turn.triggerActor.kind !== 'user' || turn.agentId) return;

    try {
      const source = directSource(workspaceId, turn);
      if (!source) return;
      const { artifact, body } = source;
      const requestId = artifact.origin.requestId;
      const scope = scopeOf(turn.triggerActor.id, workspaceId, threadId);
      const record = store.getCommandRequest('worker_environment.prepare', requestId, scope);
      const { configuration, declaration, replaceNow, target } = body;
      const request = PrepareWorkerEnvironmentRequestSchema.parse({
        mode: 'prepare',
        configuration,
        declaration,
        replaceNow,
        target,
        administrationThreadId: threadId,
        requestId,
      });
      if (
        !record ||
        record.response.kind !== 'artifact' ||
        record.response.id !== artifact.id ||
        record.response.credentialRef === undefined ||
        record.inputHash !== commandInputHash(request)
      )
        throw recoveryRequired('Missing exact preparation acceptance.');
      // A sealed B needs only local closeout, even if the Host is offline.
      const hasResult = turn.items.some(
        (item) =>
          item.type === 'artifact-reference' &&
          item.artifactId === resolvedArtifactId(candidateRef(artifact))
      );

      const actor = dependencies.resumeActor?.(
        workspaceId,
        turn.triggerActor.id,
        record.response.credentialRef
      );
      if (hasResult) {
        if (!actor) throw recoveryRequired('Preparation authority unavailable.');
        const existing = readResult(actor, source);
        if (!existing) throw recoveryRequired('Missing preparation result.');
        await store.updateTurn(turn.id, { status: 'completed', completedAt: existing.preparedAt });
        return;
      }
      if (!dependencies.imageObjects) throw recoveryRequired('Image object owner unavailable.');
      // 00:54Z SUP-ANSWER (R5, S-2): After a cold restart, Host facts are unknown until the new
      // Host session is ready. Gate recovered Turns once here before any image read or admission.
      await dependencies.imageObjects.waitForReady(dependencies.shutdown);
      if (dependencies.shutdown?.aborted) return;
      if (!actor) {
        // Withdrawal of authority stops new effects and B publication. It does
        // not discard a result from an already admitted image object.
        const binding = imageBinding(
          workspaceId,
          requestId,
          candidateRef(artifact),
          materializeRuntimeImage(body.declaration)
        );
        const admitted = await readBoundImage(binding);
        if (admitted) await dependencies.imageObjects.result(admitted);
        throw recoveryRequired('Preparation authority unavailable.');
      }
      await continueDirect(actor, source);
    } catch (error) {
      if (dependencies.shutdown?.aborted) return;
      if (!(error instanceof ImageAdmissionPending)) await failDirect(turn, true);
    }
  }

  async function publishAuthored(
    context: WorkerEnvironmentPreparationContext,
    request: Extract<PrepareWorkerEnvironmentRequest, { readonly mode: 'prepare' }>,
    workspaceId: string
  ): Promise<Direct> {
    const declaration = requireExactAuthoredImage(request.declaration);
    const authoredId = authoredArtifactId(
      workspaceId,
      request.administrationThreadId,
      request.requestId
    );
    const existingAuthored = findArtifact(dependencies.store, workspaceId, authoredId);
    if (existingAuthored) {
      const artifact = requireTurnOutputArtifact(existingAuthored, 'authored');
      const existingBody = parseCandidateBody(
        artifact,
        WorkerEnvironmentAuthoredCandidateArtifactSchema,
        'authored'
      );
      if (
        artifact.origin.requestId !== request.requestId ||
        !sameAuthoredRequest(existingBody, request, declaration)
      ) {
        throw new IdempotencyKeyConflictError();
      }
      requirePrivateHome(context.actor, workspaceId, artifact);
      throw recoveryRequired('The request-owned Artifact has no valid preparation receipt.');
    }

    // An unchanged selection may still need exact non-secret default admission. Validate its
    // current revision and target, then retain the ordinary candidate/confirmation lifecycle.
    const affectedStorage = await currentAffectedStorage(context.actor, request);
    dependencies.requireCurrentAdministrator(context.actor);
    readWorkerEnvironmentTargetManifest(dependencies.configFilesForActor(context.actor), {
      configuration: request.configuration,
      target: request.target,
    });
    const authored = WorkerEnvironmentAuthoredCandidateArtifactSchema.parse({
      affectedStorage,
      configuration: request.configuration,
      declaration,
      kind: 'worker-environment-authored-candidate',
      replaceNow: request.replaceNow,
      schemaVersion: 1,
      target: request.target,
    });
    const turn = await resolvePublicationTurn(context, {
      causationId: null,

      requestId: request.requestId,
      threadId: request.administrationThreadId,
      workspaceId,
    });
    return runWithPublicationTurn(context, turn, async () => {
      const authoredArtifact = requireTurnOutputArtifact(
        createCandidateArtifact({
          body: authored,
          id: authoredId,
          requestId: request.requestId,
          threadId: turn.threadId,
          title: `Authored environment for ${request.target.agentId}`,
          turnId: turn.id,
          workspaceId,
          timestamp: now(),
        }),
        'authored'
      );
      dependencies.requireCurrentAdministrator(context.actor);
      requirePrivateHome(context.actor, workspaceId, authoredArtifact);
      await dependencies.store.createArtifact(authoredArtifact);
      return { artifact: authoredArtifact, body: authored, turn };
    });
  }

  async function executeRecovery(
    context: WorkerEnvironmentPreparationContext,
    request: Extract<PrepareWorkerEnvironmentRequest, { readonly mode: 'recover' }>,
    workspaceId: string
  ): Promise<PrepareWorkerEnvironmentResponse> {
    const authoredArtifact = requireCandidateArtifact(
      dependencies.store,
      workspaceId,
      request.recoverFrom,
      'authored'
    );
    requirePrivateHome(context.actor, workspaceId, authoredArtifact);
    const authored = parseCandidateBody(
      authoredArtifact,
      WorkerEnvironmentAuthoredCandidateArtifactSchema,
      'authored'
    );
    if (authoredArtifact.origin.requestId === request.requestId) {
      throw new WorkerEnvironmentOperationError(
        'invalid_request',
        'Recovery requires a fresh request id distinct from the authored request.'
      );
    }
    requireRecoverableSourceTurn(context, workspaceId, authoredArtifact);
    const resolvedId = resolvedArtifactId(request.recoverFrom);
    const existingResolved = findArtifact(dependencies.store, workspaceId, resolvedId);
    if (existingResolved) {
      const pair = readCandidatePair(context.actor, candidateRef(existingResolved));
      return responseFromCandidate(
        request.requestId,
        pair.authoredCandidate,
        pair.resolvedCandidate,
        existingResolved.createdAt,
        pair.resolved
      );
    }

    await requireCurrentBaseline(context.actor, authored);
    requirePrivateHome(context.actor, workspaceId, authoredArtifact);
    const turn = await resolvePublicationTurn(context, {
      causationId: authoredArtifact.origin.requestId,
      requestId: request.requestId,
      threadId: request.administrationThreadId,
      workspaceId,
    });
    return runWithPublicationTurn(context, turn, async () => {
      const refusal = requireInvestigationGrant(context, request, workspaceId);
      if (refusal) await refusal;
      const original = store.getTurn(
        workspaceId,
        authoredArtifact.origin.threadId,
        authoredArtifact.origin.turnId
      );
      const direct = dependencies.imageObjects && directSource(workspaceId, original);
      if (!direct) {
        const runtimeImage = materializeRuntimeImage(authored.declaration);

        try {
          await dependencies.runtimeEffects.recoverImageEffect({
            candidate: request.recoverFrom,
            image: runtimeImage,
            operation: runtimeImage.kind === 'build' ? 'image.build' : 'image.acquire',
          });
        } catch (error) {
          if (error instanceof WorkerEnvironmentOperationError) throw error;
          throw recoveryRequired(
            error instanceof Error ? error.message : 'Prepared image settlement is unavailable.',
            { cause: error }
          );
        }
      }
      return prepareAndPublish(
        context,
        request.requestId,
        workspaceId,
        authoredArtifact,
        authored,
        turn,
        direct ? 'recover' : undefined
      );
    });
  }

  // The receipt binds A to one image ID. Only the object owner can
  // distinguish a missing want from a pending or settled one.
  async function desiredImage(
    binding: ImageBinding,
    input: Parameters<WorkerEnvironmentRuntimeEffects['prepareImage']>[0],
    allowAdmission: boolean
  ): Promise<PreparedWorkerEnvironmentImage> {
    const objects = dependencies.imageObjects!;
    const { objectId } = binding;
    let admitted = await readBoundImage(binding);
    if (!admitted) {
      if (!allowAdmission) throw recoveryRequired('The original image object is missing.');
      if (input.actor.kind !== 'user' || !(await input.authorize()))
        throw recoveryRequired('Preparation authority unavailable.');
      let cause: unknown;
      try {
        await objects.admit({
          ...binding,
          actor: input.actor,
          workId: input.workId,
          authorize: input.authorize,
        });
      } catch (error) {
        cause = error;
      }
      // A lost acknowledgement proves neither success nor rollback. Nothing
      // below runs until the exact object is visible under the receipt key.
      admitted = await readBoundImage(binding);
      if (!admitted) throw new ImageAdmissionPending('Image admission unconfirmed.', { cause });
    }
    let result: unknown;
    try {
      result = await objects.result(admitted);
    } catch (error) {
      const current = await readBoundImage(binding);
      if (current?.lastStatus?.phase === 'failed' && current.settledAt) {
        throw new ImageFailed('Image object failed.', { cause: error });
      }
      throw error;
    }
    const imageDigest =
      result && typeof result === 'object' && 'digest' in result ? result.digest : undefined;
    const settled = await readBoundImage(binding);
    if (
      !settled?.settledAt ||
      settled.targetId !== admitted.targetId ||
      settled.lastStatus?.phase !== 'succeeded' ||
      settled.lastStatus.result.digest !== imageDigest ||
      typeof imageDigest !== 'string' ||
      !/^sha256:[0-9a-f]{64}$/.test(imageDigest) ||
      (input.image.kind === 'reference' &&
        input.image.pullPolicy === 'never' &&
        /^sha256:[0-9a-f]{64}$/.test(input.image.ref) &&
        imageDigest !== input.image.ref)
    ) {
      throw recoveryRequired('Invalid image object settlement.');
    }
    return dependencies.runtimeEffects.inspectImage({
      requestId: objectId,
      imageDigest,
      authorize: input.authorize,
    });
  }

  async function prepareAndPublish(
    context: WorkerEnvironmentPreparationContext,
    publicationRequestId: string,
    workspaceId: string,
    authoredArtifact: TurnOutputCandidateArtifact,
    authored: WorkerEnvironmentAuthoredCandidateArtifact,
    publicationTurn: ReturnType<FsStore['getTurn']>,
    desired?: 'admit' | 'recover'
  ): Promise<PrepareWorkerEnvironmentResponse> {
    const authoredRef = candidateRef(authoredArtifact);
    requirePrivateTurn(
      context.actor,
      workspaceId,
      publicationTurn.threadId,
      publicationTurn.id,
      true
    );
    dependencies.shutdown?.throwIfAborted();
    requireRunningAdministrationTurn(
      store,
      workspaceId,
      publicationTurn.threadId,
      publicationTurn.id
    );
    let image: PreparedWorkerEnvironmentImage;
    try {
      const effect: Parameters<WorkerEnvironmentRuntimeEffects['prepareImage']>[0] = {
        actor: { kind: 'user', id: context.actor.userId },
        workId: publicationTurn.id,
        authorize: async () => {
          try {
            dependencies.shutdown?.throwIfAborted();

            dependencies.requireCurrentAdministrator(context.actor);
            await requireCurrentBaseline(context.actor, authored);
            dependencies.shutdown?.throwIfAborted();
            dependencies.requireCurrentAdministrator(context.actor);
            requireRunningAdministrationTurn(
              store,
              workspaceId,
              publicationTurn.threadId,
              publicationTurn.id
            );
            const policy = readInvestigationPolicy(
              context,
              publicationTurn.threadId,
              workspaceId,
              'prepare'
            );
            if (policy && policy.decision.effect !== 'allow') return false;
            requirePrivateHome(context.actor, workspaceId, authoredArtifact);
            requirePrivateTurn(
              context.actor,
              workspaceId,
              publicationTurn.threadId,
              publicationTurn.id,
              true
            );
            return true;
          } catch {
            return false;
          }
        },
        candidate: authoredRef,
        image: materializeRuntimeImage(authored.declaration),
      };
      image = desired
        ? await desiredImage(
            imageBinding(workspaceId, authoredArtifact.origin.requestId, authoredRef, effect.image),
            effect,
            desired === 'admit'
          )
        : await dependencies.runtimeEffects.prepareImage(effect);
    } catch (error) {
      dependencies.requireCurrentAdministrator(context.actor);
      requirePrivateHome(context.actor, workspaceId, authoredArtifact);
      requirePrivateTurn(
        context.actor,
        workspaceId,
        publicationTurn.threadId,
        publicationTurn.id,
        true
      );
      if (
        error instanceof ImageAdmissionPending ||
        error instanceof ImageFailed ||
        error instanceof WorkerEnvironmentOperationError ||
        error instanceof WorkerReleaseIncompatibleError
      )
        throw error;
      throw new WorkerEnvironmentOperationError(
        'effect_failed',
        error instanceof Error ? error.message : 'Worker image preparation failed.',
        { cause: error }
      );
    }

    dependencies.requireCurrentAdministrator(context.actor);
    await requireCurrentBaseline(context.actor, authored);
    requirePrivateHome(context.actor, workspaceId, authoredArtifact);
    requirePrivateTurn(
      context.actor,
      workspaceId,
      publicationTurn.threadId,
      publicationTurn.id,
      true
    );
    dependencies.shutdown?.throwIfAborted();
    requireRunningAdministrationTurn(
      store,
      workspaceId,
      publicationTurn.threadId,
      publicationTurn.id
    );
    const resolvedBody = WorkerEnvironmentResolvedCandidateArtifactSchema.parse({
      affectedStorage: authored.affectedStorage,
      authoredCandidate: authoredRef,
      configuration: authored.configuration,
      image: imageInspection(image),
      kind: 'worker-environment-resolved-candidate',
      replaceNow: authored.replaceNow,
      schemaVersion: 1,
      target: authored.target,
    });
    const resolvedArtifact = createCandidateArtifact({
      body: resolvedBody,
      id: resolvedArtifactId(authoredRef),
      requestId: publicationRequestId,
      threadId: publicationTurn.threadId,
      title: `Resolved environment for ${authored.target.agentId}`,
      turnId: publicationTurn.id,
      workspaceId,
      timestamp: now(),
    });
    await dependencies.store.createArtifact(resolvedArtifact);
    if (!context.administrationTurnId && publicationTurn.status === 'running') {
      await dependencies.store.updateTurn(publicationTurn.id, {
        completedAt: resolvedArtifact.createdAt,
        status: 'completed',
      });
    }
    return responseFromCandidate(
      publicationRequestId,
      authoredRef,
      candidateRef(resolvedArtifact),
      resolvedArtifact.createdAt,
      resolvedBody
    );
  }

  /** Resolves the admitted Turn or awaits its new native Turn and initial Item before publication. */
  async function resolvePublicationTurn(
    context: WorkerEnvironmentPreparationContext,
    input: {
      readonly causationId: string | null;
      readonly requestId: string;

      readonly threadId: string;
      readonly workspaceId: string;
    }
  ): Promise<ReturnType<FsStore['getTurn']>> {
    if (context.administrationTurnId) {
      const turn = requireRunningAdministrationTurn(
        dependencies.store,
        input.workspaceId,
        input.threadId,
        context.administrationTurnId
      );
      requirePrivateTurn(context.actor, input.workspaceId, input.threadId, turn.id, true);
      return turn;
    }
    const turnId = preparationTurnId(context.actor.userId, input.threadId, input.requestId);
    const existing = dependencies.store
      .listThreadTurns(input.workspaceId, input.threadId)
      .find((turn) => turn.id === turnId);
    if (existing) {
      throw recoveryRequired('Preparation has partial durable Turn state without its candidate.');
    }
    requirePrivateTurn(context.actor, input.workspaceId, input.threadId, turnId, false);
    requireNoRunningTurn(dependencies.store, input.workspaceId, input.threadId);
    const turn = await dependencies.store.createTurn(
      input.workspaceId,
      input.threadId,
      'Prepare Worker environment',
      { kind: 'user', id: context.actor.userId },
      null,
      { turnId, startedAt: now() }
    );
    await dependencies.store.createItem({
      ...(input.causationId ? { causationId: input.causationId } : {}),
      completedAt: turn.startedAt,
      createdAt: turn.startedAt ?? now(),
      id: deriveEntityId('it', ['worker_environment_prepare', turn.id]),
      level: 'info',
      status: 'completed',
      summary: 'Worker environment preparation request received.',
      threadId: input.threadId,
      title: 'Preparing Worker environment',
      turnId: turn.id,
      type: 'status',
      owner: { kind: 'workspace', workspaceId: input.workspaceId },
    });
    return turn;
  }

  async function runWithPublicationTurn<T>(
    context: WorkerEnvironmentPreparationContext,
    turn: ReturnType<FsStore['getTurn']>,
    run: () => Promise<T>
  ): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (!context.administrationTurnId) {
        const current = dependencies.store.getTurn(
          workspaceIdForOwner(turn.owner),
          turn.threadId,
          turn.id
        );
        if (current.status === 'running') {
          await dependencies.store.updateTurn(current.id, { completedAt: now(), status: 'failed' });
        }
      }
      throw error;
    }
  }

  function requireRecoverableSourceTurn(
    context: WorkerEnvironmentPreparationContext,
    workspaceId: string,
    authoredArtifact: TurnOutputCandidateArtifact
  ): void {
    const sourceTurn = dependencies.store.getTurn(
      workspaceId,
      authoredArtifact.origin.threadId,
      authoredArtifact.origin.turnId
    );
    const sourceIsCurrentInternalTurn =
      context.administrationTurnId === sourceTurn.id && sourceTurn.status === 'running';
    if (!sourceIsCurrentInternalTurn && !isSealedTurnTerminal(sourceTurn.status)) {
      throw new WorkerEnvironmentOperationError(
        'thread_busy',
        'The authored candidate Turn must be terminal before recovery on another Turn.'
      );
    }
  }

  async function requireCurrentBaseline(
    actor: Actor,
    authored: WorkerEnvironmentAuthoredCandidateArtifact
  ): Promise<void> {
    const current = await currentAffectedStorage(actor, authored);
    dependencies.requireCurrentAdministrator(actor);
    readWorkerEnvironmentTargetManifest(dependencies.configFilesForActor(actor), {
      configuration: authored.configuration,
      target: authored.target,
    });
    if (JSON.stringify(current) !== JSON.stringify(authored.affectedStorage)) {
      throw new WorkerEnvironmentOperationError(
        'revision_conflict',
        'Affected Worker environment revisions changed during preparation.'
      );
    }
  }

  async function currentAffectedStorage(
    actor: Actor,
    input: Pick<
      WorkerEnvironmentAuthoredCandidateArtifact,
      'configuration' | 'replaceNow' | 'target'
    >
  ) {
    return canonicalAffectedStorage(
      await dependencies.deriveAffectedStorage({
        actor,
        configuration: input.configuration,
        replaceNow: input.replaceNow,
        target: input.target,
      })
    );
  }
}

/** Requires one administration Thread from the server-derived private Workspace. */
function requireAdministrationThread(store: FsStore, workspaceId: string, threadId: string): void {
  try {
    const workspace = store.getWorkspace(workspaceId);
    const thread = store.getThread(workspaceId, threadId);
    if (workspace.kind !== 'personal' || thread.entryPath !== 'administration') throw new Error();
  } catch (cause) {
    throw new WorkerEnvironmentOperationError('not_found', 'Administration Thread was not found.', {
      cause,
    });
  }
}

/** Requires the actual current private administration Turn used by the internal Assistant. */
function requireRunningAdministrationTurn(
  store: FsStore,
  workspaceId: string,
  threadId: string,
  turnId: string
): ReturnType<FsStore['getTurn']> {
  let turn: ReturnType<FsStore['getTurn']>;
  try {
    turn = store.getTurn(workspaceId, threadId, turnId);
  } catch (cause) {
    throw new WorkerEnvironmentOperationError('not_found', 'Administration Turn was not found.', {
      cause,
    });
  }
  if (turn.status !== 'running') {
    throw new WorkerEnvironmentOperationError(
      'thread_busy',
      'Administration Turn is not currently running.'
    );
  }
  return turn;
}

/** Rejects a direct preparation while any work still owns the selected Thread. */
function requireNoRunningTurn(store: FsStore, workspaceId: string, threadId: string): void {
  const busy = store
    .listThreadTurns(workspaceId, threadId)
    .some((turn) => !isSealedTurnTerminal(turn.status));
  if (busy) {
    throw new WorkerEnvironmentOperationError(
      'thread_busy',
      'Administration Thread already has active work.'
    );
  }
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

/** Creates one exact immutable JSON Artifact. */
function createCandidateArtifact(input: {
  readonly body:
    | WorkerEnvironmentAuthoredCandidateArtifact
    | WorkerEnvironmentResolvedCandidateArtifact;
  readonly id: string;
  readonly requestId: string;
  readonly threadId: string;
  readonly timestamp: string;
  readonly title: string;
  readonly turnId: string;
  readonly workspaceId: string;
}): CandidateArtifact {
  const body = JSON.stringify(input.body);
  return {
    content: { body, format: 'json' },
    contentDigest: digest(body),
    createdAt: input.timestamp,
    id: input.id,
    kind: 'report',
    lastMutationRequestId: input.requestId,
    origin: {
      kind: 'turn-output',
      requestId: input.requestId,
      threadId: input.threadId,
      turnId: input.turnId,
    },
    status: 'ready',
    summary: null,
    threadId: input.threadId,
    title: input.title,
    turnId: input.turnId,
    updatedAt: input.timestamp,
    version: 1,
    workspaceId: input.workspaceId,
  };
}

/** Reads an exact immutable candidate reference without disclosing foreign private artifacts. */
function requireCandidateArtifact(
  store: FsStore,
  workspaceId: string,
  ref: WorkerEnvironmentCandidateRef,
  label: 'authored' | 'resolved'
): TurnOutputCandidateArtifact {
  const artifact = requireArtifactById(store, workspaceId, ref.artifactId);
  if (
    artifact.version !== ref.artifactVersion ||
    artifact.contentDigest !== ref.contentDigest ||
    artifact.status !== 'ready' ||
    artifact.kind !== 'report' ||
    artifact.content.format !== 'json'
  ) {
    throw candidateConflict(`${label} candidate identity is inconsistent.`);
  }
  return requireTurnOutputArtifact(artifact, label);
}

/** Reads one Artifact by private Workspace and maps absence to non-disclosure. */
function requireArtifactById(
  store: FsStore,
  workspaceId: string,
  artifactId: string
): CandidateArtifact {
  try {
    return store.getArtifact(workspaceId, artifactId);
  } catch (cause) {
    throw new WorkerEnvironmentOperationError('not_found', 'Preparation candidate was not found.', {
      cause,
    });
  }
}

/** Narrows one candidate to required Turn-output provenance. */
function requireTurnOutputArtifact(
  artifact: CandidateArtifact,
  label: string
): TurnOutputCandidateArtifact {
  if (artifact.origin.kind !== 'turn-output') {
    throw candidateConflict(`${label} candidate provenance is inconsistent.`);
  }
  return artifact as TurnOutputCandidateArtifact;
}

/** Parses canonical candidate JSON and rejects alternate byte encodings. */
function parseCandidateBody<T>(
  artifact: CandidateArtifact,
  schema: z.ZodType<T>,
  label: string
): T {
  if (artifact.content.format !== 'json') {
    throw candidateConflict(`${label} candidate content is invalid.`);
  }
  let value: unknown;
  try {
    value = JSON.parse(artifact.content.body);
  } catch (cause) {
    throw candidateConflict(`${label} candidate content is invalid.`, { cause });
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success || JSON.stringify(parsed.data) !== artifact.content.body) {
    throw candidateConflict(`${label} candidate content is invalid.`);
  }
  return parsed.data;
}

/** Converts one stored immutable Artifact to its bounded public identity. */
function candidateRef(artifact: CandidateArtifact): WorkerEnvironmentCandidateRef {
  return { artifactId: artifact.id, artifactVersion: 1, contentDigest: artifact.contentDigest };
}

/** Projects host image facts into the public inspection contract. */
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

/** Returns one fully parsed preparation response. */
function responseFromCandidate(
  requestId: string,
  authoredCandidate: WorkerEnvironmentCandidateRef,
  resolvedCandidate: WorkerEnvironmentCandidateRef,
  preparedAt: string,
  resolved: WorkerEnvironmentResolvedCandidateArtifact
): PrepareWorkerEnvironmentResponse {
  return PrepareWorkerEnvironmentResponseSchema.parse({
    activationConfirmation: workerEnvironmentActivationConfirmation({
      affectedStorage: resolved.affectedStorage,
      configuration: resolved.configuration,
      image: resolved.image,
      replaceNow: resolved.replaceNow,
      resolvedCandidate,
      target: resolved.target,
    }),
    affectedStorage: resolved.affectedStorage,
    authoredCandidate,
    configuration: resolved.configuration,
    image: resolved.image,
    preparedAt,
    replaceNow: resolved.replaceNow,
    requestId,
    resolvedCandidate,
    target: resolved.target,
  });
}

/** Compares the request-controlled authored candidate fields. */
function sameAuthoredRequest(
  authored: WorkerEnvironmentAuthoredCandidateArtifact,
  request: Extract<PrepareWorkerEnvironmentRequest, { readonly mode: 'prepare' }>,
  declaration: WorkerEnvironmentAuthoredCandidateArtifact['declaration']
): boolean {
  return (
    JSON.stringify({
      configuration: authored.configuration,
      declaration: authored.declaration,
      replaceNow: authored.replaceNow,
      target: authored.target,
    }) ===
    JSON.stringify({
      configuration: request.configuration,
      declaration,
      replaceNow: request.replaceNow,
      target: request.target,
    })
  );
}

/** Revalidates the browser-safe declaration with the authoritative Server Agent schema. */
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

/** Compares baseline facts copied from A into B. */
function sameCandidateBaseline(
  authored: WorkerEnvironmentAuthoredCandidateArtifact,
  resolved: WorkerEnvironmentResolvedCandidateArtifact
): boolean {
  return (
    JSON.stringify({
      affectedStorage: resolved.affectedStorage,
      configuration: resolved.configuration,
      replaceNow: resolved.replaceNow,
      target: resolved.target,
    }) ===
    JSON.stringify({
      affectedStorage: authored.affectedStorage,
      configuration: authored.configuration,
      replaceNow: authored.replaceNow,
      target: authored.target,
    })
  );
}

/** Sorts and copies affected storage to make candidate bytes deterministic. */
function canonicalAffectedStorage(
  values: readonly { readonly expectedRevision: number; readonly storageRef: string }[]
) {
  const sorted = values
    .map((value) => ({ ...value }))
    .sort((left, right) => compareCodeUnits(left.storageRef, right.storageRef));
  if (new Set(sorted.map((value) => value.storageRef)).size !== sorted.length) {
    throw candidateConflict('Affected Worker environment identities must be unique.');
  }
  return sorted;
}

/** Finds an Artifact without treating ordinary absence as corruption. */
function findArtifact(store: FsStore, workspaceId: string, artifactId: string) {
  return store.listArtifacts(workspaceId).find((artifact) => artifact.id === artifactId) ?? null;
}

/** Deterministic authored Artifact identity bound to the direct command lineage. */
function authoredArtifactId(workspaceId: string, threadId: string, requestId: string): string {
  return deriveEntityId('ar', ['worker_environment_authored', workspaceId, threadId, requestId]);
}

/** Deterministic resolved Artifact identity bound only to its immutable authored candidate. */
function resolvedArtifactId(authored: WorkerEnvironmentCandidateRef): string {
  return deriveEntityId('ar', [
    'worker_environment_resolved',
    authored.artifactId,
    authored.artifactVersion,
    authored.contentDigest,
  ]);
}

/** Deterministic direct administration Turn identity for one preparation request. */
function preparationTurnId(userId: string, threadId: string, requestId: string): string {
  return deriveEntityId('tu', ['worker_environment', userId, threadId, requestId]);
}

/** Exact lowercase SHA-256 digest of canonical content bytes. */
function digest(value: string): string {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

/** Creates one stable candidate-integrity failure. */
function candidateConflict(
  message: string,
  options?: ErrorOptions
): WorkerEnvironmentOperationError {
  return new WorkerEnvironmentOperationError('candidate_conflict', message, options);
}

/** Creates one stable incomplete-preparation failure. */
function recoveryRequired(
  message: string,
  options?: ErrorOptions
): WorkerEnvironmentOperationError {
  return new WorkerEnvironmentOperationError('recovery_required', message, options);
}
