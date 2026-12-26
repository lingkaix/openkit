import { createDecipheriv } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  isEntityId,
  type RETAINED_FORMAT_VERSION,
  readRetainedV1,
  writeRetainedV1,
} from '@openkit/protocol';

import {
  assertVaultEntryMetadata,
  VaultBackendError,
  type VaultEntryMetadata,
} from './vault-backend.js';
import { assertEncryptedFileVaultDirectory } from './vault-store-directory.js';

/** Required mode for encrypted-file vault store files. */
const REQUIRED_STORE_FILE_MODE = 0o600;

/** AEAD algorithm used by the first encrypted-file implementation. */
const ENCRYPTED_FILE_AEAD_ALGORITHM = 'aes-256-gcm';

/** Required raw master and data key byte length. */
const REQUIRED_KEY_BYTES = 32;

/** AES-GCM nonce byte length. */
const REQUIRED_NONCE_BYTES = 12;

/** AES-GCM authentication tag byte length. */
const REQUIRED_TAG_BYTES = 16;

/** Safe reference id characters for encrypted-file store paths. */
const SAFE_REFERENCE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Durable encrypted-file vault store header. */
interface EncryptedFileVaultStoreHeader {
  /** Store format version. */
  readonly schemaVersion: typeof RETAINED_FORMAT_VERSION;
  /** KDF metadata. */
  readonly kdf: { readonly kind: 'raw-key-file' };
  /** Master-key verification metadata. */
  readonly masterKeyVerification: {
    readonly algorithm: typeof ENCRYPTED_FILE_AEAD_ALGORITHM;
    readonly nonce: string;
    readonly tag: string;
  };
  /** ISO timestamp for header creation. */
  readonly createdAt: string;
}

/** Wrapped data-key metadata stored beside one encrypted entry version. */
export interface EncryptedFileVaultEntryDataKey {
  /** Data-key wrap algorithm. */
  readonly algorithm: typeof ENCRYPTED_FILE_AEAD_ALGORITHM;
  /** Data-key wrap nonce. */
  readonly nonce: string;
  /** Wrapped data key. */
  readonly wrapped: string;
  /** Data-key wrap authentication tag. */
  readonly tag: string;
}

/** Non-secret metadata stored beside one encrypted entry version. */
export type EncryptedFileVaultEntryMetadata = VaultEntryMetadata;

/** Associated data bound into one encrypted entry version. */
export interface EncryptedFileVaultEntryAssociatedData {
  /** Vault reference id bound into AEAD associated data. */
  readonly referenceId: string;
  /** Material version bound into AEAD associated data. */
  readonly version: number;
  /** Canonical entry creation timestamp. */
  readonly createdAt: string;
  /** Exact non-secret ownership metadata. */
  readonly metadata: EncryptedFileVaultEntryMetadata;
  /** Immutable expiry snapshot known when this entry was sealed. */
  readonly versionExpirations: Record<string, string>;
}

/** Durable encrypted-file vault entry envelope. */
export interface EncryptedFileVaultEntry {
  /** Store format version. */
  readonly schemaVersion: typeof RETAINED_FORMAT_VERSION;
  /** Vault reference id. */
  readonly referenceId: string;
  /** Material version. */
  readonly version: number;
  /** AEAD associated data. */
  readonly associatedData: EncryptedFileVaultEntryAssociatedData;
  /** Non-secret ownership metadata. */
  readonly metadata: EncryptedFileVaultEntryMetadata;
  /** Entry AEAD algorithm. */
  readonly algorithm: typeof ENCRYPTED_FILE_AEAD_ALGORITHM;
  /** Entry nonce. */
  readonly nonce: string;
  /** Entry ciphertext. */
  readonly ciphertext: string;
  /** Entry authentication tag. */
  readonly tag: string;
  /** Wrapped data-key metadata. */
  readonly dataKey: EncryptedFileVaultEntryDataKey;
  /** ISO timestamp for entry creation. */
  readonly createdAt: string;
}

