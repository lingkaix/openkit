import { isDeepStrictEqual } from 'node:util';
import type {
  AgentNativeEnvironmentResponse,
  RUNTIME_CONFIG_OPERATION_DEFINITIONS,
} from '@openkit/app-api-schemas';
import { parse } from 'jsonc-parser';
import type { Actor } from '../auth/identity.js';
import { INVALID_NATIVE_TLS_PAIR, LISTENER_TLS_PLAN_PATH } from '../native-listener-tls.js';
import { type FamilyImplementations, publicOperationActor } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import type { RuntimeConfigManager } from './runtime-config.js';
import {
  type RuntimeConfigFileService,
  RuntimeConfigFileServiceError,
} from './runtime-config-files.js';

/** Optional off-Main Agent native-environment administrator seam. */
export interface AgentNativeEnvironmentAdminService {
  readonly view: (actor: Actor, fileId: string) => Promise<AgentNativeEnvironmentResponse>;
  readonly update: (actor: Actor, request: unknown) => Promise<AgentNativeEnvironmentResponse>;
}

/** Existing configuration owners; authority and request cancellation come from admitted context. */
interface RuntimeConfigOperationServices {
  readonly filesForActor: (actor: Actor) => RuntimeConfigFileService;
  readonly manager: RuntimeConfigManager;
  readonly nativeEnvironment?: AgentNativeEnvironmentAdminService | undefined;
  readonly onReloadApplied?: (() => void) | undefined;
}

/** Joins the configuration family without request parsing, transport framing or a second file lifecycle. */
export function createRuntimeConfigOperationImplementations(
  services?: RuntimeConfigOperationServices
) {
  const owner = () => {
    if (!services)
      throw new OperationError('runtime_unavailable', 'Runtime configuration is unavailable.', 503);
    return services;
  };
  const nativeEnvironment = () => {
    const service = owner().nativeEnvironment;
    if (!service)
      throw new OperationError(
        'runtime_unavailable',
        'Native environment administration is unavailable.',
        503
      );
    return service;
  };
  return {
    'runtime.agent-environment-read': (input, context) =>
      runConfigOperation(() =>
        nativeEnvironment().view(publicOperationActor(context), input.fileId)
      ),
    'runtime.agent-environment-update': (input, context) =>
      runConfigOperation(
        async () => await nativeEnvironment().update(publicOperationActor(context), input)
      ),
    'runtime.reload': async (input) => {
      const response = await owner().manager.reload(input);
      if (response.status === 'applied') owner().onReloadApplied?.();
      return response;
    },
    'runtime.file-list': (_input, context) =>
      runConfigOperation(() => owner().filesForActor(publicOperationActor(context)).listFiles()),
    'runtime.file-read': (input, context) =>
      runConfigOperation(() =>
        owner().filesForActor(publicOperationActor(context)).readFile(input.id)
      ),
    'runtime.file-create': (input, context) =>
      runConfigOperation(() => {
        const files = owner().filesForActor(publicOperationActor(context));
        if (input.kind === 'workspace' && input.content !== undefined)
          requireUnchangedResourcePolicy(undefined, input.content);
        return files.createFile(input);
      }),
    'runtime.file-update': (input, context) =>
      runConfigOperation(() => {
        const files = owner().filesForActor(publicOperationActor(context));
        if (input.kind === 'workspace' && input.content !== undefined)
          requireUnchangedResourcePolicy(files.readFile(input.id).content, input.content);
        return files.updateFile(input);
      }),
    'runtime.file-delete': (input, context) =>
      runConfigOperation(async () => {
        await owner().filesForActor(publicOperationActor(context)).deleteFile(input);
        return null;
      }),
    'runtime.schemas': (_input, context) =>
      runConfigOperation(() =>
        owner().filesForActor(publicOperationActor(context)).schemaCatalog()
      ),
    'runtime.validate': (input, context) =>
      runConfigOperation(async () => {
        const service = owner();
        const tls = await service.manager.checkListenerTlsCandidate().then(
          (entry) => ({ entry, invalid: false }) as const,
          () => ({ entry: undefined, invalid: true }) as const
        );
        const draft = service.filesForActor(publicOperationActor(context)).validate(input);
        if (tls.entry) {
          if (tls.entry.action === 'applied') draft.plan.applied.push(tls.entry);
          else draft.plan.requiresRestart.push(tls.entry);
        } else if (tls.invalid) {
          draft.valid = false;
          draft.diagnostics.push({
            fileId: 'server.jsonc',
            severity: 'error',
            code: 'runtime_config.listener_tls_invalid',
            message: INVALID_NATIVE_TLS_PAIR,
            source: 'server.jsonc',
            jsonPath: null,
            range: null,
          });
          draft.plan.applied = [];
          draft.plan.deferred = [];
          draft.plan.rejected.push({
            path: LISTENER_TLS_PLAN_PATH,
            category: 'rejected',
            action: 'rejected',
            summary: INVALID_NATIVE_TLS_PAIR,
          });
        }
        return draft;
      }),
  } satisfies FamilyImplementations<typeof RUNTIME_CONFIG_OPERATION_DEFINITIONS>;
}

/** Classifies file-owner refusals where they originate; unexpected failures reach the shared entry error boundary. */
async function runConfigOperation<T>(operation: () => T): Promise<Awaited<T>> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof RuntimeConfigFileServiceError)
      throw new OperationError(error.code, error.message, error.status, { cause: error });
    throw error;
  }
}

/** Reads the exact authored authority subtree without stripping unsupported configuration values. */
function authoredResourcePolicy(content: string | undefined): unknown {
  if (content === undefined) return undefined;
  const root: unknown = parse(content);
  if (!root || typeof root !== 'object') return undefined;
  const workspace: unknown = Reflect.get(root, 'workspace');
  return workspace && typeof workspace === 'object' ? Reflect.get(workspace, 'policy') : undefined;
}

/** Generic file editing cannot create, widen, revoke or remove resource authority without its confirmed request. */
function requireUnchangedResourcePolicy(previous: string | undefined, next: string): void {
  if (!isDeepStrictEqual(authoredResourcePolicy(previous), authoredResourcePolicy(next)))
    throw new OperationError(
      'resource_policy_confirmation_required',
      'Change Workspace resource Policy through its approved request and confirmation.',
      409
    );
}
