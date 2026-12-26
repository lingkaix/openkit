import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { type SealedValue, SealedValueSchema } from '../storage/vault-native-codecs.js';
import type { VaultEntryMetadata } from './vault-backend.js';

export type { SealedValue };

/** Supported Vault field types in this release (`A-VLT-32`). Unknown types stay readable but cannot be delivered. */
export const KNOWN_VAULT_FIELD_TYPES = [
  'text',
  'concealed',
  'url',
  'totp',
  'private-key',
  'file',
  'json',
] as const;

export type KnownVaultFieldType = (typeof KNOWN_VAULT_FIELD_TYPES)[number];

const KNOWN_FIELD_TYPE_SET: ReadonlySet<string> = new Set(KNOWN_VAULT_FIELD_TYPES);

/** Maximum combined characters across all fields entered by a caller (before JSON/base64 encoding). */
export const MAX_VAULT_FIELDS_TOTAL_CHARS = 65_536;

/** Maximum number of fields on a single Vault item. */
export const MAX_VAULT_FIELDS_COUNT = 64;

/** One field declaration stored in `vault_references.fields_json`. Unknown `type` values stay readable. */
export const VaultFieldDeclarationSchema = z
  .object({
    id: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
    type: z.string().min(1).max(64),
  })
  .strict();

export type VaultFieldDeclaration = z.infer<typeof VaultFieldDeclarationSchema>;

/** Strict declaration list schema; enforces non-empty unique field IDs. */
export const VaultFieldDeclarationsSchema = z
  .array(VaultFieldDeclarationSchema)
  .min(1)
  .max(MAX_VAULT_FIELDS_COUNT)
  .superRefine((fields, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < fields.length; i++) {
      const id = fields[i]!.id;
      if (seen.has(id)) {
        ctx.addIssue({
          code: 'custom',
          path: [i, 'id'],
          message: `Duplicate Vault field id "${id}".`,
        });
      }
      seen.add(id);
    }
  });

/** Default single-field declaration for legacy and single-value items. */
export const SINGLE_CONCEALED_VALUE_FIELDS: readonly VaultFieldDeclaration[] = Object.freeze([
  Object.freeze({ id: 'value', type: 'concealed' }),
]);

/** Input value for one field when creating or replacing an item. */
export interface VaultFieldValueInput {
  readonly id: string;
  readonly value: string | Uint8Array;
}

export interface MaterialIdentity extends VaultEntryMetadata {
  readonly referenceId: string;
  readonly version: number;
}

export function isKnownVaultFieldType(type: string): type is KnownVaultFieldType {
  return KNOWN_FIELD_TYPE_SET.has(type);
}

/** Parses `vault_references.fields_json`; preserves unknown field types on read. */
export function parseVaultFieldsDeclarationJson(raw: string): readonly VaultFieldDeclaration[] {
  return VaultFieldDeclarationsSchema.parse(JSON.parse(raw));
}

/** Validates declarations authored by a caller (all field types must be known in this release). */
export function validateAuthoredVaultFieldDeclarations(
  declarations: readonly VaultFieldDeclaration[]
): readonly VaultFieldDeclaration[] {
  const parsed = VaultFieldDeclarationsSchema.parse(declarations);
  for (const field of parsed) {
    if (!isKnownVaultFieldType(field.type)) {
      throw new Error(`Unsupported Vault field type "${field.type}" for field "${field.id}".`);
    }
  }
  return parsed;
}

/**
 * Resolves the target field declaration for a grant or delivery.
 * An omitted field is permitted only when the item has exactly one field (`A-VLT-32`).
 */
