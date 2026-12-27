import { createHash } from 'node:crypto';
import { responsibleUserIdForActor } from '@openkit/protocol';
import type { CoreServices } from '../composition/core-module.js';
import type { UncollectedWorker } from '../files/workspace-snapshot-chain.js';
import { OperationError } from '../operation-error.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { secretsForCredentialHelpers } from '../vault/credential-helper-use.js';
import { allowsGrantUse } from '../vault/grant-use.js';
import { VaultBackendError } from '../vault/vault-backend.js';
import {
  claimVaultValue,
  ensureLegacyWorkerHoldersBackfilledOffMain,
  VaultClaimError,
} from '../vault/vault-claim.js';
import type { VaultGrantRecord } from '../vault/vault-grants.js';
import {
  getVaultGrantOffMain,
  getVaultReferenceOffMain,
  grantedItemOwner,
  isGrantShareCurrentOffMain,
  listVaultGrantsOffMain,
  listWorkspaceWorkerUsesOffMain,
} from '../vault/vault-storage.js';
import { findAgentEnvironmentPackageSnapshotOffMain } from './aep-snapshot-store.js';
import {
  type LoopbackDigests,
  readLoopbackDigestsOffMain,
  readSandboxCaptureStateOffMain,
  recordLoopbackDigestsOffMain,
} from './execution-turn-storage-ops.js';

/*
 * What the Host looks for in the files of a Worker before Core takes them: every credential that this
 * Worker got into its Sandbox. Core keeps no value. It keeps the digests of the two credentials that it
 * made for the Worker, and the Vault keeps which version of which secret the Worker got. From these
 * Core has the same values again after a restart.
 *
 * A directory can still have the files of an earlier Worker that Core did not collect. The Host then
 * looks for the secrets of that Worker too. When Core can no longer read one of them, nothing from the
 * directory can be published, so no Worker starts there. The credentials that Core made for an earlier
 * Worker need no check, because they ended with it.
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
    /** The values of its stored secrets, in its environment or in files. */
    readonly secrets: readonly string[];
  },
  earlierSecrets: readonly string[]
): Promise<WorkerCheckValues> {
  const digests: LoopbackDigests = [
    digestOf(received.capabilityLoopbackCredential),
    digestOf(received.inferenceLoopbackCredential),
  ];
  const secrets = [...received.secrets, ...earlierSecrets];
  const values = checkValues(secrets, digests);
  await recordLoopbackDigestsOffMain(dataRoot, { attemptId, packageSnapshotId, digests });
  return values;
}

/**
 * Adds a value that this Worker gets while it works. Call it before the Worker gets the value.
 *
 * After a restart Core cannot have the replaced version again, so nothing of this Worker can be
 * published then.
 */
export const withNewSecret = (
  { runtimeEnv, loopbackDigests }: WorkerCheckValues,
  secret: string
): WorkerCheckValues => checkValues([...runtimeEnv, secret], loopbackDigests);

type Reader = (
  worker: CheckedWorker,
  earlier: readonly UncollectedWorker[],
  signal?: AbortSignal
) => Promise<WorkerCheckValues | null>;

/**
 * Reads the same credentials again after the run that had them ended, with the secrets of the earlier
 * Workers whose files are still in the directory. The reader gives null when one of them is gone for
 * good, because its secret was revoked or its grant ended. It throws while the Vault cannot answer, and
 * a later call can succeed.
 */
export function createWorkerCheckValueReader(
  services: Pick<CoreServices, 'dataRoot' | 'vault'>
): Reader {
  // Each read of the Vault leaves an Audit record, so Core does not ask again for what is gone.
  const gone = new Set<string>();
  return async (worker, earlier, signal) => {
    const { workspaceId, attemptId, packageSnapshotId } = worker;
    if (gone.has(attemptId)) return null;
    const attempt = { attemptId, packageSnapshotId };
    const digests = await readLoopbackDigestsOffMain(services.dataRoot, attempt, signal);
    const read = digests && (await readSecrets(services, workspaceId, [worker, ...earlier]));
    if (digests && read && 'secrets' in read) return checkValues(read.secrets, digests);
    gone.add(attemptId);
    return null;
  };
}

/**
 * Reads the secrets that earlier Workers can have left in the files of a directory. Call it before the
 * next Worker starts there.
 *
 * @throws OperationError with the reason and the ways out when Core can no longer read one of them.
 */
export async function readEarlierSecrets(
  services: Pick<CoreServices, 'dataRoot' | 'vault'>,
  place: { readonly workspaceId: string; readonly storageRef: string; readonly workSlot: string },
  /** What a person makes to work in a new directory. An Automation always goes on in its own Thread. */
  work: 'Task' | 'Automation',
  signal?: AbortSignal
): Promise<readonly string[]> {
  const { uncollected } = await readSandboxCaptureStateOffMain(services.dataRoot, place, signal);
  const read = await readSecrets(services, place.workspaceId, uncollected);
  if ('secrets' in read) return read.secrets;
  const { grantId, referenceId, canReturn } = read.gone;
  const wayOut = canReturn
    ? `Give a grant for this secret again, or make a new ${work}, which works in a new directory.`
    : `Make a new ${work}, which works in a new directory.`;
  throw new OperationError(
    'worker-secret-unavailable',
    `The directory of this Thread has files of an earlier Worker that OpenKit did not take. That Worker had the secret ${referenceId ?? 'of an earlier grant'} (grant ${grantId}), and OpenKit can no longer read it to look for it in the files. Nothing from the directory can be published, so no Worker starts there. The files stay in the directory. ${wayOut}`,
    409
  );
}

