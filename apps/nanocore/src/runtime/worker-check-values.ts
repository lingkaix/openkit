import { createHash } from 'node:crypto';
import type { CoreServices } from '../composition/core-module.js';
import { OperationError } from '../operation-error.js';
import {
  type LoopbackDigests,
  readLoopbackDigestsOffMain,
  recordLoopbackDigestsOffMain,
} from '../storage/execution-turn-storage-ops.js';
import { allowsGrantUse } from '../vault/grant-use.js';
import { VaultBackendError, vaultSecretMaterialToString } from '../vault/vault-backend.js';
import {
  getVaultGrantOffMain,
  getVaultPlanSupplyOffMain,
  listVaultInjectionPlansOffMain,
} from '../vault/vault-storage.js';
import { createVaultUseAuditedBackend } from '../vault/vault-use-audited-backend.js';

/*
 * What the Host looks for in the files of a Worker before Core takes them: every credential that this
 * Worker got into its Sandbox. Core keeps no value. It keeps the digests of the two credentials that it
 * made for the Worker, and the Vault keeps which version of which secret the Worker got. From these
 * Core has the same values again after a restart.
 */

/** The Host reads no longer answer than this. */
const CHECK_VALUES_MAX_BYTES = 256 * 1024;

/** The credentials that one Worker got: secrets by their value, the two of Core by their digest. */
export interface WorkerCheckValues {
  readonly runtimeEnv: readonly string[];
  readonly loopbackDigests: LoopbackDigests;
}

/** The Worker of one attempt, by the package that it got. */
interface CheckedWorker {
  readonly workspaceId: string;
  readonly attemptId: string;
  readonly launchId: string;
  readonly packageSnapshotId: string;
}

const digestOf = (credential: string) => createHash('sha256').update(credential).digest('hex');

function checkValues(secrets: readonly string[], digests: LoopbackDigests): WorkerCheckValues {
  const values = { runtimeEnv: [...new Set(secrets)], loopbackDigests: digests };
  if (Buffer.byteLength(JSON.stringify(values)) > CHECK_VALUES_MAX_BYTES)
    throw new OperationError(
      'worker-secret-unavailable',
      'The secrets of this Agent are too long together. The Host could not look for them in the files of its Worker.',
      409
    );
  return values;
}

/**
 * Keeps what Core needs to have the credentials of one Worker again. Call it before the Worker gets
 * them, so that no Worker has a credential for which nobody can look.
 */
export async function keepWorkerCheckValues(
  dataRoot: string,
  { attemptId, packageSnapshotId }: Pick<CheckedWorker, 'attemptId' | 'packageSnapshotId'>,
  received: {
    readonly capabilityLoopbackCredential: string;
    readonly inferenceLoopbackCredential: string;
    readonly environment: Readonly<Record<string, string>>;
  }
): Promise<WorkerCheckValues> {
  const digests: LoopbackDigests = [
    digestOf(received.capabilityLoopbackCredential),
    digestOf(received.inferenceLoopbackCredential),
  ];
  const values = checkValues(Object.values(received.environment), digests);
  await recordLoopbackDigestsOffMain(dataRoot, { attemptId, packageSnapshotId, digests });
  return values;
}

type Reader = (worker: CheckedWorker, signal?: AbortSignal) => Promise<WorkerCheckValues | null>;

/**
 * Reads the same credentials again after the run that had them ended. The reader gives null when one of
 * them is gone for good, because its secret was revoked or its grant
 * ended. It throws while the Vault cannot
 * answer, and a later call can succeed.
 */
export function createWorkerCheckValueReader(
  services: Pick<CoreServices, 'dataRoot' | 'vault'>
): Reader {
  // Each read of the Vault leaves an Audit record, so Core does not ask again for what is gone.
  const gone = new Set<string>();
  return async (worker, signal) => {
    if (gone.has(worker.attemptId)) return null;
    const values = await restoreCheckValues(services, worker, signal);
    if (!values) gone.add(worker.attemptId);
    return values;
  };
}

const vaultClosed = (cause?: unknown) =>
  new OperationError(
    'recovery_required',
    'The Vault is not open, so Core cannot look for the secrets of the Worker in its files yet.',
    409,
    { cause }
  );

async function restoreCheckValues(
  { dataRoot, vault }: Pick<CoreServices, 'dataRoot' | 'vault'>,
  { workspaceId, attemptId, launchId, packageSnapshotId }: CheckedWorker,
  signal?: AbortSignal
): Promise<WorkerCheckValues | null> {
  const digests = await readLoopbackDigestsOffMain(
    dataRoot,
    { attemptId, packageSnapshotId },
    signal
  );
  if (!digests) return null;
  const plans = await listVaultInjectionPlansOffMain(dataRoot, { packageSnapshotId });
  const secrets: string[] = [];
  if (plans.length > 0 && vault.backend().health().state !== 'available') throw vaultClosed();
  for (const { planId, grantId, injectionVisibility } of plans) {
    if (injectionVisibility !== 'runtime-env') continue;
    const owner = { ownerScope: 'workspace', workspaceId } as const;
    const [grant, supply] = await Promise.all([
      getVaultGrantOffMain(dataRoot, owner, grantId),
      getVaultPlanSupplyOffMain(dataRoot, planId),
    ]);
    if (!grant || !supply) return null;
    // Core wrote the plan only after it checked the Agent, so that name needs no second look here.
    const agentId = grant.targetAgentId ?? '';
    const use = { agentId, launchId, injectionPath: 'runtime-env', capabilityId: null } as const;
    if (!allowsGrantUse(grant, use)) return null;
    try {
      const material = await createVaultUseAuditedBackend({
        backend: vault.backend(),
        db: { dataRoot, scope: 'workspace', workspaceId },
        ownerScope: 'workspace',
        workspaceId,
        resolvingPath: 'plan',
        grantId,
        planId,
        launchId,
      }).resolve({ referenceId: grant.vaultReferenceId, version: supply.materialVersion });
      secrets.push(vaultSecretMaterialToString(material));
    } catch (cause) {
      if (!(cause instanceof VaultBackendError)) throw cause;
      if (['reference-not-found', 'reference-revoked', 'version-expired'].includes(cause.code))
        return null;
      throw vaultClosed(cause);
    }
  }
  return checkValues(secrets, digests);
}