/** Input used to read one encrypted-file vault entry envelope. */
export interface ReadEncryptedFileVaultEntryInput {
  /** Absolute encrypted-file vault store directory. */
  readonly storeDir: string;
  /** Vault reference id. */
  readonly referenceId: string;
  /** Material version. */
  readonly version: number;
  /** Exact canonical or interrupted-write source filename within the reference directory. */
  readonly sourceFileName?: string;
}

export function verifyEncryptedFileVaultKey(storeDir: string, masterKey: Uint8Array): void {
  const header = readEncryptedFileVaultStoreHeader(
    headerPath(assertEncryptedFileVaultDirectory(storeDir))
  );
  try {
    const verification = decryptAesGcm({
      associatedData: headerAssociatedDataBuffer(header.createdAt),
      ciphertext: '',
      key: masterKey,
      nonce: header.masterKeyVerification.nonce,
      tag: header.masterKeyVerification.tag,
    });

    verification.fill(0);
  } catch (cause) {
    throw invalidStoreFormatError('Encrypted-file vault master key failed authentication.', {
      cause,
    });
  }
}

export function readEncryptedFileVaultEntry(
  input: ReadEncryptedFileVaultEntryInput
): EncryptedFileVaultEntry {
  assertSafeReferenceId(input.referenceId);
  assertPositiveVersion(input.version);
  const path = entrySourcePath(input);

  return parseEntry(input, readEncryptedFileVaultText(path));
}

function parseEntry(input: ReadEncryptedFileVaultEntryInput, text: string) {
  const value: unknown = readRetainedV1(JSON.parse(text), (record) => record);
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      'algorithm',
      'associatedData',
      'ciphertext',
      'createdAt',
      'dataKey',
      'schemaVersion',
      'metadata',
      'nonce',
      'referenceId',
      'tag',
      'version',
    ])
  ) {
    throw invalidStoreFormatError('Encrypted-file vault entry is invalid.');
  }

  const entry = value as unknown as EncryptedFileVaultEntry;

  if (
    entry.referenceId !== input.referenceId ||
    entry.version !== input.version ||
    !isRecord(entry.associatedData) ||
    !hasExactKeys(entry.associatedData, [
      'createdAt',
      'metadata',
      'referenceId',
      'version',
      'versionExpirations',
    ]) ||
    entry.associatedData.referenceId !== input.referenceId ||
    entry.associatedData.version !== input.version
  ) {
    throw invalidStoreFormatError('Encrypted-file vault entry identity does not match its path.');
  }

  if (
    entry.algorithm !== ENCRYPTED_FILE_AEAD_ALGORITHM ||
    !isRecord(entry.dataKey) ||
    !hasExactKeys(entry.dataKey, ['algorithm', 'nonce', 'tag', 'wrapped']) ||
    entry.dataKey.algorithm !== ENCRYPTED_FILE_AEAD_ALGORITHM ||
    !isBase64(entry.ciphertext) ||
    !isBase64Bytes(entry.nonce, REQUIRED_NONCE_BYTES) ||
    !isBase64Bytes(entry.tag, REQUIRED_TAG_BYTES) ||
    !isBase64Bytes(entry.dataKey.nonce, REQUIRED_NONCE_BYTES) ||
    !isBase64Bytes(entry.dataKey.tag, REQUIRED_TAG_BYTES) ||
    !isBase64Bytes(entry.dataKey.wrapped, REQUIRED_KEY_BYTES)
  ) {
    throw invalidStoreFormatError('Unsupported encrypted-file vault entry algorithm.');
  }

  try {
    assertCanonicalTimestamp(entry.createdAt);
    assertVaultEntryMetadata(entry.metadata);
    assertVaultEntryMetadata(entry.associatedData.metadata);
    validateVersionExpirations(entry.associatedData.versionExpirations);
  } catch (cause) {
    throw invalidStoreFormatError('Encrypted-file vault entry metadata is invalid.', { cause });
  }

  if (
    entry.createdAt !== entry.associatedData.createdAt ||
    JSON.stringify(entry.metadata) !== JSON.stringify(entry.associatedData.metadata)
  ) {
    throw invalidStoreFormatError(
      'Encrypted-file vault entry metadata does not match associated data.'
    );
  }

  return entry;
}

