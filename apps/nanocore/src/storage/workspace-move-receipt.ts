import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import {
  type WorkspaceMoveTargetSchema,
  WorkspaceMoveW1ReceiptSchema,
} from '@openkit/app-api-schemas';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type { z } from 'zod';
import { WorkspaceRecoveryError } from './workspace-recovery-error.js';

export type MoveTarget = z.infer<typeof WorkspaceMoveTargetSchema>;
export type MoveW1Receipt = z.infer<typeof WorkspaceMoveW1ReceiptSchema>;
type W1Identity = Omit<MoveW1Receipt, 'signature'>;

function message(identity: W1Identity): Buffer {
  return Buffer.from(sha256CanonicalJson({ purpose: 'openkit.workspace-move.w1.v1', ...identity }));
}

export function movePublicKeyPin(pem: Buffer): string {
  try {
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType !== 'ed25519') throw new Error();
    return key.export({ format: 'der', type: 'spki' }).toString('base64');
  } catch (cause) {
    throw Object.assign(
      new WorkspaceRecoveryError('safety-unproved', 'MOVE target public key is unavailable.'),
      { cause }
    );
  }
}

/** The target caller passes facts from the exact original committed W1, never a staging result. */
export function signMoveW1Receipt(identity: W1Identity, privateKey: Buffer): MoveW1Receipt {
  try {
    const key = createPrivateKey(privateKey);
    if (key.asymmetricKeyType !== 'ed25519') throw new Error();
    return WorkspaceMoveW1ReceiptSchema.parse({
      ...identity,
      signature: sign(null, message(identity), key).toString('base64'),
    });
  } catch (cause) {
    throw Object.assign(
      new WorkspaceRecoveryError('safety-unproved', 'MOVE W1 signing key is unavailable.'),
      { cause }
    );
  }
}

function moveVerificationKey(pin: string) {
  const bytes = Buffer.from(pin, 'base64');
  if (bytes.toString('base64') !== pin) throw new Error('Invalid MOVE key encoding.');
  const key = createPublicKey({ key: bytes, format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Invalid MOVE key type.');
  return key;
}

export function isMoveTargetKey(target: MoveTarget): boolean {
  try {
    return !!moveVerificationKey(target.publicKey);
  } catch {
    return false;
  }
}

export function verifyMoveW1Receipt(
  receipt: MoveW1Receipt,
  target: MoveTarget,
  workspaceId: string,
  manifestDigest: string
): boolean {
  const { signature, ...identity } = receipt;
  if (
    identity.workspaceId !== workspaceId ||
    identity.manifestDigest !== manifestDigest ||
    identity.generation !== 1 ||
    identity.deploymentId !== target.deploymentId ||
    identity.requestId !== target.requestId
  )
    return false;
  try {
    const bytes = Buffer.from(signature, 'base64');
    return (
      bytes.toString('base64') === signature &&
      verify(null, message(identity), moveVerificationKey(target.publicKey), bytes)
    );
  } catch {
    return false;
  }
}
