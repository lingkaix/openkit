import {
  isProtectedNativeEnvironmentName,
  type NativeEnvironmentRecordSchema,
  NativeEnvironmentValuesSchema,
} from '@openkit/worker-protocol';
import type { z } from 'zod';

type NativeEnvironmentRecord = z.output<typeof NativeEnvironmentRecordSchema>;

import type { AgentManifest } from '../agents/manifest.js';
import { TurnStartValidationError } from '../operation-error.js';
import { commandInputHash } from '../storage/control-store-input.js';
import type { CoreDb } from '../storage/db.js';
import {
  type ReadWorkerImageEnvironmentResult,
  readWorkerImageEnvironmentOffMain,
} from '../storage/nanohost-desired-objects-storage-ops.js';
import type { AdmittedNanoHostTransportStorage } from '../storage/nanohost-transport-owner.js';
import { materializeRuntimeImage } from '../worker-environments/worker-environment-preparation.js';
import { DeterministicAgentPreparationError } from './agent-preparation-error.js';

export type NanoHostEnvironmentRead = AdmittedNanoHostTransportStorage['owner']['readSnapshot'];

export async function readImageEnvironment(
  coreDb: Pick<CoreDb, 'dataRoot'> | undefined,
  manifest: AgentManifest,
  mode: 'defaults' | 'audience',
  read?: NanoHostEnvironmentRead
): Promise<{
  readonly defaults: NativeEnvironmentRecord;
  readonly rows: ReadWorkerImageEnvironmentResult['rows'];
}> {
  const image = materializeRuntimeImage(manifest.runtime.image);
  const imageDigest =
    image.kind === 'reference' && /^sha256:[0-9a-f]{64}$/.test(image.ref) ? image.ref : null;
  const input = { imageDigest, inputDigest: commandInputHash(image), mode } as const;
  let value: ReadWorkerImageEnvironmentResult;
  if (read) {
    const result = await read('nanohost.image-environment', [input]);
    if (result?.state !== 'ready') {
      throw new TurnStartValidationError(
        'operation_storage_unavailable',
        'NanoHost environment storage is unavailable.',
        503
      );
    }
    value = result.value as ReadWorkerImageEnvironmentResult;
  } else if (coreDb) {
    try {
      value = await readWorkerImageEnvironmentOffMain(coreDb.dataRoot, input);
    } catch (error) {
      throw new TurnStartValidationError(
        'operation_storage_unavailable',
        'NanoHost environment storage is unavailable.',
        503,
        { cause: error }
      );
    }
  } else {
    throw new TurnStartValidationError(
      'operation_storage_unavailable',
      'NanoHost environment storage is unavailable.',
      503
    );
  }
  if (!value.defaults) {
    throw new TurnStartValidationError(
      'worker_environment_preparation_required',
      `Agent "${manifest.id}" requires Worker environment preparation and activation before starting work; verified image defaults are unavailable.`,
      409
    );
  }
  return { defaults: value.defaults, rows: value.rows };
}

/**
 * Resolves only exact confirmed image evidence before compatibility or lease admission.
 *
 * @throws TurnStartValidationError when the owner is unavailable or the image requires activation.
 * @throws DeterministicAgentPreparationError when authored settings conflict with protected or credential names, or the resolved map exceeds its bounds.
 */
export function resolvePublicNativeEnvironment(
  manifest: AgentManifest,
  defaults: NativeEnvironmentRecord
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