const VAULT_CLOSED = [
  'recovery_required',
  'The Vault is not open, so Core cannot look for the secrets of the Worker in its files yet.',
  409,
] as const;

/** A secret that Core cannot read any more. */
export interface GoneSecret {
  readonly grantId: string;
  readonly referenceId: string | null;
  /** Whether a new grant lets Core read it again. A revoked secret does not come back. */
  readonly canReturn: boolean;
}

type StoredVaultReference = NonNullable<Awaited<ReturnType<typeof getVaultReferenceOffMain>>>;

interface ResolvableSecretUse {
  readonly grantId: string;
  readonly launchId: string;
  readonly referenceId: string;
  readonly reference: StoredVaultReference;
  readonly packageSnapshotId: string;
  readonly field: string | null;
  readonly isAsked: boolean;
  readonly versions: readonly number[];
}

/**
 * Metadata-only result of checking whether Core can still read every secret that earlier Workers
 * received in a directory. Shared by `thread.read`'s earlier-directory offer (which never opens
 * secrets or writes Audit records) and Task start's `readEarlierSecrets`.
 */
export type EarlierSecretsMetadataResult =
  | { readonly status: 'ok'; readonly plans: readonly ResolvableSecretUse[] }
  | { readonly status: 'gone'; readonly gone: GoneSecret }
  | { readonly status: 'vault_closed' };

/** The ways in which the bytes of a secret are inside a Sandbox. */
const INSIDE_SANDBOX: readonly string[] = ['runtime-env', 'runtime-file'];

/**
 * Checks Vault use, grant, reference, and backend-health metadata for earlier Workers without
 * opening any secret material or writing any Audit or Vault-use record.
 */
export async function inspectEarlierSecretsMetadata(
  { dataRoot, vault }: Pick<CoreServices, 'dataRoot' | 'vault'>,
  workspaceId: string,
  workers: readonly UncollectedWorker[]
): Promise<EarlierSecretsMetadataResult> {
  const owner = { ownerScope: 'workspace', workspaceId } as const;
  if (workers.length > 0) {
    await ensureLegacyWorkerHoldersBackfilledOffMain(dataRoot, owner);
  }
  const resolvable: ResolvableSecretUse[] = [];
  for (const { launchId, packageSnapshotId } of workers) {
    const uses = await listWorkspaceWorkerUsesOffMain(dataRoot, workspaceId, { launchId });
    const grouped = new Map<
      string,
      {
        readonly grantId: string;
        readonly referenceId: string;
        readonly field: string | null;
        readonly injectionPath: string;
        readonly isAsked: boolean;
        readonly versions: Set<number>;
      }
    >();
    for (const use of uses) {
      // Gateway-only and SSH-agent signing never put secret bytes inside the Sandbox.
      if (use.holderKind === null && use.injectionPath !== null) continue;
      const injectionPath = use.injectionPath ?? 'runtime-file';
      const isAsked = injectionPath === 'runtime-token';
      if (!isAsked && !INSIDE_SANDBOX.includes(injectionPath) && use.holderKind !== 'unknown') {
        continue;
      }
      if (!use.grantId) {
        return {
          status: 'gone',
          gone: { grantId: 'unknown', referenceId: use.vaultReferenceId, canReturn: false },
        };
      }
      if (use.materialVersion === null) {
        return {
          status: 'gone',
          gone: { grantId: use.grantId, referenceId: use.vaultReferenceId, canReturn: false },
        };
      }
      const key = `${use.grantId}\0${use.vaultReferenceId}\0${use.field ?? ''}\0${isAsked ? '1' : '0'}`;
      let entry = grouped.get(key);
      if (!entry) {
        entry = {
          grantId: use.grantId,
          referenceId: use.vaultReferenceId,
          field: use.field ?? null,
          injectionPath,
          isAsked,
          versions: new Set<number>(),
        };
        grouped.set(key, entry);
      }
      entry.versions.add(use.materialVersion);
    }

    for (const entry of grouped.values()) {
      const original = await getVaultGrantOffMain(dataRoot, owner, entry.grantId);
      if (!original) {
        return {
          status: 'gone',
          gone: { grantId: entry.grantId, referenceId: entry.referenceId, canReturn: false },
        };
      }
      // The Harness received a Login outside the Sandbox. That stays true after consent ends.
      const reference = await getVaultReferenceOffMain(
        dataRoot,
        grantedItemOwner(original),
        entry.referenceId
      );
      if (reference?.login) continue;
      if (
        reference?.status !== 'active' ||
        !(await isGrantShareCurrentOffMain(dataRoot, original))
      ) {
        return {
          status: 'gone',
          gone: { grantId: entry.grantId, referenceId: entry.referenceId, canReturn: false },
        };
      }
      const grant = await currentGrant(dataRoot, owner, original, launchId, entry.injectionPath);
      if (!grant) {
        return {
          status: 'gone',
          gone: { grantId: entry.grantId, referenceId: entry.referenceId, canReturn: true },
        };
      }
      resolvable.push({
        grantId: grant.grantId,
        launchId,
        packageSnapshotId,
        referenceId: entry.referenceId,
        reference,
        field: entry.field,
        isAsked: entry.isAsked,
        versions: [...entry.versions],
      });
    }
  }
  if (resolvable.length > 0 && vault.backend().health().state !== 'available') {
    return { status: 'vault_closed' };
  }
  return { status: 'ok', plans: resolvable };
}

