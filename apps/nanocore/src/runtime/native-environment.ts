import {
  isProtectedNativeEnvironmentName,
  NativeEnvironmentValuesSchema,
} from '@openkit/worker-protocol';
import type { AgentManifest } from '../agents/manifest.js';
import { OperationError } from '../operation-error.js';
import type { ReadWorkerImageEnvironmentResult } from '../storage/nanohost-desired-objects-storage-ops.js';

/** The environment of one Worker image as its Host reported it. */
export type ImageEnvironment = NonNullable<ReadWorkerImageEnvironmentResult['defaults']>;

const conflict = (message: string) =>
  new OperationError('worker-environment-conflict', message, 409);

/**
 * The environment that a Worker of this Agent gets: what the image brings along, changed by what the
 * Agent file says, where null takes a name away. Names that OpenKit manages never come from the image
 * or the file, and a name that carries a stored secret has no second value.
 */
export function resolveNativeEnvironment(
  manifest: Pick<AgentManifest, 'runtime' | 'sandbox'>,
  image: ImageEnvironment
): ImageEnvironment {
  const { adapter, environment = {} } = manifest.runtime;
  const isManaged = (name: string) => isProtectedNativeEnvironmentName(name, adapter);
  const values = new Map(Object.entries(image.values).filter(([name]) => !isManaged(name)));
  for (const [name, value] of Object.entries(environment)) {
    if (isManaged(name))
      throw conflict(`The Agent sets the environment name ${name}, which OpenKit manages.`);
    if (value === null) values.delete(name);
    else values.set(name, value);
  }
  for (const declaration of manifest.sandbox?.credentialDeclarations ?? [])
    if (declaration.visibility === 'runtime-env') {
      const name = declaration.targetEnvVarName;
      if (values.has(name) || name in environment)
        throw conflict(`The environment name ${name} has a value and also names a stored secret.`);
    }
  const parsed = NativeEnvironmentValuesSchema.safeParse(Object.fromEntries(values));
  if (!parsed.success) throw conflict('The environment of this Agent is too large.');
  return { ...image, values: parsed.data };
}
