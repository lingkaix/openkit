import {
  isProtectedNativeEnvironmentName,
  NativeEnvironmentValuesSchema,
} from '@openkit/worker-protocol';
import type { AgentManifest } from '../agents/manifest.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { CoreDb } from '../storage/db.js';
import type { AdmittedNanoHostTransportStorage } from '../storage/nanohost-transport-owner.js';
import { materializeRuntimeImage } from '../worker-environments/worker-environment-preparation.js';
import { DeterministicAgentPreparationError } from './agent-preparation-error.js';
import { commandInputHash } from './idempotent-command.js';
import { TurnStartValidationError } from './orchestrator.js';
import type { readAdmittedWorkerImageEnvironment } from './worker-image-settlements-records.js';

export type NanoHostEnvironmentRead = AdmittedNanoHostTransportStorage['owner']['readSnapshot'];

export async function readImageEnvironment(
  coreDb: CoreDb | undefined,
  manifest: AgentManifest,
  mode: 'defaults' | 'audience',
  read?: NanoHostEnvironmentRead
) {
  const image = materializeRuntimeImage(manifest.runtime.image);
  const imageDigest =
    image.kind === 'reference' && /^sha256:[0-9a-f]{64}$/.test(image.ref) ? image.ref : null;
  const params = [{ imageDigest, inputDigest: commandInputHash(image), mode }] as const;
  const result = read
    ? await read('nanohost.image-environment', params)
    : coreDb
      ? await getControlStoreWorkerClient().readNanoHostSnapshot(
          coreDb.dataRoot,
          'nanohost.image-environment',
          params
        )
      : undefined;
  if (result?.state !== 'ready')
    throw new TurnStartValidationError(
      'operation_storage_unavailable',
      'NanoHost environment storage is unavailable.',
      503
    );
  if (!result.value.defaults)
    throw new TurnStartValidationError(
      'worker_environment_preparation_required',
      `Agent "${manifest.id}" requires Worker environment preparation and activation before starting work; verified image defaults are unavailable.`,
      409
    );
  return { defaults: result.value.defaults, rows: result.value.rows };
}

/**
 * Resolves only exact confirmed image evidence before compatibility or lease admission.
 *
 * @throws TurnStartValidationError when the owner is unavailable or the image requires activation.
 * @throws DeterministicAgentPreparationError when authored settings conflict with protected or credential names, or the resolved map exceeds its bounds.
 */
export function resolvePublicNativeEnvironment(
  manifest: AgentManifest,
  defaults: NonNullable<ReturnType<typeof readAdmittedWorkerImageEnvironment>>
) {
  const protectedName = (name: string) =>
    isProtectedNativeEnvironmentName(name, manifest.runtime.adapter);
  const values = new Map(Object.entries(defaults.values).filter(([name]) => !protectedName(name)));
  const credentialNames = new Set(
    (manifest.sandbox?.credentialDeclarations ?? []).flatMap((declaration) =>
      declaration.visibility === 'runtime-env' && declaration.targetEnvVarName
        ? [declaration.targetEnvVarName]
        : []
    )
  );
  for (const [name, value] of Object.entries(manifest.runtime.environment ?? {})) {
    if (protectedName(name) || credentialNames.has(name))
      throw new DeterministicAgentPreparationError('Native environment authority conflict.');
    if (value === null) values.delete(name);
    else values.set(name, value);
  }
  if ([...values.keys()].some((name) => credentialNames.has(name)))
    throw new DeterministicAgentPreparationError('Native environment credential collision.');
  const resolvedValues = NativeEnvironmentValuesSchema.safeParse(Object.fromEntries(values));
  if (!resolvedValues.success) {
    throw new DeterministicAgentPreparationError('The native environment could not be prepared.');
  }
  return {
    imageDigest: defaults.imageDigest,
    defaultsDigest: defaults.defaultsDigest,
    values: resolvedValues.data,
  };
}
