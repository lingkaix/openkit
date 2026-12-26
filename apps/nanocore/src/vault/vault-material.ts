import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  isKnownVaultFieldType,
  KNOWN_VAULT_FIELD_TYPES,
  type KnownVaultFieldType,
  MAX_VAULT_FIELDS_COUNT,
  MAX_VAULT_FIELDS_TOTAL_CHARS,
  parseVaultFieldsDeclarationJson,
  resolveVaultFieldDeclaration,
  type SealedValue,
  SealedValueSchema,
  SINGLE_CONCEALED_VALUE_FIELDS,
  type VaultFieldDeclaration,
  VaultFieldDeclarationSchema,
  VaultFieldDeclarationsSchema,
  validateAuthoredVaultFieldDeclarations,
} from '../storage/vault-native-codecs.js';
import type { VaultEntryMetadata } from './vault-backend.js';

export {
  isKnownVaultFieldType,
  KNOWN_VAULT_FIELD_TYPES,
  type KnownVaultFieldType,
  MAX_VAULT_FIELDS_COUNT,
  MAX_VAULT_FIELDS_TOTAL_CHARS,
  parseVaultFieldsDeclarationJson,
  resolveVaultFieldDeclaration,
  type SealedValue,
  SINGLE_CONCEALED_VALUE_FIELDS,
  type VaultFieldDeclaration,
  VaultFieldDeclarationSchema,
  VaultFieldDeclarationsSchema,
  validateAuthoredVaultFieldDeclarations,
};

/** Input value for one field when creating or replacing an item. */
export interface VaultFieldValueInput {
  readonly id: string;
  readonly value: string | Uint8Array;
}

/** Request-only field entry supplied through public secret create/rotate operations. */
export interface AuthoredSecretFieldInput {
  readonly id: string;
  readonly type?: KnownVaultFieldType | undefined;
  readonly value?: string | undefined;
  readonly base64?: string | undefined;
}

function decodeStrictBase64(raw: string, fieldId: string): Buffer {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(trimmed)) {
    throw new Error(`Vault field "${fieldId}" must contain valid canonical base64.`);
  }
  const bytes = Buffer.from(trimmed, 'base64');
  if (bytes.toString('base64') !== trimmed) {
    bytes.fill(0);
    throw new Error(`Vault field "${fieldId}" must contain valid canonical base64.`);
  }
  return bytes;
}

/** Decodes public create input (`material` or `fields`) into immutable declarations and field values. */
export function prepareCreateVaultFields(input: {
  readonly material?: string | undefined;
  readonly fields?: readonly AuthoredSecretFieldInput[] | undefined;
}): {
  readonly declarations: readonly VaultFieldDeclaration[];
  readonly values: readonly VaultFieldValueInput[];
} {
  if (input.material !== undefined && input.fields !== undefined) {
    throw new Error('Provide either material or fields, not both.');
  }
  if (input.material !== undefined) {
    return {
      declarations: SINGLE_CONCEALED_VALUE_FIELDS,
      values: [{ id: 'value', value: input.material }],
    };
  }
  if (!input.fields || input.fields.length === 0) {
    throw new Error('At least one field or material value is required.');
  }
  const declarations: VaultFieldDeclaration[] = [];
  const values: VaultFieldValueInput[] = [];
  let total = 0;
  for (const entry of input.fields) {
    const type: KnownVaultFieldType = entry.type ?? 'concealed';
    if (type === 'file' && entry.base64 === undefined) {
      throw new Error(`Vault file field "${entry.id}" must be supplied as base64.`);
    }
    if ((entry.value !== undefined) === (entry.base64 !== undefined)) {
      throw new Error(`Vault field "${entry.id}" must supply exactly one of value or base64.`);
    }
    const decoded =
      entry.base64 !== undefined ? decodeStrictBase64(entry.base64, entry.id) : entry.value!;
    total += typeof decoded === 'string' ? decoded.length : decoded.byteLength;
    if (total > MAX_VAULT_FIELDS_TOTAL_CHARS) {
      if (Buffer.isBuffer(decoded)) decoded.fill(0);
      throw new Error(
        `Vault item values exceed the ${MAX_VAULT_FIELDS_TOTAL_CHARS}-character input limit.`
      );
    }
    declarations.push({ id: entry.id, type });
    values.push({ id: entry.id, value: decoded });
  }
  return {
    declarations: validateAuthoredVaultFieldDeclarations(declarations),
    values,
  };
}

/** Decodes public rotate/replace input against an item's immutable field declarations (`A-VLT-32`). */
export function prepareRotateVaultFields(
  declarations: readonly VaultFieldDeclaration[],
  input: {
    readonly material?: string | undefined;
    readonly fields?: readonly AuthoredSecretFieldInput[] | undefined;
  }
): {
  readonly declarations: readonly VaultFieldDeclaration[];
  readonly values: readonly VaultFieldValueInput[];
} {
  if (input.material !== undefined && input.fields !== undefined) {
    throw new Error('Provide either material or fields, not both.');
  }
  if (input.material !== undefined) {
    if (declarations.length !== 1) {
      throw new Error(
        'Replacing a multi-field Vault item requires values for all declared fields.'
      );
    }
    const only = declarations[0]!;
    if (only.type === 'file') {
      throw new Error(`Vault file field "${only.id}" must be supplied as base64.`);
    }
    if (input.material.length > MAX_VAULT_FIELDS_TOTAL_CHARS) {
      throw new Error(
        `Vault item values exceed the ${MAX_VAULT_FIELDS_TOTAL_CHARS}-character input limit.`
      );
    }
    return { declarations, values: [{ id: only.id, value: input.material }] };
  }
  if (!input.fields || input.fields.length !== declarations.length) {
    throw new Error('Every replacement must supply new values for all declared fields.');
  }
  const byId = new Map<string, AuthoredSecretFieldInput>();
  for (const entry of input.fields) {
    if (byId.has(entry.id)) {
      throw new Error(`Duplicate Vault field "${entry.id}".`);
    }
    byId.set(entry.id, entry);
  }
  const values: VaultFieldValueInput[] = [];
  let total = 0;
  for (const decl of declarations) {
    const entry = byId.get(decl.id);
    if (!entry) {
      throw new Error(`Missing replacement value for declared field "${decl.id}".`);
    }
    if (entry.type !== undefined && entry.type !== decl.type) {
      throw new Error(`Field "${decl.id}" type cannot change after creation.`);
    }
    if (decl.type === 'file' && entry.base64 === undefined) {
      throw new Error(`Vault file field "${decl.id}" must be supplied as base64.`);
    }
    if ((entry.value !== undefined) === (entry.base64 !== undefined)) {
      throw new Error(`Vault field "${decl.id}" must supply exactly one of value or base64.`);
    }
    const decoded =
      entry.base64 !== undefined ? decodeStrictBase64(entry.base64, decl.id) : entry.value!;
    total += typeof decoded === 'string' ? decoded.length : decoded.byteLength;
    if (total > MAX_VAULT_FIELDS_TOTAL_CHARS) {
      if (Buffer.isBuffer(decoded)) decoded.fill(0);
      throw new Error(
        `Vault item values exceed the ${MAX_VAULT_FIELDS_TOTAL_CHARS}-character input limit.`
      );
    }
    values.push({ id: decl.id, value: decoded });
  }
  return { declarations, values };
}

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
