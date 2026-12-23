import {
  AgentNativeEnvironmentResponseSchema,
  UpdateAgentNativeEnvironmentRequestSchema,
} from '@openkit/app-api-schemas';
import { canonicalJsonText } from '@openkit/protocol';
import {
  canonicalNativeEnvironment,
  isProtectedNativeEnvironmentName,
  NativeEnvironmentRecordSchema,
} from '@openkit/worker-protocol';
import { applyEdits, modify, type ParseError, parse } from 'jsonc-parser';
import { AuthoredAgentConfigSchema } from '../agents/manifest.js';
import type { Actor } from '../auth/identity.js';
import {
  authorizedWorkspaceSet,
  DeploymentAdminRequiredError,
  requireCurrentDeploymentAdmin,
} from '../auth/operation-authorizer.js';
import { pageBytesContainCredentialPattern } from '../knowledge/credential-review.js';
import { OperationError } from '../operation-error.js';
import { resolveNativeEnvironment } from '../runtime/native-environment.js';
import { mayUseThread } from '../runtime/thread-access.js';
import { getThreadAudience, workspaceHistory } from '../runtime/work-history.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { readWorkerImageEnvironmentOffMain } from '../storage/nanohost-desired-objects-storage-ops.js';
import { materializeRuntimeImage } from '../worker-environments/worker-environment-preparation.js';
import type { RuntimeConfigManager } from './runtime-config.js';
import {
  type AsyncRuntimeConfigFileService,
  RuntimeConfigFileServiceError,
} from './runtime-config-files.js';

const IMAGE_DIGEST = /^sha256:[0-9a-f]{64}$/;

/** Administrator read and write of the Agent file environment that the next Worker start uses. */
export function createAgentNativeEnvironmentService(input: {
  readonly dataRoot: string;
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
    return { source, manifest: parsed.data };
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
    const { source, manifest } = await readAgent(actor, fileId);
    const { defaults, rows } = await readImage(manifest, 'audience');
    const current = await readAgent(actor, fileId);
    if (current.source.file.revision !== source.file.revision)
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
        workspaceHistory(input.dataRoot, row.workspaceId, {
          kind: 'user',
          userId: actor.userId,
          isDeploymentAdministrator: true,
        }),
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
      const { source, manifest } = await readAgent(actor, request.fileId);
      const { defaults } = await readImage(manifest, 'defaults');
      const desired = resolveNativeEnvironment(manifest, defaults);
      if (
        source.file.revision !== request.expectedRevision ||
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
      const content = applyEdits(
        source.content,
        modify(source.content, ['runtime', 'environment'], request.environment, {
          formattingOptions: { insertSpaces: true, tabSize: 2 },
        })
      );
      requireAdmin(actor);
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
