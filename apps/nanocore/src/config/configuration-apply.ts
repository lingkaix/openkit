import { isDeepStrictEqual } from 'node:util';
import {
  type ApplyAdministrationConfigurationRequest,
  ApplyAdministrationConfigurationRequestSchema,
  type ApplyAdministrationConfigurationResponse,
  ApplyAdministrationConfigurationResponseSchema,
  ApplyDelegatedAdministrationConfigurationRequestSchema,
  ConfigurationCandidateArtifactSchema,
} from '@openkit/app-api-schemas';
import { type ActorRef, PolicyWriteOutcomeV1Schema } from '@openkit/protocol';
import { policyDigest, sha256Hex } from '@openkit/protocol/digest';
import { auditAuthenticationFromActor } from '../auth/audit-attribution.js';
import type { Actor } from '../auth/identity.js';
import { listUsableDeploymentAdminsOffMain } from '../auth/identity-storage.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { CoreServices } from '../composition/core-module.js';
import { keepConfigurationOutcome, openArtifactContent, readArtifact } from '../files/artifacts.js';
import { configurationOutcomeArtifactId } from '../history/artifact-storage-operations.js';
import {
  getThread,
  getThreadAudience,
  getTurnMetadata,
  workspaceHistory,
} from '../history/work-history.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import { workspaceAuthority } from '../operation-admission.js';
import { type AdmittedOperationContext, publicOperationActor } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import {
  readAdmittedPolicyDocumentOffMain,
  withAdmittedPolicySnapshot,
} from '../policy/admitted-document.js';
import { recordPolicyWriteDecision } from '../policy/configuration.js';
import {
  isServerUserProhibitionStatement,
  POLICY_ADMIN_LOCKOUT_REFUSAL,
} from '../policy/default-policy.js';
import {
  DeploymentAdminRequiredError,
  requireAdministratorOperation,
} from '../policy/operation-authorizer.js';
import {
  beginPolicyWrite,
  findConfigApplyReplayOffMain,
  finishConfigApplyOffMain,
  recordConfigApplyStartOffMain,
} from '../policy/policy-storage.js';
import { canPersonChangePolicy } from '../policy/workspace-access.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import { prepareConfigurationCandidate } from './configuration-candidate.js';
import {
  RuntimeConfigFileService,
  RuntimeConfigFileServiceError,
  runtimeConfigCandidateRequiresRestart,
} from './runtime-config-files.js';
import { admitDelegatedRepair, delegationRequired } from './worker-git-read-delegation.js';

const MAX_OUTCOME_BYTES = 1_048_576;

function fail(code: string, cause?: unknown): never {
  throw new OperationError(
    code,
    'Configuration request cannot be applied; inspect the current target and candidate.',
    409,
    cause === undefined ? undefined : { cause }
  );
}

function digestText(value: string): string {
  return `sha256:${sha256Hex(value)}`;
}

async function readStreamUtf8(
  stream: AsyncIterable<Uint8Array | string>,
  maxBytes: number
): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
    total += buffer.byteLength;
    if (total > maxBytes) fail('configuration_recovery_required');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

type ApplyServices = Pick<
  CoreServices,
  'admission' | 'dataRoot' | 'invoke' | 'mode' | 'runtimeConfig' | 'releaseWorkerImage'
>;

/** On whose authority a candidate is applied, and what stops it before its effect. */
export interface ConfigurationApplier {
  readonly actor: Actor;
  readonly actorRef: ActorRef;
  readonly caller: StorageCaller;
  readonly authentication: AdmittedOperationContext['authentication'];
  /** The personal Workspace of the person, where the candidate is. */
  readonly workspaceId: string;
  readonly signal?: AbortSignal | undefined;
}

