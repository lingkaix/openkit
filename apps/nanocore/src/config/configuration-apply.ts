import { Readable } from 'node:stream';
import {
  type ApplyAdministrationConfigurationRequest,
  ApplyAdministrationConfigurationRequestSchema,
  type ApplyAdministrationConfigurationResponse,
  ApplyAdministrationConfigurationResponseSchema,
  ConfigurationCandidateArtifactSchema,
} from '@openkit/app-api-schemas';
import { PolicyWriteOutcomeV1Schema } from '@openkit/protocol';
import { policyDigest, sha256Hex } from '@openkit/protocol/digest';
import {
  importArtifact,
  openArtifactContent,
  readArtifact,
  withUploadedFile,
} from '../artifacts.js';
import { auditAuthenticationFromActor } from '../auth/audit-attribution.js';
import {
  DeploymentAdminRequiredError,
  requireAdministratorOperation,
} from '../auth/operation-authorizer.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { CoreServices } from '../composition/core-module.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import { workspaceAuthority } from '../operation-admission.js';
import { type AdmittedOperationContext, publicOperationActor } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { readAdmittedPolicyDocumentOffMain } from '../policy/admitted-document.js';
import { recordPolicyWriteDecision } from '../policy/configuration.js';
import {
  checkConfigApplyReceiptOffMain,
  finishConfigApplyOffMain,
  recordConfigApplyStartOffMain,
} from '../policy/policy-storage.js';
import {
  getThread,
  getThreadAudience,
  getTurnMetadata,
  workspaceHistory,
} from '../runtime/work-history.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { prepareConfigurationCandidate } from './configuration-candidate.js';
import {
  RuntimeConfigFileService,
  RuntimeConfigFileServiceError,
  runtimeConfigCandidateRequiresRestart,
} from './runtime-config-files.js';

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

/**
 * Applies one immutable, human-confirmed private configuration candidate off Main.
 *
 * Reads the stored candidate via the Artifact owner's public read, re-validates it against the
 * current configuration via `prepareConfigurationCandidate`, fences interrupted writes on Core,
 * writes through `RuntimeConfigFileService.updateFile`, reloads `RuntimeConfigManager`, persists
 * the immutable outcome Artifact, and settles the Core receipt + Audit atomically.
 */
export async function applyAdministrationConfiguration(
  services: Pick<CoreServices, 'admission' | 'dataRoot' | 'fileAdmission' | 'runtimeConfig'>,
  unsafeRequest: ApplyAdministrationConfigurationRequest,
  context: AdmittedOperationContext
): Promise<ApplyAdministrationConfigurationResponse> {
  const { admission, dataRoot, fileAdmission, runtimeConfig } = services;
  const actor = publicOperationActor(context);
  if (context.scope.kind !== 'workspace') {
    fail('configuration_target_not_found');
  }
  const workspaceId = context.scope.workspaceId;
  const request = ApplyAdministrationConfigurationRequestSchema.parse(unsafeRequest);
  const history = {
    ...workspaceHistory(dataRoot, workspaceId, context.caller),
    ...(context.signal ? { signal: context.signal } : {}),
  };
  const coreHistory = {
    ...workspaceHistory(dataRoot, workspaceId, CORE_CALLER),
    ...(context.signal ? { signal: context.signal } : {}),
  };
  const authentication = context.authentication ?? auditAuthenticationFromActor(actor);
  const sender = {
    actor: context.actorRef,
    ...(authentication ? { authentication } : {}),
  };

  const files = new RuntimeConfigFileService({
    actor: context.actorRef,
    dataRoot,
    workspaceIds: [],
    userId: actor.userId,
    runtimeConfigManager: runtimeConfig,
    readRuntimeConfigStatus: () => runtimeConfig.status(),
  });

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

  try {
    return await withWorkerWorkspaceMembership(
      { dataRoot },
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
        if (body.targetFamily === 'agent') {
          fail('configuration_failure_unproved');
        }

        const scope = { actorId: actor.userId, workspaceId };
        const semanticInput: Record<string, unknown> = {
          request,
          actor: context.actorRef,
        };

        const check = await checkConfigApplyReceiptOffMain(dataRoot, {
          caller: context.caller,
          requestId: request.requestId,
          scope,
          semanticInput,
          signal: context.signal,
        });
        if (check.status === 'hit') {
          const replayed = await readReplayOutcome(check.outcomeArtifactId);
          await requireHome(threadId, turnId);
          return replayed;
        }

        const candidateOwner = {
          dataRoot,
          actor,
          files,
          runtimeConfig: () => runtimeConfig.current(),
        };
        const prepared = await prepareConfigurationCandidate(candidateOwner, body);
        if (
          JSON.stringify(prepared.after) !== JSON.stringify(body.after) ||
          prepared.restartRequired !== body.restartRequired
        ) {
          fail('configuration_candidate_conflict');
        }
        if (
          body.targetFamily === 'policy' &&
          'before' in prepared &&
          JSON.stringify(prepared.before) !== JSON.stringify(body.before)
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
        }

        await requireHome(threadId, turnId);
        const currentPrepared = await prepareConfigurationCandidate(candidateOwner, body);
        if (JSON.stringify(currentPrepared.after) !== JSON.stringify(prepared.after)) {
          fail('configuration_candidate_conflict');
        }

        const resource = `${body.targetFamily}:${body.targetId}`;
        await recordConfigApplyStartOffMain(dataRoot, {
          caller: context.caller,
          sender,
          requestId: request.requestId,
          scope,
          semanticInput,
          resource,
          summary: `Request ${request.requestId} admitted candidate ${request.candidate.contentDigest}.`,
          signal: context.signal,
        });

        let persisted = false;
        let revision: string | null = null;
        let reload: ApplyAdministrationConfigurationResponse['reload'] = 'not-attempted';
        let restartRequired = body.restartRequired;
        try {
          requireAdmin();
          const written = await files.updateFile(
            {
              id: prepared.current.read.file.id,
              kind: body.targetFamily === 'policy' ? 'server' : body.targetFamily,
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
            fail('configuration_recovery_required', error);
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

        const outcomeBytes = Buffer.from(JSON.stringify(result), 'utf8');
        const outcomeDigest = `sha256:${sha256Hex(outcomeBytes)}`;
        const { artifactId: outcomeArtifactId } = await withUploadedFile(
          {
            dataRoot,
            workspaceId,
            admission: fileAdmission,
            source: Readable.from([outcomeBytes]),
            byteLength: outcomeBytes.byteLength,
            contentDigest: outcomeDigest,
            signal: context.signal,
          },
          (payloadPath) =>
            importArtifact(history, {
              actor: context.actorRef,
              requestId: request.requestId,
              title: 'Configuration candidate and outcome',
              mediaType: 'application/json',
              byteLength: outcomeBytes.byteLength,
              contentDigest: outcomeDigest,
              payloadPath,
            })
        );

        const action =
          body.targetFamily === 'policy'
            ? ('policy.write' as const)
            : ('administration.configuration.apply' as const);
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
          caller: context.caller,
          sender,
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
          signal: context.signal,
        });

        await requireHome(threadId, turnId);
        return result;
      }
    );
  } catch (error) {
    if (error instanceof OperationError) throw error;
    if (error instanceof RuntimeConfigFileServiceError) {
      throw new OperationError(error.code, error.message, error.status, { cause: error });
    }
    throw error;
  }
}
