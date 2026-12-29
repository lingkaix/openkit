import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  AgentNativeEnvironmentResponseSchema,
  UpdateAgentNativeEnvironmentRequestSchema,
} from '@openkit/app-api-schemas';
import { AgentConfigV2Schema } from '@openkit/config-schema';
import { canonicalJsonText } from '@openkit/protocol';
import {
  canonicalNativeEnvironment,
  isProtectedNativeEnvironmentName,
  NativeEnvironmentRecordSchema,
} from '@openkit/worker-protocol';
import { applyEdits, modify, type ParseError, parse } from 'jsonc-parser';
import { AuthoredAgentConfigSchema } from '../agents/manifest.js';
import type { Actor } from '../auth/identity.js';
import { mayUseThread } from '../history/thread-access.js';
import { getThreadAudience, workspaceHistory } from '../history/work-history.js';
import { readWorkerImageEnvironmentOffMain } from '../hosts/nanohost-desired-objects-storage-ops.js';
import { pageBytesContainCredentialPattern } from '../knowledge/credential-review.js';
import { OperationError } from '../operation-error.js';
import {
  authorizedWorkspaceSet,
  DeploymentAdminRequiredError,
  requireCurrentDeploymentAdmin,
} from '../policy/operation-authorizer.js';
import { toStoragePolicyActor } from '../policy/policy-storage.js';
import { resolveNativeEnvironment } from '../runtime/native-environment.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from '../storage/storage-caller.js';
import { StorageOperationRefusalError } from '../storage/storage-operation-refusal.js';
import { coreTarget } from '../storage/workspace-target.js';
import { configStorageOperations } from '../storage-operations/config.js';
import { materializeRuntimeImage } from '../worker-environments/worker-environment-preparation.js';
import { isActiveS2ConfigRoot } from './boot-config.js';
import type { CoreMode } from './mode.js';
import type { RuntimeConfigManager } from './runtime-config.js';
import {
  type AsyncRuntimeConfigFileService,
  RuntimeConfigFileServiceError,
} from './runtime-config-files.js';

const IMAGE_DIGEST = /^sha256:[0-9a-f]{64}$/;
const AGENT_FILE_ID_RE = /^agents\/([A-Za-z0-9][A-Za-z0-9._-]*)\.agent\.jsonc$/;