export function openEncryptedFileVaultEntry(
  entry: EncryptedFileVaultEntry,
  masterKey: Uint8Array
): Uint8Array {
  assertMasterKey(masterKey);
  let dataKey: Buffer | undefined;

  try {
    dataKey = decryptAesGcm({
      ciphertext: entry.dataKey.wrapped,
      key: masterKey,
      nonce: entry.dataKey.nonce,
      associatedData: dataKeyAssociatedDataBuffer(entry.referenceId, entry.version),
      tag: entry.dataKey.tag,
    });

    return decryptAesGcm({
      ciphertext: entry.ciphertext,
      key: dataKey,
      nonce: entry.nonce,
      associatedData: entryAssociatedDataBuffer(entry.associatedData),
      tag: entry.tag,
    });
  } catch (error) {
    if (error instanceof VaultBackendError) {
      throw error;
    }

    throw invalidStoreFormatError('Encrypted-file vault entry failed authentication.', {
      cause: error,
    });
  } finally {
    dataKey?.fill(0);
  }
}

/**
 * Reads and validates one encrypted-file store header.
 *
 * @param path Header file path.
 * @returns Validated raw-key-file header.
 * @throws VaultBackendError when the header is unreadable or unsupported.
 */
function readEncryptedFileVaultStoreHeader(path: string): EncryptedFileVaultStoreHeader {
  let value: unknown;

  try {
    value = readRetainedV1(JSON.parse(readEncryptedFileVaultText(path)), (record) => record);
  } catch (cause) {
    throw invalidStoreFormatError('Encrypted-file vault header is invalid.', { cause });
  }

  if (
    !isRecord(value) ||
    !hasExactKeys(value, ['createdAt', 'schemaVersion', 'kdf', 'masterKeyVerification'])
  ) {
    throw invalidStoreFormatError('Encrypted-file vault header is invalid.');
  }

  const kdf = value.kdf;
  const verification = value.masterKeyVerification;

  if (
    typeof value.createdAt !== 'string' ||
    !Number.isFinite(Date.parse(value.createdAt)) ||
    !isRecord(kdf) ||
    !hasExactKeys(kdf, ['kind']) ||
    kdf.kind !== 'raw-key-file' ||
    !isRecord(verification) ||
    !hasExactKeys(verification, ['algorithm', 'nonce', 'tag']) ||
    verification.algorithm !== ENCRYPTED_FILE_AEAD_ALGORITHM ||
    !isBase64Bytes(verification.nonce, REQUIRED_NONCE_BYTES) ||
    !isBase64Bytes(verification.tag, REQUIRED_TAG_BYTES)
  ) {
    throw invalidStoreFormatError('Unsupported encrypted-file vault header format.');
  }

  return value as unknown as EncryptedFileVaultStoreHeader;
}

/**
 * Returns the store header path.
 *
 * @param storeDir Store directory.
 * @returns Header file path.
 */
function headerPath(storeDir: string): string {
  return join(storeDir, 'header.json');
}

/**
 * Resolves one exact canonical or interrupted-write entry source without following directories.
 *
 * @param input Entry identity, store root, and optional exact source filename.
 * @returns Validated source path inside the canonical reference directory.
 * @throws VaultBackendError when a directory or source filename is unsafe.
 */
function entrySourcePath(input: ReadEncryptedFileVaultEntryInput): string {
  const canonicalStoreDir = assertEncryptedFileVaultDirectory(input.storeDir);
  const entriesDir = assertEncryptedFileVaultDirectory(join(canonicalStoreDir, 'entries'));
  const referenceDirectory = assertEncryptedFileVaultDirectory(join(entriesDir, input.referenceId));
  const canonicalFileName = `${input.version}.enc`;
  const sourceFileName = input.sourceFileName ?? canonicalFileName;
  const tempMatch = new RegExp(
    `^\\.${input.version}\\.enc\\.([1-9][0-9]*)(?:\\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})?\\.tmp$`
  ).exec(sourceFileName);
  const tempPid = tempMatch ? Number(tempMatch[1]) : undefined;

  if (
    sourceFileName !== canonicalFileName &&
    (!tempMatch ||
      !Number.isSafeInteger(tempPid) ||
      tempPid === undefined ||
      tempPid < 1 ||
      String(tempPid) !== tempMatch[1])
  ) {
    throw invalidStoreFormatError('Encrypted-file vault entry source is invalid.');
  }

  return join(referenceDirectory, sourceFileName);
}

