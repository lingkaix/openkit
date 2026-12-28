import { waitableCapacityRefusalKind } from '../hosts/nanohost-object-exchange.js';
import type { WorkerStorageInspector } from './worker-environment-runtime-effects.js';
import {
  type WorkerStorageBinding,
  WorkerStorageBindingError,
  type WorkerStorageOnHost,
} from './worker-storage-binding-records.js';

const refused = (reason: string, cause?: unknown) =>
  new WorkerStorageBindingError(
    'storage_fenced',
    `${reason} Core did not start the Worker and changed nothing in this storage.`,
    { cause }
  );

/**
 * The attachments that the Host can have, the newest first. Core counts one when it plans a Sandbox, so
 * the Host still has the one before it when that Sandbox was never made.
 */
export function attachmentsOnHost({
  attachmentGeneration,
  layoutDigest,
  lastOnHost,
}: Pick<WorkerStorageBinding, 'attachmentGeneration' | 'layoutDigest' | 'lastOnHost'>) {
  const attachments = [{ attachmentGeneration, layoutDigest }];
  if (lastOnHost && lastOnHost.attachmentGeneration !== attachmentGeneration)
    attachments.push(lastOnHost);
  return attachments;
}

/**
 * Asks the current Host for the storage before a new Sandbox gets it. An answer that does not prove the
 * whole storage, free and with every directory that Core knows, refuses the use and changes nothing.
 */
export async function inspectWorkerStorageForReuse(
  binding: WorkerStorageBinding,
  inspect: WorkerStorageInspector,
  request: {
    /** Names this admission. Every admission asks again. */
    readonly requestId: string;
    readonly authorize: () => boolean | Promise<boolean>;
    readonly signal: AbortSignal;
  }
): Promise<WorkerStorageOnHost> {
  const { storageRef, scopeDigest, lastOnHost } = binding;
  const wasMade = lastOnHost !== undefined || binding.targets.some((target) => target.initialized);
  const attachments = attachmentsOnHost(binding);
  for (const attachment of attachments) {
    const found = await inspect({
      binding: { storageRef, scopeDigest, ...attachment, runtimeTargetId: binding.runtimeTargetId },
      commandRequestId: `${request.requestId}:${attachment.attachmentGeneration}`,
      authorize: request.authorize,
      signal: request.signal,
    }).catch((cause: unknown) => {
      if (waitableCapacityRefusalKind(cause) !== null) throw cause;
      throw refused('The Host did not say what it has of the storage of this Thread.', cause);
    });
    if (found.state === 'conflicted' && attachment !== attachments.at(-1)) continue;
    if (found.state === 'missing') {
      if (wasMade) throw refused('The Host does not have the storage of this Thread any more.');
      return { ...attachment, targets: [] };
    }
    if (found.state !== 'available' || found.attachment !== null)
      throw refused(`The Host says that the storage of this Thread is ${found.state}.`);
    const onHost = new Map(found.targets.map((target) => [target.target, target]));
    const isKnown = found.targets.every(
      ({ target, volumeRef, initialized }) =>
        initialized &&
        binding.targets.some((own) => own.target === target && own.volumeRef === volumeRef)
    );
    const isWhole = binding.targets.every(
      ({ target, initialized }) => !initialized || onHost.has(target)
    );
    if (!isKnown || !isWhole)
      throw refused(
        'The storage of this Thread on the Host has other directories than Core knows.'
      );
    return {
      ...attachment,
      targets: found.targets.map(({ target, volumeRef }) => ({ target, volumeRef })),
    };
  }
  throw refused('The Host could not say what it has of the storage of this Thread.');
}