/** Administrator read and write of the Agent file environment that the next Worker start uses. */
export function createAgentNativeEnvironmentService(input: {
  readonly dataRoot: string;
  readonly mode?: CoreMode | undefined;
  readonly manager: RuntimeConfigManager;
  readonly filesForActor: (actor: Actor) => AsyncRuntimeConfigFileService;
}) {
  const requireAdmin = (actor: Actor) => {
    try {
      requireCurrentDeploymentAdmin({ dataRoot: input.dataRoot }, actor);
    } catch (error) {
      if (error instanceof DeploymentAdminRequiredError)
        throw new OperationError(
          'deployment_admin_required',
          'Current deployment administrator authority is required.',
          403,
          { cause: error }
        );
      throw error;
    }
  };

  const readAgent = async (actor: Actor, fileId: string) => {
    requireAdmin(actor);
    if (isActiveS2ConfigRoot(input.dataRoot, input.manager.hasActiveS2Config())) {
      const match = AGENT_FILE_ID_RE.exec(fileId);
      if (!match?.[1])
        throw new RuntimeConfigFileServiceError(
          'invalid_request',
          'An Agent configuration is required.',
          400
        );
      const agentId = match[1];
      const key = {
        scopeKind: 'server' as const,
        ownerId: 'server',
        kind: 'agent' as const,
        instanceId: agentId,
      };
      const read = await getCoreStorageClient(input.dataRoot).read(
        coreTarget(input.dataRoot),
        configStorageOperations.ops.readHeadOrRevisionWithGenerationCore,
        { key }
      );
      if (!read.selected || read.selected.removed || read.selected.document === null)
        throw new RuntimeConfigFileServiceError(
          'config_file_not_found',
          `${fileId} was not found.`,
          404
        );
      const parsedV2 = AgentConfigV2Schema.safeParse(read.selected.document);
      if (!parsedV2.success)
        throw new RuntimeConfigFileServiceError(
          'invalid_request',
          'Agent configuration is invalid.',
          400
        );
      const parsed = AuthoredAgentConfigSchema.safeParse({ ...parsedV2.data, schemaVersion: 1 });
      if (!parsed.success)
        throw new RuntimeConfigFileServiceError(
          'invalid_request',
          'Agent configuration is invalid.',
          400
        );
      if (!read.readSet)
        throw new RuntimeConfigFileServiceError(
          'config_read_set_required',
          'Agent configuration readSet is unavailable.',
          409
        );
      return {
        source: {
          file: { id: fileId, kind: 'agent' as const, revision: read.selected.revisionId },
          content: JSON.stringify(parsedV2.data, null, 2),
        },
        manifest: parsed.data,
        s2: { key, document: parsedV2.data, readSet: read.readSet },
      };
    }
    const source = await input.filesForActor(actor).readFile(fileId);
    if (source.file.kind !== 'agent')
      throw new RuntimeConfigFileServiceError(
        'invalid_request',
        'An Agent configuration is required.',
        400
      );
    if (!source.file.revision)
      throw new RuntimeConfigFileServiceError(
        'invalid_request',
        'Agent configuration has no revision.',
        400
      );
    const errors: ParseError[] = [];
    const json = parse(source.content, errors);
    if (errors.length)
      throw new RuntimeConfigFileServiceError(
        'invalid_request',
        'Agent configuration is invalid.',
        400
      );
    const parsed = AuthoredAgentConfigSchema.safeParse(json);
    if (!parsed.success)
      throw new RuntimeConfigFileServiceError(
        'invalid_request',
        'Agent configuration is invalid.',
        400
      );
    return { source, manifest: parsed.data, s2: null };
  };

  const readImage = async (
    manifest: ReturnType<typeof AuthoredAgentConfigSchema.parse>,
    mode: 'defaults' | 'audience'
  ) => {
    const image = manifest.runtime.image;
    const pinnedDigest =
      image.kind === 'reference' && IMAGE_DIGEST.test(image.ref) ? image.ref : null;
    const result = await readWorkerImageEnvironmentOffMain(input.dataRoot, {
      imageDigest: pinnedDigest,
      inputDigest: commandInputHash(materializeRuntimeImage(image)),
      mode,
    }).catch(() => null);
    if (!result?.defaults)
      throw new OperationError(
        'runtime_unavailable',
        'Worker image environment must be prepared and activated before this Agent environment can be shown.',
        503
      );
    return { defaults: result.defaults, rows: result.rows };
  };

  const view = async (actor: Actor, fileId: string) => {
    const { source, manifest, s2 } = await readAgent(actor, fileId);
    const { defaults, rows } = await readImage(manifest, 'audience');
    const current = await readAgent(actor, fileId);
    if (
      current.source.file.revision !== source.file.revision ||
      !isDeepStrictEqual(current.s2?.readSet, s2?.readSet)
    )
      throw new RuntimeConfigFileServiceError(
        'revision_conflict',
        'Agent configuration changed.',
        409
      );
    const desired = resolveNativeEnvironment(manifest, defaults);
    const snapshot = input.manager.current();
    const reloaded = snapshot.agentManifests.find((agent) => agent.id === manifest.id);
    const visibleWorkspaces = new Set(
      authorizedWorkspaceSet({ dataRoot: input.dataRoot }, actor, {
        mutating: false,
        policyOperation: 'workspace.read',
      })
    );
    const applied = [];
    for (const row of rows) {
      if (!visibleWorkspaces.has(row.workspaceId)) continue;
      const audience = await getThreadAudience(
        workspaceHistory(input.dataRoot, row.workspaceId, CORE_CALLER),
        row.threadId
      ).catch(() => null);
      if (
        !audience ||
        !mayUseThread(
          { dataRoot: input.dataRoot, runtimeConfig: input.manager },
          { kind: 'public', actor },
          row.workspaceId,
          audience
        )
      )
        continue;
      let record: unknown;
      try {
        record = JSON.parse(row.environment) as unknown;
      } catch {
        continue;
      }
      const environment = NativeEnvironmentRecordSchema.safeParse(record);
      if (!environment.success) continue;
      if (
        record &&
        typeof record === 'object' &&
        'agentId' in record &&
        record.agentId !== manifest.id
      )
        continue;
      // An ended Worker whose cleanup is proved is not a live binding. The handle stays for the next conversation.
      // harness_residency drops a disposed participant, so that end shows as a missing participant.
      if (
        (row.participantState === null || row.participantState === 'disposed') &&
        row.cleanupState === 'clean' &&
        row.sandboxState === 'stopped' &&
        row.sandboxCleanupState === 'clean'
      )
        continue;
      const state =
        row.participantState !== 'claimed' ||
        row.cleanupState !== 'clean' ||
        row.harnessState !== 'ready' ||
        row.sandboxState !== 'open' ||
        row.targetReady !== 1 ||
        !row.originEpoch ||
        row.physicalEpoch !== row.originEpoch
          ? ('unknown' as const)
          : row.applied === 1
            ? ('acknowledged' as const)
            : ('pending' as const);
      applied.push({
        workspaceId: row.workspaceId,
        threadId: row.threadId,
        state,
        environment: state === 'acknowledged' ? environment.data : null,
        matchesDesired:
          state === 'acknowledged' &&
          environment.data.imageDigest === desired.imageDigest &&
          environment.data.defaultsDigest === desired.defaultsDigest &&
          canonicalNativeEnvironment(environment.data.values) ===
            canonicalNativeEnvironment(desired.values),
      });
    }
    return AgentNativeEnvironmentResponseSchema.parse({
      agentId: manifest.id,
      fileId,
      persistedRevision: source.file.revision,
      ...(s2 ? { readSet: s2.readSet } : {}),
      defaults: defaults.values,
      overrides: manifest.runtime.environment ?? {},
      managedNames: Object.keys(defaults.values)
        .filter((name) => isProtectedNativeEnvironmentName(name, manifest.runtime.adapter))
        .sort(),
      desired,
      reload: {
        matchesDesired:
          !!reloaded &&
          canonicalJsonText(reloaded.runtime.image) === canonicalJsonText(manifest.runtime.image) &&
          canonicalNativeEnvironment(reloaded.runtime.environment ?? {}) ===
            canonicalNativeEnvironment(manifest.runtime.environment ?? {}),
        snapshotVersion: snapshot.version,
      },
      applied,
      sharedAgentImpact: 'All later Turns using this Agent.',
    });
  };

  return {
    view,
    async update(actor: Actor, unsafeRequest: unknown) {
      const parsedRequest = UpdateAgentNativeEnvironmentRequestSchema.safeParse(unsafeRequest);
      if (!parsedRequest.success)
        throw new RuntimeConfigFileServiceError(
          'invalid_request',
          'Agent environment update is invalid.',
          400
        );
      const request = parsedRequest.data;
      const { source, manifest, s2 } = await readAgent(actor, request.fileId);
      if (s2 && !request.readSet)
        throw new RuntimeConfigFileServiceError(
          'config_read_set_required',
          'A reviewed readSet is required. Read the current Agent environment and approve the change again.',
          409
        );
      if (s2 && request.readSet && request.readSet.expectedRevision !== request.expectedRevision)
        throw new RuntimeConfigFileServiceError(
          'revision_conflict',
          'Agent configuration readSet does not match expectedRevision. Read the current Agent environment and approve the change again.',
          409
        );
      const { defaults } = await readImage(manifest, 'defaults');
      const desired = resolveNativeEnvironment(manifest, defaults);
      if (
        (!s2 && source.file.revision !== request.expectedRevision) ||
        desired.imageDigest !== request.imageDigest ||
        desired.defaultsDigest !== request.defaultsDigest
      )
        throw new RuntimeConfigFileServiceError(
          'revision_conflict',
          'Agent configuration or image evidence changed.',
          409
        );
      for (const [name, value] of Object.entries(request.environment)) {
        if (isProtectedNativeEnvironmentName(name, manifest.runtime.adapter))
          throw new RuntimeConfigFileServiceError(
            'invalid_request',
            `The Agent sets the environment name ${name}, which OpenKit manages.`,
            400
          );
        if (typeof value === 'string' && pageBytesContainCredentialPattern(value))
          throw new RuntimeConfigFileServiceError(
            'review_required',
            `The environment name ${name} contains a credential in plain text.`,
            409
          );
      }
      const next = AuthoredAgentConfigSchema.safeParse({
        ...manifest,
        runtime: { ...manifest.runtime, environment: request.environment },
      });
      if (!next.success)
        throw new RuntimeConfigFileServiceError(
          'invalid_request',
          'Agent environment update is invalid.',
          400
        );
      resolveNativeEnvironment(next.data, defaults);
      requireAdmin(actor);
      if (s2) {
        const reviewedReadSet = request.readSet;
        if (!reviewedReadSet)
          throw new RuntimeConfigFileServiceError(
            'config_read_set_required',
            'A reviewed readSet is required. Read the current Agent environment and approve the change again.',
            409
          );
        const nextV2 = AgentConfigV2Schema.safeParse({
          ...s2.document,
          runtime: { ...s2.document.runtime, environment: request.environment },
        });
        if (!nextV2.success)
          throw new RuntimeConfigFileServiceError(
            'invalid_request',
            'Agent environment update is invalid.',
            400
          );
        const applied = await getCoreStorageClient(input.dataRoot)
          .write(coreTarget(input.dataRoot), configStorageOperations.ops.applyTextCore, {
            key: s2.key,
            expectedRevisionId: reviewedReadSet.expectedRevision,
            targetGeneration: reviewedReadSet.targetGeneration,
            expectedReadSet: reviewedReadSet,
            text: JSON.stringify(nextV2.data),
            remove: false,
            rollbackSourceRevisionId: null,
            approvedCandidateId: null,
            requestId: randomUUID(),
            reason: `Update native environment for Agent ${manifest.id}`,
            actor: toStoragePolicyActor(actor),
            actorRef: { kind: 'user', id: actor.userId },
            caller: {
              kind: 'user',
              userId: actor.userId,
              isDeploymentAdministrator: true,
              closed: EMPTY_CLOSED_THREADS,
            },
            serverMode: input.mode === 'server',
          })
          .catch((error: unknown) => {
            if (
              (error instanceof StorageOperationRefusalError && error.code === 'conflict') ||
              (error instanceof OperationError &&
                (error.code === 'conflict' || error.code === 'config_revision_conflict'))
            ) {
              throw new RuntimeConfigFileServiceError(
                'revision_conflict',
                'Agent configuration, installation generation, or dependencies changed. Read the current Agent environment and approve the change again.',
                409,
                { cause: error }
              );
            }
            if (error instanceof StorageOperationRefusalError) {
              throw new OperationError(error.code, error.message, error.status, { cause: error });
            }
            throw error;
          });
        input.manager.publishCommittedConfigRevision(
          s2.key,
          applied.value.revision.document,
          false,
          {
            revisionId: applied.value.revision.revisionId,
            documentDigest: applied.value.revision.documentDigest,
          }
        );
        return view(actor, request.fileId);
      }
      const content = applyEdits(
        source.content,
        modify(source.content, ['runtime', 'environment'], request.environment, {
          formattingOptions: { insertSpaces: true, tabSize: 2 },
        })
      );
      await input.filesForActor(actor).updateFile({
        id: request.fileId,
        kind: 'agent',
        expectedRevision: request.expectedRevision,
        content,
      });
      await input.manager.reload({ mode: 'safe', dryRun: false });
      return view(actor, request.fileId);
    },
  };
}
