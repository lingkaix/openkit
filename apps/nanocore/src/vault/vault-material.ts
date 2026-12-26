import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { type SealedValue, SealedValueSchema } from '../storage/vault-native-codecs.js';
import type { VaultEntryMetadata } from './vault-backend.js';

export type { SealedValue };

export interface MaterialIdentity extends VaultEntryMetadata {
  readonly referenceId: string;
  readonly version: number;
}

// Only the owner and reference selected by the caller supply the authenticated identity.
function context(item: MaterialIdentity): Buffer {
  const pair = item.providerSubscriptionAccount;
  return Buffer.from(
    JSON.stringify([
      'vault-material',
      1,
      item.ownerScope,
      item.workspaceId ?? item.userId ?? 'server',
      item.referenceId,
      item.version,
      pair?.subscriptionProviderId,
      pair?.accountSlotId,
    ])
  );
}

function seal(key: Uint8Array, aad: Buffer, clear: Buffer): SealedValue {
  const nonce = randomBytes(12);
  try {
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(clear), cipher.final(), cipher.getAuthTag()]);
    return { formatVersion: 1, nonce, ciphertext };
  } finally {
    clear.fill(0);
  }
}

function open(key: Uint8Array, aad: Buffer, row: SealedValue): Buffer {
  const { nonce, ciphertext } = SealedValueSchema.parse(row);
  const cipher = createDecipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad);
  cipher.setAuthTag(ciphertext.subarray(-16));
  const bytes = cipher.update(ciphertext.subarray(0, -16));
  try {
    cipher.final();
    return bytes;
  } catch (error) {
    bytes.fill(0);
    throw error;
  }
}

const checkContext = Buffer.from('vault-key-check:1');
const checkText = 'OpenKit Vault';
export const sealKeyCheck = (key: Uint8Array) => seal(key, checkContext, Buffer.from(checkText));

export function verifyKeyCheck(key: Uint8Array, check: SealedValue): void {
  if (open(key, checkContext, check).toString() !== checkText)
    throw new Error('Vault key check failed.');
}

/** The original single field is text when UTF-8 round-trips and bytes otherwise. */
export function sealMaterial(
  key: Uint8Array,
  item: MaterialIdentity,
  material: Uint8Array | string
): SealedValue {
  const bytes =
    typeof material === 'string'
      ? Buffer.from(material)
      : Buffer.from(material.buffer, material.byteOffset, material.byteLength);
  try {
    const value = bytes.toString('utf8');
    const field = Buffer.from(value).equals(bytes)
      ? { value }
      : { base64: bytes.toString('base64') };
    return seal(
      key,
      context(item),
      Buffer.from(JSON.stringify({ v: 1, fields: [{ id: 'value', ...field }] }))
    );
  } finally {
    if (typeof material === 'string') bytes.fill(0);
  }
}

const Fields = z.object({
  v: z.literal(1),
  fields: z.tuple([
    z.union([
      z.strictObject({ id: z.literal('value'), value: z.string() }),
      z.strictObject({ id: z.literal('value'), base64: z.base64() }),
    ]),
  ]),
});

export function openMaterial(key: Uint8Array, item: MaterialIdentity, sealed: SealedValue): Buffer {
  const bytes = open(key, context(item), sealed);
  try {
    const {
      fields: [field],
    } = Fields.parse(JSON.parse(bytes.toString()));
    return 'value' in field ? Buffer.from(field.value) : Buffer.from(field.base64, 'base64');
  } finally {
    bytes.fill(0);
  }
}