/** Applies one immutable candidate that a person confirmed. */
export async function applyAdministrationConfiguration(
  services: ApplyServices,
  request: ApplyAdministrationConfigurationRequest,
  context: AdmittedOperationContext
): Promise<ApplyAdministrationConfigurationResponse> {
  if (context.scope.kind !== 'workspace') fail('configuration_target_not_found');
  const { actorRef, authentication, caller, scope, signal } = context;
  return applyCandidate(
    services,
    ApplyAdministrationConfigurationRequestSchema.parse(request),
    {
      actor: publicOperationActor(context),
      actorRef,
      authentication,
      caller,
      workspaceId: scope.workspaceId,
      signal,
    },
    null
  );
}

/**
 * Applies the repair of the Git read of a Worker for the administration Assistant, in its running Turn.
 *
 * A finite permission in the Server Policy takes the place of the confirmation. It covers no other
 * candidate, and every other check is the one of a confirmed candidate.
 */
export function applyDelegatedConfiguration(
  services: ApplyServices,
  request: unknown,
  applier: ConfigurationApplier,
  running: { readonly threadId: string; readonly turnId: string }
): Promise<ApplyAdministrationConfigurationResponse> {
  return applyCandidate(
    services,
    ApplyDelegatedAdministrationConfigurationRequestSchema.parse(request),
    applier,
    running
  );
}

/**
 * Applies one stored candidate.
 *
 * It checks the candidate again against the configuration of this moment, records on Core that the
 * application starts, writes the file, loads the configuration, and keeps the outcome. When Core stops
 * in between, that record refuses a repeat: whether the file was written has to be looked up.
 */