export function resolveVaultFieldDeclaration(
  declarations: readonly VaultFieldDeclaration[],
  fieldId?: string | null
): VaultFieldDeclaration {
  if (fieldId === undefined || fieldId === null) {
    if (declarations.length !== 1) {
      throw new Error('Multi-field Vault items require an explicit field identifier.');
    }
    return declarations[0]!;
  }
  const found = declarations.find((field) => field.id === fieldId);
  if (!found) {
    throw new Error(`Vault field "${fieldId}" does not exist on this item.`);
  }
  return found;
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

const SealedFieldEntrySchema = z.union([
  z.strictObject({ id: z.string().min(1).max(128), value: z.string() }),
  z.strictObject({ id: z.string().min(1).max(128), base64: z.base64() }),
]);

const SealedMaterialDocumentSchema = z.strictObject({
  v: z.literal(1),
  fields: z.array(SealedFieldEntrySchema).min(1).max(MAX_VAULT_FIELDS_COUNT),
});

/**
 * Seals all declared fields of one Vault item in format version 1.
 * Every declared field must be supplied; `file` fields always use `base64`, and non-UTF-8 bytes
 * use `base64` so arbitrary binary payloads round-trip byte for byte.
 */
export function sealMaterialFields(
  key: Uint8Array,
  item: MaterialIdentity,
  declarations: readonly VaultFieldDeclaration[],
  values: readonly VaultFieldValueInput[],
  options?: { readonly enforceInputLimit?: boolean }
): SealedValue {
  const declared = VaultFieldDeclarationsSchema.parse(declarations);
  if (values.length !== declared.length) {
    throw new Error('Vault material must supply values for every declared field and no others.');
  }
  const byId = new Map<string, string | Uint8Array>();
  for (const entry of values) {
    if (byId.has(entry.id)) {
      throw new Error(`Duplicate Vault material value for field "${entry.id}".`);
    }
    byId.set(entry.id, entry.value);
  }
  const enforceLimit = options?.enforceInputLimit ?? true;
  let totalSize = 0;
  const encodedFields: Array<
    | { readonly id: string; readonly value: string }
    | { readonly id: string; readonly base64: string }
  > = [];
  for (const field of declared) {
    const raw = byId.get(field.id);
    if (raw === undefined) {
      throw new Error(`Missing Vault material value for declared field "${field.id}".`);
    }
    totalSize += typeof raw === 'string' ? raw.length : raw.byteLength;
    if (enforceLimit && totalSize > MAX_VAULT_FIELDS_TOTAL_CHARS) {
      throw new Error(
        `Vault item values exceed the ${MAX_VAULT_FIELDS_TOTAL_CHARS}-character input limit.`
      );
    }
    const bytes =
      typeof raw === 'string'
        ? Buffer.from(raw)
        : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    try {
      if (field.type === 'file') {
        encodedFields.push({ id: field.id, base64: bytes.toString('base64') });
      } else {
        const text = bytes.toString('utf8');
        if (Buffer.from(text).equals(bytes)) {
          encodedFields.push({ id: field.id, value: text });
        } else {
          encodedFields.push({ id: field.id, base64: bytes.toString('base64') });
        }
      }
    } finally {
      if (typeof raw === 'string') bytes.fill(0);
    }
  }
  return seal(key, context(item), Buffer.from(JSON.stringify({ v: 1, fields: encodedFields })));
}

/**
 * Opens and verifies every declared field of one sealed Vault item.
 * Refuses if the decrypted document's field set disagrees with `declarations`.
 */
export function openMaterialFields(
  key: Uint8Array,
  item: MaterialIdentity,
  declarations: readonly VaultFieldDeclaration[],
  sealed: SealedValue
): ReadonlyMap<string, Buffer> {
  const declared = VaultFieldDeclarationsSchema.parse(declarations);
  const bytes = open(key, context(item), sealed);
  const decoded = new Map<string, Buffer>();
  try {
    const document = SealedMaterialDocumentSchema.parse(JSON.parse(bytes.toString()));
    if (document.fields.length !== declared.length) {
      throw new Error('Stored Vault material field count disagrees with its record.');
    }
    const declaredIds = new Set(declared.map((field) => field.id));
    for (const entry of document.fields) {
      if (!declaredIds.has(entry.id) || decoded.has(entry.id)) {
        throw new Error(`Stored Vault material field "${entry.id}" disagrees with its record.`);
      }
      decoded.set(
        entry.id,
        'value' in entry ? Buffer.from(entry.value) : Buffer.from(entry.base64, 'base64')
      );
    }
    return decoded;
  } catch (error) {
    for (const value of decoded.values()) value.fill(0);
    throw error;
  } finally {
    bytes.fill(0);
  }
}

/**
 * Opens one declared field for delivery, refusing unknown field types and wiping all other
 * decrypted field buffers before returning.
 */
export function openMaterialField(
  key: Uint8Array,
  item: MaterialIdentity,
  declarations: readonly VaultFieldDeclaration[],
  sealed: SealedValue,
  fieldId?: string | null
): Buffer {
  const declaration = resolveVaultFieldDeclaration(declarations, fieldId);
  if (!isKnownVaultFieldType(declaration.type)) {
    throw new Error(
      `Vault field "${declaration.id}" has unsupported type "${declaration.type}" and cannot be delivered.`
    );
  }
  const fields = openMaterialFields(key, item, declarations, sealed);
  let selected: Buffer | undefined;
  for (const [id, buf] of fields) {
    if (id === declaration.id) {
      selected = buf;
    } else {
      buf.fill(0);
    }
  }
  if (!selected) {
    throw new Error(`Vault field "${declaration.id}" was missing from stored material.`);
  }
  return selected;
}

/** The original single field is text when UTF-8 round-trips and bytes otherwise. */
export function sealMaterial(
  key: Uint8Array,
  item: MaterialIdentity,
  material: Uint8Array | string
): SealedValue {
  return sealMaterialFields(
    key,
    item,
    SINGLE_CONCEALED_VALUE_FIELDS,
    [{ id: 'value', value: material }],
    { enforceInputLimit: false }
  );
}

export function openMaterial(key: Uint8Array, item: MaterialIdentity, sealed: SealedValue): Buffer {
  return openMaterialField(key, item, SINGLE_CONCEALED_VALUE_FIELDS, sealed, 'value');
}