/** Reads the secrets that these Workers got into their Sandbox, in the versions that they got. */
async function readSecrets(
  services: Pick<CoreServices, 'dataRoot' | 'vault'>,
  workspaceId: string,
  workers: readonly UncollectedWorker[]
): Promise<{ readonly secrets: readonly string[] } | { readonly gone: GoneSecret }> {
  const inspected = await inspectEarlierSecretsMetadata(services, workspaceId, workers);
  if (inspected.status === 'gone') return { gone: inspected.gone };
  if (inspected.status === 'vault_closed') throw new OperationError(...VAULT_CLOSED);
  const { dataRoot, vault } = services;
  const secrets: string[] = [];
  for (const {
    grantId,
    launchId,
    referenceId,
    reference,
    packageSnapshotId,
    field,
    isAsked,
    versions,
  } of inspected.plans) {
    try {
      let consumer: { agentId: string; responsibleUserId: string | null } | undefined;
      if (reference.ownerScope === 'user') {
        const { dbPath: databasePath } = await workspaceTarget(dataRoot, workspaceId, {
          access: 'read',
        });
        const snapshot = await findAgentEnvironmentPackageSnapshotOffMain(
          { workspaceId, databasePath },
          { launchId, snapshotId: packageSnapshotId }
        );
        if (!snapshot) return { gone: { grantId, referenceId, canReturn: false } };
        consumer = {
          agentId: snapshot.snapshot.agent.agentId,
          responsibleUserId:
            responsibleUserIdForActor(snapshot.snapshot.scope.triggerActor) ?? null,
        };
      }
      for (const version of versions) {
        const claimed = await claimVaultValue({
          dataRoot,
          backend: vault.backend(),
          owner:
            reference.ownerScope === 'user'
              ? { ownerScope: 'user', userId: reference.userId }
              : { ownerScope: 'workspace', workspaceId },
          ...(consumer
            ? {
                consumerWorkspaceId: workspaceId,
                grantOwnerScope: 'workspace' as const,
                ...consumer,
              }
            : {}),
          referenceId,
          resolvingPath: 'grant',
          grantId,
          ...(field !== null ? { field } : {}),
          expectedVersion: version,
          launchId,
          checkOnlyFileLeak: true,
        });
        const material = claimed.value.toString('utf8');
        claimed.value.fill(0);
        secrets.push(...(isAsked ? secretsForCredentialHelpers(material) : [material]));
      }
    } catch (cause) {
      if (cause instanceof VaultClaimError) {
        if (
          [
            'reference-not-found',
            'reference-revoked',
            'reference-expired',
            'version-expired',
            'grant-not-found',
            'grant-inactive',
            'share-inactive',
            'membership-inactive',
            'audience-mismatch',
          ].includes(cause.refusalCode)
        ) {
          return {
            gone: {
              grantId,
              referenceId,
              canReturn:
                cause.refusalCode === 'grant-not-found' || cause.refusalCode === 'grant-inactive',
            },
          };
        }
        throw new OperationError(...VAULT_CLOSED, { cause });
      }
      if (!(cause instanceof VaultBackendError)) throw cause;
      if (['reference-not-found', 'reference-revoked', 'version-expired'].includes(cause.code))
        return { gone: { grantId, referenceId, canReturn: false } };
      throw new OperationError(...VAULT_CLOSED, { cause });
    }
  }
  return { secrets };
}

/**
 * The grant under which Core may read the secret of an earlier Worker now: its own, or another one for
 * the same secret. An ended grant does not come back, so a person gives the secret back with a new one.
 */
async function currentGrant(
  dataRoot: string,
  owner: { readonly ownerScope: 'workspace'; readonly workspaceId: string },
  original: VaultGrantRecord,
  launchId: string,
  injectionPath: string
): Promise<VaultGrantRecord | undefined> {
  const allows = (grant: VaultGrantRecord) =>
    grant.shareId === original.shareId &&
    allowsGrantUse(grant, {
      // Core wrote the plan only after it checked the Agent, so that name needs no second look here.
      agentId: original.targetAgentId ?? grant.targetAgentId ?? '',
      launchId,
      injectionPath,
      capabilityId: null,
    });
  if (allows(original)) return original;
  const { vaultReferenceId } = original;
  const others = { vaultReferenceId, status: 'active' } as const;
  return (await listVaultGrantsOffMain(dataRoot, owner, others)).find(allows);
}