async function applyCandidate(
  services: ApplyServices,
  request: Pick<ApplyAdministrationConfigurationRequest, 'candidate' | 'requestId'>,
  applier: ConfigurationApplier,
  running: { readonly threadId: string; readonly turnId: string } | null
): Promise<ApplyAdministrationConfigurationResponse> {
  const { admission, dataRoot, invoke, runtimeConfig } = services;
  const { actor, actorRef, caller, signal, workspaceId } = applier;
  const untilStopped = signal ? { signal } : {};
  /** For what must be recorded once the write has begun, also when nobody waits for it any more. */
  const settling = workspaceHistory(dataRoot, workspaceId, caller);
  const history = { ...settling, ...untilStopped };
  const coreHistory = { ...workspaceHistory(dataRoot, workspaceId, CORE_CALLER), ...untilStopped };
  const authentication = applier.authentication ?? auditAuthenticationFromActor(actor);
  const sender = { actor: actorRef, ...(authentication ? { authentication } : {}) };

  const files = new RuntimeConfigFileService({
    actor: actorRef,
    dataRoot,
    workspaceIds: [],
    userId: actor.userId,
    runtimeConfigManager: runtimeConfig,
    readRuntimeConfigStatus: () => runtimeConfig.status(),
    releaseWorkerImage: services.releaseWorkerImage,
  }).asyncView();

  const requireAdmin = () => {
    try {
      requireAdministratorOperation({ dataRoot }, actor, 'workspace.configure');
    } catch (error) {
      if (error instanceof DeploymentAdminRequiredError) {
        throw new OperationError(
          'deployment_admin_required',
          'Current deployment administrator authority is required.',
          403,
          { cause: error }
        );
      }
      throw error;
    }
  };

  const requireHome = async (threadId: string, turnId: string) => {
    requireAdmin();
    try {
      const [thread, audience, turn] = await Promise.all([
        getThread(history, threadId),
        getThreadAudience(coreHistory, threadId),
        getTurnMetadata(coreHistory, turnId),
      ]);
      if (
        !audience ||
        audience.workspaceKind !== 'personal' ||
        thread.entryPath !== 'administration' ||
        turn.threadId !== threadId
      ) {
        fail('configuration_target_not_found');
      }
    } catch (error) {
      if (error instanceof OperationError) throw error;
      if (error instanceof StoreRecordNotFoundError) {
        fail('configuration_target_not_found', error);
      }
      throw error;
    }
  };

  const readReplayOutcome = async (
    outcomeArtifactId: string
  ): Promise<ApplyAdministrationConfigurationResponse> => {
    let text: string;
    let contentDigest: string;
    try {
      const record = await readArtifact(history, outcomeArtifactId, 1);
      if (record.artifact.version !== 1) {
        fail('configuration_recovery_required');
      }
      contentDigest = record.artifact.contentDigest;
      if (record.artifact.content.format === 'json') {
        text = record.artifact.content.body;
      } else if (
        record.artifact.content.format === 'file' &&
        record.artifact.content.mediaType === 'application/json'
      ) {
        const stream = await openArtifactContent(history, record);
        text = await readStreamUtf8(stream, MAX_OUTCOME_BYTES);
      } else {
        fail('configuration_recovery_required');
      }
    } catch (error) {
      if (error instanceof OperationError) throw error;
      fail('configuration_recovery_required', error);
    }
    if (digestText(text) !== contentDigest) {
      fail('configuration_recovery_required');
    }
    let result: ApplyAdministrationConfigurationResponse;
    try {
      result = ApplyAdministrationConfigurationResponseSchema.parse(JSON.parse(text));
    } catch (error) {
      fail('configuration_recovery_required', error);
    }
    if (JSON.stringify(result.candidate) !== JSON.stringify(request.candidate)) {
      fail('configuration_recovery_required');
    }
    return result;
  };

  let endPolicyWrite: (() => void) | undefined;
  try {
    return await withWorkerWorkspaceMembership(
      admission,
      { ...workspaceAuthority(admission, actor), mode: 'all' },
      async () => {
        requireAdmin();

        let candidateRecord: Awaited<ReturnType<typeof readArtifact>>;
        try {
          candidateRecord = await readArtifact(history, request.candidate.artifactId, 1);
        } catch (error) {
          fail('configuration_candidate_conflict', error);
        }
        const { artifact } = candidateRecord;
        if (artifact.origin.kind !== 'turn-output') {
          fail('configuration_candidate_conflict');
        }
        const { threadId, turnId } = artifact.origin;
        if (running && running.threadId !== threadId) fail('configuration_candidate_conflict');
        await requireHome(threadId, turnId);
        if (
          artifact.version !== 1 ||
          artifact.content.format !== 'json' ||
          artifact.contentDigest !== request.candidate.contentDigest ||
          digestText(artifact.content.body) !== artifact.contentDigest
        ) {
          fail('configuration_candidate_conflict');
        }

        let body: ReturnType<typeof ConfigurationCandidateArtifactSchema.parse>;
        try {
          body = ConfigurationCandidateArtifactSchema.parse(JSON.parse(artifact.content.body));
        } catch (error) {
          fail('configuration_candidate_conflict', error);
        }
        if (running && body.targetFamily !== 'agent') throw delegationRequired();

        const scope = { actorId: actor.userId, workspaceId };
        const semanticInput: Record<string, unknown> = {
          request,
          actor: actorRef,
        };
        const action =
          body.targetFamily === 'policy'
            ? ('policy.write' as const)
            : ('administration.configuration.apply' as const);
        const resource = `${body.targetFamily}:${body.targetId}`;
        const expectedOutcomeArtifactId = configurationOutcomeArtifactId({
          actor: actorRef,
          workspaceId,
          requestId: request.requestId,
        });

        const replay = await findConfigApplyReplayOffMain(dataRoot, {
          caller: caller,
          sender,
          requestId: request.requestId,
          scope,
          semanticInput,
          outcomeArtifactId: expectedOutcomeArtifactId,
          action,
          resource,
          signal,
        });
        if (replay) {
          const replayed = await readReplayOutcome(replay.outcomeArtifactId);
          await requireHome(threadId, turnId);
          return replayed;
        }

        const candidateOwner = {
          dataRoot,
          actor,
          mode: services.mode,
          files,
          runtimeConfig: () => runtimeConfig.current(),
          readTurn: (turn: { workspaceId: string; threadId: string; turnId: string }) =>
            invoke('turn.read', turn, { kind: 'public', actor, ...untilStopped }),
        };
        const prepared = await prepareConfigurationCandidate(candidateOwner, body);
        const isModelPresetsCandidate =
          body.targetFamily === 'gateway' && body.targetId === 'model-presets';
        if (
          (isModelPresetsCandidate &&
            ('fileId' in body ? body.fileId : undefined) !== 'model-presets.jsonc') ||
          (isModelPresetsCandidate && prepared.current.read.file.id !== 'model-presets.jsonc') ||
          JSON.stringify(prepared.after) !== JSON.stringify(body.after) ||
          prepared.restartRequired !== body.restartRequired
        ) {
          fail('configuration_candidate_conflict');
        }
        if (
          body.targetFamily === 'policy' &&
          'policyProposal' in prepared &&
          (JSON.stringify(prepared.before) !== JSON.stringify(body.before) ||
            // A person never confirms a first Policy without reading which defaults it ends.
            !isDeepStrictEqual(prepared.shippedDefaults, body.shippedDefaults))
        ) {
          fail('configuration_candidate_conflict');
        }
        const repair =
          body.targetFamily === 'agent' && 'failureEvidence' in prepared
            ? { body, prepared }
            : null;
        if (
          repair &&
          !isDeepStrictEqual(repair.prepared.failureEvidence, repair.body.failureEvidence)
        ) {
          fail('configuration_candidate_conflict');
        }

        let permissionDecisionId: string | null = null;
        const policyAdmission =
          body.targetFamily === 'policy' && 'policyProposal' in prepared
            ? await recordPolicyWriteDecision({
                coreDb: { dataRoot },
                actor,
                candidate: request.candidate,
                proposal: prepared.policyProposal,
                requestId: request.requestId,
                threadId,
                turnId,
              })
            : null;
        if (policyAdmission) {
          permissionDecisionId = policyAdmission.decisionId;
          endPolicyWrite = beginPolicyWrite(dataRoot, permissionDecisionId);
        }

        await requireHome(threadId, turnId);
        const currentPrepared = await prepareConfigurationCandidate(candidateOwner, body);
        if (JSON.stringify(currentPrepared.after) !== JSON.stringify(prepared.after)) {
          fail('configuration_candidate_conflict');
        }
        if (running) {
          if (!repair) throw delegationRequired();
          const { status } = await getTurnMetadata(coreHistory, running.turnId);
          if (status !== 'running' || signal?.aborted) fail('configuration_cancelled');
          // The last question before the write starts, so the Policy of this moment decides.
          permissionDecisionId = await admitDelegatedRepair(services, {
            ...{ ...running, workspaceId, userId: actor.userId, requestId: request.requestId },
            candidate: request.candidate,
            body: repair.body,
            facts: repair.prepared.facts,
          });
        }

        const { startAuditEventId } = await recordConfigApplyStartOffMain(dataRoot, {
          caller: caller,
          sender,
          requestId: request.requestId,
          scope,
          semanticInput,
          resource,
          summary: `Request ${request.requestId} admitted candidate ${request.candidate.contentDigest}.`,
          signal,
        });

        let persisted = false;
        let writing = false;
        let refusal: unknown = null;
        let revision: string | null = null;
        let reload: ApplyAdministrationConfigurationResponse['reload'] = 'not-attempted';
        let restartRequired = body.restartRequired;
        try {
          requireAdmin();
          if (
            policyAdmission &&
            'policyProposal' in prepared &&
            prepared.policyProposal.proposed.statements.some(isServerUserProhibitionStatement)
          ) {
            const usableAdmins = await listUsableDeploymentAdminsOffMain(dataRoot, {
              serverMode: services.mode === 'server',
            });
            const serverPolicy = {
              document: prepared.policyProposal.proposed,
              now: Date.now(),
            };
            if (!usableAdmins.some((admin) => canPersonChangePolicy({ ...admin, serverPolicy }))) {
              throw new RuntimeConfigFileServiceError(
                'policy_no_administrator_left',
                POLICY_ADMIN_LOCKOUT_REFUSAL,
                409
              );
            }
          }
          writing = true;
          const written = await files.updateFile(
            {
              id: prepared.current.read.file.id,
              kind: prepared.current.read.file.kind,
              content: prepared.content,
              expectedRevision: body.expectedRevision,
            },
            policyAdmission ? { policyWrite: true } : undefined
          );
          persisted = true;
          revision = written.file.revision;
          reload = 'failed';
          const reloadResult = await runtimeConfig.reload({ dryRun: false, mode: 'safe' });
          reload = reloadResult.status === 'dry-run' ? 'failed' : reloadResult.status;
          restartRequired = runtimeConfigCandidateRequiresRestart(reloadResult.plan);
        } catch (error) {
          if (!persisted) {
            // Only these ends come surely before the write. After any other one the file can be new.
            const unwritten =
              !writing ||
              (error instanceof RuntimeConfigFileServiceError &&
                error.code === 'config_revision_conflict');
            if (!unwritten) fail('configuration_recovery_required', error);
            refusal = error;
          }
        }

        const result = ApplyAdministrationConfigurationResponseSchema.parse({
          candidate: request.candidate,
          persisted,
          revision,
          reload,
          restartRequired,
        });

        let activePolicyRevision: string | null = null;
        let policyInspectionUnknown = false;
        if (policyAdmission) {
          try {
            activePolicyRevision = policyDigest(
              await readAdmittedPolicyDocumentOffMain(
                dataRoot,
                runtimeConfig.current().openKitConfig.policy?.mediation
              )
            );
          } catch {
            policyInspectionUnknown = true;
          }
        }
        const expectedPolicyRevision =
          'policyProposal' in prepared ? policyDigest(prepared.policyProposal.proposed) : null;
        const policyWriteOutcome = policyAdmission
          ? PolicyWriteOutcomeV1Schema.parse({
              candidate: {
                artifactId: request.candidate.artifactId,
                version: request.candidate.artifactVersion,
                digest: request.candidate.contentDigest,
              },
              decider: { kind: 'human', id: actor.userId },
              decidedAt: new Date().toISOString(),
              approval: policyAdmission.approval,
              validation: 'valid',
              persistedRevision: persisted ? expectedPolicyRevision : null,
              activeRevision: activePolicyRevision,
              outcome: policyInspectionUnknown
                ? 'unknown'
                : persisted && activePolicyRevision === expectedPolicyRevision
                  ? 'active'
                  : persisted
                    ? 'persisted'
                    : 'failed',
            })
          : undefined;

        const { artifactId: outcomeArtifactId } = await keepConfigurationOutcome(settling, {
          actor: actorRef,
          authentication,
          requestId: request.requestId,
          threadId,
          title: 'Configuration candidate and outcome',
          body: JSON.stringify(result),
        });

        const auditOutcome = policyWriteOutcome
          ? policyWriteOutcome.outcome === 'unknown'
            ? ('unknown' as const)
            : policyWriteOutcome.outcome === 'active'
              ? ('succeeded' as const)
              : ('failed' as const)
          : persisted && reload === 'applied'
            ? ('succeeded' as const)
            : ('failed' as const);

        await finishConfigApplyOffMain(dataRoot, {
          caller: caller,
          sender,
          startAuditEventId,
          requestId: request.requestId,
          scope,
          semanticInput,
          outcomeArtifactId,
          action,
          resource,
          outcome: auditOutcome,
          summary: `Candidate ${request.candidate.contentDigest}; base ${body.expectedRevision}; persisted ${persisted}; reload ${reload}; restart required ${restartRequired}.`,
          ...(permissionDecisionId ? { permissionDecisionId } : {}),
          ...(policyWriteOutcome ? { policyWriteOutcome } : {}),
        });
        if (refusal !== null) throw refusal;

        await withAdmittedPolicySnapshot(admission, () => requireHome(threadId, turnId));
        return result;
      }
    );
  } catch (error) {
    if (error instanceof OperationError) throw error;
    if (error instanceof RuntimeConfigFileServiceError) {
      throw new OperationError(error.code, error.message, error.status, { cause: error });
    }
    throw error;
  } finally {
    endPolicyWrite?.();
  }
}