function headerAssociatedDataBuffer(createdAt: string): Buffer {
  return Buffer.from(
    JSON.stringify(
      writeRetainedV1({
        createdAt,
        kdf: { kind: 'raw-key-file' },
        purpose: 'openkit.encrypted-file.master-key-verification',
      })
    ),
    'utf8'
  );
}

/** Commits a Vault directory entry without following a link or exposing native errors. */
export function syncEncryptedFileVaultDirectory(path: string): void {
  try {
    if (typeof constants.O_NOFOLLOW !== 'number' || constants.O_NOFOLLOW === 0) {
      throw new Error('No-follow directory synchronization is unavailable.');
    }
    const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (!fstatSync(descriptor).isDirectory()) throw new Error('Invalid directory.');
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
  } catch (cause) {
    throw invalidStoreFormatError('Encrypted-file vault file could not be written securely.', {
      cause,
    });
  }
}

/**
 * Reads one exact owner-only regular Vault file through a no-follow descriptor.
 *
 * @param path File path beneath already validated Vault directories.
 * @returns UTF-8 file contents.
 * @throws When a file cannot be read safely. The owner waits for a later unlock.
 */
export function readEncryptedFileVaultText(path: string): string {
  let fileDescriptor: number | undefined;

  try {
    if (typeof constants.O_NOFOLLOW !== 'number' || constants.O_NOFOLLOW === 0) {
      throw new Error('Encrypted-file vault reads are unavailable on this platform.');
    }
    fileDescriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    assertEncryptedFileVaultDescriptor(fileDescriptor);
    return readFileSync(fileDescriptor, 'utf8');
  } finally {
    if (fileDescriptor !== undefined) {
      try {
        closeSync(fileDescriptor);
      } catch {
        // Every exposed failure remains redacted.
      }
    }
  }
}

/**
 * Validates the node type and exact mode for one already opened Vault file.
 *
 * @param fileDescriptor Open no-follow descriptor.
 * @throws When the descriptor is not an exact 0600 regular file.
 */
function assertEncryptedFileVaultDescriptor(fileDescriptor: number): void {
  const stats = fstatSync(fileDescriptor);

  if (!stats.isFile() || (stats.mode & 0o777) !== REQUIRED_STORE_FILE_MODE) {
    throw new Error('A legacy Vault file requires a regular owner-only file.');
  }
}

function decryptAesGcm(input: {
  readonly ciphertext: string;
  readonly key: Uint8Array;
  readonly nonce: string;
  readonly associatedData: Uint8Array;
  readonly tag: string;
}): Buffer {
  const nonce = Buffer.from(input.nonce, 'base64');
  const tag = Buffer.from(input.tag, 'base64');
  const ciphertext = Buffer.from(input.ciphertext, 'base64');
  let updated = Buffer.alloc(0);
  let finalized = Buffer.alloc(0);
  let plaintext: Buffer | undefined;

  try {
    const decipher = createDecipheriv(ENCRYPTED_FILE_AEAD_ALGORITHM, input.key, nonce);
    decipher.setAAD(input.associatedData);
    decipher.setAuthTag(tag);
    updated = decipher.update(ciphertext);
    finalized = decipher.final();
    plaintext = Buffer.concat([updated, finalized]);
    return Buffer.from(plaintext);
  } finally {
    nonce.fill(0);
    tag.fill(0);
    ciphertext.fill(0);
    updated.fill(0);
    finalized.fill(0);
    plaintext?.fill(0);
  }
}

/**
 * Builds AEAD associated data for one entry payload.
 *
 * @param associatedData Entry associated data.
 * @returns Stable associated data bytes.
 */
function entryAssociatedDataBuffer(associatedData: EncryptedFileVaultEntryAssociatedData): Buffer {
  return Buffer.from(JSON.stringify(associatedData), 'utf8');
}

/**
 * Builds AEAD associated data for one wrapped data key.
 *
 * @param referenceId Vault reference id.
 * @param version Material version.
 * @returns Stable associated data bytes.
 */
