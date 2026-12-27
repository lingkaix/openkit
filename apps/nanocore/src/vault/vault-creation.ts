import { allocateEntityId } from '@openkit/protocol';
import type { PreparedAuditEvent } from '../audit-events.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import type { VaultBackend } from './vault-backend.js';
import type { prepareCreateVaultFields } from './vault-material.js';
import type { VaultReferenceRecord } from './vault-native-codecs.js';
import { runReferenceCommand, type VaultReferenceCommand } from './vault-storage.js';

// Keep overlapping attempts out of each other's separate Core Audit intent. The database receipt decides the winner.
const attempts = new Map<string, Promise<void>>();
export async function withVaultCreation<T>(
  context: AdmittedOperationContext,
  requestId: string | undefined,
  run: (requestId: string) => Promise<T>
): Promise<T> {
  if (!requestId)
    throw new OperationError('invalid_request', 'A Vault creation requires a request ID.', 400);
  const key = JSON.stringify([context.actorRef.kind, context.actorRef.id, requestId]);
  const previous = attempts.get(key);
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  attempts.set(key, current);
  try {
    await previous;
    await context.recheckAdmission?.();
    return await run(requestId);
  } catch (error) {
    if (error instanceof StorageOperationRefusalError)
      throw new OperationError(error.code, error.message, error.status, { cause: error });
    throw error;
  } finally {
    release();
    if (attempts.get(key) === current) attempts.delete(key);
  }
}

type Save = (audit?: PreparedAuditEvent) => Promise<VaultReferenceRecord>;

/** Never carry plaintext or a verifier through the receipt descriptor or storage worker. */
export async function createPublicVaultItem(input: {
  dataRoot: string;
  backend: VaultBackend;
  context: AdmittedOperationContext;
  command: VaultReferenceCommand;
  prepared: ReturnType<typeof prepareCreateVaultFields>;
  material: string | undefined;
  create: (id: string, save: Save) => Promise<VaultReferenceRecord>;
}) {
  const { dataRoot, backend, context, command, prepared } = input;
  const metadata = {
    ownerScope: command.ownerScope,
    ...(command.workspaceId ? { workspaceId: command.workspaceId } : {}),
    ...(command.userId ? { userId: command.userId } : {}),
  };
  const check = async ({
    receiptExpired,
    ...original
  }: VaultReferenceRecord & { receiptExpired: boolean }) => {
    let same: boolean | undefined;
    try {
      same = await backend.matchesCreation?.({
        metadata,
        referenceId: original.referenceId,
        declarations: prepared.declarations,
        fields: prepared.values,
      });
    } catch {
      // An unavailable key or original version proves neither equality nor conflict.
    }
    if (same === undefined && !receiptExpired)
      throw new OperationError(
        'recovery_required',
        'The original Vault creation cannot be verified.',
        409
      );
    if (!same)
      throw new OperationError(
        'idempotency_key_conflict',
        'This request ID was already used.',
        409
      );
    await context.recheckAdmission?.();
    return original;
  };
  try {
    return await withVaultCreation(context, command.requestId, async () => {
      const prior = await runReferenceCommand(dataRoot, command);
      if (prior) return check(prior.value);
      if (backend.health().state !== 'available')
        throw new OperationError(
          'vault_backend_not_available',
          'Vault backend is not available.',
          423
        );
      if (command.expiresAt && Date.parse(command.expiresAt) <= Date.now())
        throw new OperationError(
          'invalid_request',
          'Vault item expiry must be in the future.',
          400
        );
      const referenceId = allocateEntityId('vault');
      return input.create(referenceId, async (audit) => {
        const commit: Parameters<VaultBackend['store']>[1] = async (_version, sealed) => {
          await context.recheckAdmission?.();
          const result = await runReferenceCommand(dataRoot, command, {
            referenceId,
            sealed,
            ...(audit ? { audit } : {}),
          });
          if (!result)
            throw new OperationError('recovery_required', 'Vault creation is not confirmed.', 409);
          if (result.value.referenceId !== referenceId) return check(result.value);
          const { receiptExpired: _, ...created } = result.value;
          return created;
        };
        if (input.material === undefined) {
          if (!backend.storeFields)
            throw new OperationError(
              'vault_backend_not_available',
              'Vault fields are unavailable.',
              423
            );
          return backend.storeFields(
            { metadata, referenceId, declarations: prepared.declarations, fields: prepared.values },
            commit
          );
        }
        return backend.store({ metadata, referenceId, material: input.material }, commit);
      });
    });
  } finally {
    for (const entry of prepared.values) if (Buffer.isBuffer(entry.value)) entry.value.fill(0);
  }
}