function dataKeyAssociatedDataBuffer(referenceId: string, version: number): Buffer {
  return Buffer.from(
    JSON.stringify({
      purpose: 'openkit.encrypted-file.data-key',
      referenceId,
      version,
    }),
    'utf8'
  );
}

/**
 * Checks whether a value is a plain record.
 *
 * @param value Candidate value.
 * @returns True when the value is a non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Checks whether a record has exactly the allowed keys.
 *
 * @param value Record to inspect.
 * @param keys Expected keys.
 * @returns True when no key is absent or extra.
 */
function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();

  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

/**
 * Checks one canonical base64 value for an exact decoded byte length.
 *
 * @param value Candidate base64 value.
 * @param byteLength Required decoded length.
 * @returns True when the value is canonical base64 with the requested length.
 */
function isBase64Bytes(value: unknown, byteLength: number): value is string {
  if (typeof value !== 'string') {
    return false;
  }

  const decoded = Buffer.from(value, 'base64');

  return decoded.byteLength === byteLength && decoded.toString('base64') === value;
}

/**
 * Checks whether a value is canonical base64.
 *
 * @param value Candidate encoded value.
 * @returns True when decoding and re-encoding preserves the value.
 */
function isBase64(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }

  return Buffer.from(value, 'base64').toString('base64') === value;
}

/**
 * Validates and returns one exact version-expiration map.
 *
 * @param value Candidate expiration map.
 * @returns Validated canonical expiration map.
 * @throws VaultBackendError when a version key or timestamp is invalid.
 */
function validateVersionExpirations(value: unknown): Record<string, string> {
  if (!isRecord(value)) {
    throw invalidStoreFormatError('Encrypted-file vault version expirations are invalid.');
  }

  for (const [version, expiresAt] of Object.entries(value)) {
    const numericVersion = Number(version);
    if (
      !/^[1-9][0-9]*$/.test(version) ||
      !Number.isSafeInteger(numericVersion) ||
      numericVersion < 1 ||
      String(numericVersion) !== version ||
      typeof expiresAt !== 'string'
    ) {
      throw invalidStoreFormatError('Encrypted-file vault version expirations are invalid.');
    }
    assertCanonicalTimestamp(expiresAt);
  }

  return value as Record<string, string>;
}

/**
 * Validates one canonical UTC ISO timestamp.
 *
 * @param value Candidate timestamp.
 * @throws VaultBackendError when the value is not canonical UTC ISO.
 */
function assertCanonicalTimestamp(value: unknown): asserts value is string {
  if (
    typeof value !== 'string' ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString() !== value
  ) {
    throw invalidStoreFormatError('Encrypted-file vault timestamp is invalid.');
  }
}

/**
 * Validates raw encrypted-file master key length.
 *
 * @param masterKey Raw master key bytes.
 * @throws VaultBackendError when the key is not exactly 32 bytes.
 */
function assertMasterKey(masterKey: Uint8Array): void {
  if (masterKey.byteLength !== REQUIRED_KEY_BYTES) {
    throw invalidStoreFormatError('Encrypted-file vault master key must be 32 bytes.');
  }
}

/**
 * Validates a vault reference id for path use.
 *
 * @param referenceId Vault reference id.
 * @throws VaultBackendError when the reference id is unsafe.
 */
function assertSafeReferenceId(referenceId: string): void {
  if (!isEntityId('vault', referenceId) || !SAFE_REFERENCE_ID_PATTERN.test(referenceId)) {
    throw invalidStoreFormatError('Vault reference id is not safe for encrypted-file store paths.');
  }
}

/**
 * Validates an entry version.
 *
 * @param version Entry version.
 * @throws VaultBackendError when the version is invalid.
 */
function assertPositiveVersion(version: number): void {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw invalidStoreFormatError('Vault entry version must be a positive integer.');
  }
}

/**
 * Creates a redacted backend error for invalid encrypted-file store formats.
 *
 * @param message Redacted diagnostic message.
 * @returns Typed vault backend error.
 */
function invalidStoreFormatError(message: string, options?: ErrorOptions): VaultBackendError {
  return new VaultBackendError('backend-unavailable', message, options);
}
