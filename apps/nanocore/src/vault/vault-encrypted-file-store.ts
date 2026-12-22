import {
  createCipheriv,
  createDecipheriv,
  randomBytes as nodeRandomBytes,
  randomUUID,
} from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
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
import {
  assertEncryptedFileVaultDirectory,
  assertEncryptedFileVaultDirectoryAsync,
  ensureEncryptedFileVaultChildDirectory,
  ensureEncryptedFileVaultStoreDirectory,
} from './vault-store-directory.js';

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

/** Random byte source used by encrypted-file seal operations. */
type RandomBytes = (size: number) => Buffer;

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

/** Input used to write one encrypted-file vault entry envelope. */
export interface WriteEncryptedFileVaultEntryInput {
  /** Absolute encrypted-file vault store directory. */
  readonly storeDir: string;
  /** Vault reference id. */
  readonly referenceId: string;
  /** Material version. */
  readonly version: number;
  /** Non-secret ownership metadata. */
  readonly metadata: EncryptedFileVaultEntryMetadata;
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
  /** Immutable expiry snapshot known when this entry was sealed. */
  readonly versionExpirations?: Record<string, string>;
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

/** Input used to seal one encrypted-file vault entry. */
export interface SealEncryptedFileVaultEntryInput {
  /** Absolute encrypted-file vault store directory. */
  readonly storeDir: string;
  /** Vault reference id. */
  readonly referenceId: string;
  /** Material version. */
  readonly version: number;
  /** Non-secret ownership metadata. */
  readonly metadata: EncryptedFileVaultEntryMetadata;
  /** Secret material to seal. */
  readonly material: string | Uint8Array;
  /** Raw 32-byte master key used to wrap the per-entry data key. */
  readonly masterKey: Uint8Array;
  /** ISO timestamp for entry creation. */
  readonly createdAt: string;
  /** Immutable expiry snapshot known when this entry was sealed. */
  readonly versionExpirations?: Record<string, string>;
  /** Optional deterministic byte source for tests. */
  readonly randomBytes?: RandomBytes;
}

/** Input used to open one encrypted-file vault entry. */
export interface OpenEncryptedFileVaultEntryInput {
  /** Absolute encrypted-file vault store directory. */
  readonly storeDir: string;
  /** Vault reference id. */
  readonly referenceId: string;
  /** Material version. */
  readonly version: number;
  /** Raw 32-byte master key used to unwrap the per-entry data key. */
  readonly masterKey: Uint8Array;
  /** Exact canonical or interrupted-write source filename within the reference directory. */
  readonly sourceFileName?: string;
}

/**
 * Initializes or verifies the encrypted-file store master-key header.
 *
 * @param input Store directory and owned master key.
 * @returns Canonical validated store directory retained by the backend.
 * @throws VaultBackendError when the store is unsafe, malformed, or authenticated by another key.
 */
export function initializeOrVerifyEncryptedFileVaultStore(input: {
  readonly masterKey: Uint8Array;
  readonly storeDir: string;
}): string {
  assertMasterKey(input.masterKey);
  const ensured = ensureEncryptedFileVaultStoreDirectory({ storeDir: input.storeDir });
  const canonicalStoreDir = assertEncryptedFileVaultDirectory(ensured.storeDir);
  syncEncryptedFileVaultDirectory(dirname(canonicalStoreDir));
  const path = headerPath(canonicalStoreDir);

  if (!existsSync(path)) {
    if (readdirSync(canonicalStoreDir).length > 0) {
      throw invalidStoreFormatError(
        'Encrypted-file vault header is missing from a non-empty store.'
      );
    }

    const createdAt = new Date().toISOString();
    const nonce = nodeRandomBytes(REQUIRED_NONCE_BYTES);

    try {
      const verification = encryptAesGcm(
        Buffer.alloc(0),
        input.masterKey,
        nonce,
        headerAssociatedDataBuffer(createdAt)
      );
      const header = writeRetainedV1<Omit<EncryptedFileVaultStoreHeader, 'schemaVersion'>>({
        createdAt,
        kdf: { kind: 'raw-key-file' },
        masterKeyVerification: {
          algorithm: ENCRYPTED_FILE_AEAD_ALGORITHM,
          nonce: nonce.toString('base64'),
          tag: verification.tag,
        },
      });

      writeEncryptedFileVaultJsonAtomically(path, header);
    } catch (error) {
      if (error instanceof VaultBackendError) {
        throw error;
      }

      throw invalidStoreFormatError('Encrypted-file vault header could not be initialized.', {
        cause: error,
      });
    } finally {
      nonce.fill(0);
    }
    return canonicalStoreDir;
  }

  verifyEncryptedFileVaultKey(canonicalStoreDir, input.masterKey);
  // Authentication alone does not commit a header left visible by a failed rename acknowledgement.
  syncEncryptedFileVaultDirectory(canonicalStoreDir);
  return canonicalStoreDir;
}

/** Authenticate an existing store without creating it or changing its lock state. */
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

/**
 * Writes one encrypted-file vault entry envelope.
 *
 * @param input Entry envelope fields and store directory.
 * @returns Written entry envelope.
 */
export function writeEncryptedFileVaultEntry(
  input: WriteEncryptedFileVaultEntryInput
): EncryptedFileVaultEntry {
  const canonicalStoreDir = assertEncryptedFileVaultDirectory(input.storeDir);
  assertSafeReferenceId(input.referenceId);
  assertPositiveVersion(input.version);
  assertCanonicalTimestamp(input.createdAt);
  assertVaultEntryMetadata(input.metadata);
  const versionExpirations = validateVersionExpirations(input.versionExpirations ?? {});

  const entry = writeRetainedV1<Omit<EncryptedFileVaultEntry, 'schemaVersion'>>({
    algorithm: ENCRYPTED_FILE_AEAD_ALGORITHM,
    associatedData: {
      createdAt: input.createdAt,
      metadata: input.metadata,
      referenceId: input.referenceId,
      version: input.version,
      versionExpirations,
    },
    ciphertext: input.ciphertext,
    createdAt: input.createdAt,
    dataKey: input.dataKey,
    metadata: input.metadata,
    nonce: input.nonce,
    referenceId: input.referenceId,
    tag: input.tag,
    version: input.version,
  });
  const entriesDir = ensureEncryptedFileVaultChildDirectory({
    childName: 'entries',
    parentDir: canonicalStoreDir,
  });
  const referenceDirectory = ensureEncryptedFileVaultChildDirectory({
    childName: input.referenceId,
    parentDir: entriesDir,
  });
  const path = join(referenceDirectory, `${input.version}.enc`);

  if (existsSync(path)) {
    throw invalidStoreFormatError('Encrypted-file vault entry version already exists.');
  }

  writeEncryptedFileVaultJsonAtomically(path, entry);
  syncEncryptedFileVaultDirectory(entriesDir);
  syncEncryptedFileVaultDirectory(canonicalStoreDir);
  return entry;
}

/**
 * Reads one encrypted-file vault entry envelope.
 *
 * @param input Entry identity and store directory.
 * @returns Parsed entry envelope.
 * @throws VaultBackendError when the envelope is invalid or not bound to the requested identity.
 */
function parseEncryptedFileVaultEntryText(
  rawText: string,
  input: Pick<ReadEncryptedFileVaultEntryInput, 'referenceId' | 'version'>
): EncryptedFileVaultEntry {
  let value: unknown;

  try {
    value = readRetainedV1(JSON.parse(rawText), (record) => record);
  } catch (cause) {
    throw invalidStoreFormatError('Encrypted-file vault entry is invalid.', { cause });
  }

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

export function readEncryptedFileVaultEntry(
  input: ReadEncryptedFileVaultEntryInput
): EncryptedFileVaultEntry {
  assertSafeReferenceId(input.referenceId);
  assertPositiveVersion(input.version);
  const path = entrySourcePath(input);
  return parseEncryptedFileVaultEntryText(readEncryptedFileVaultText(path), input);
}

/** Reads and validates one encrypted-file vault entry envelope asynchronously off Main. */
export async function readEncryptedFileVaultEntryAsync(
  input: ReadEncryptedFileVaultEntryInput
): Promise<EncryptedFileVaultEntry> {
  assertSafeReferenceId(input.referenceId);
  assertPositiveVersion(input.version);
  const path = await entrySourcePathAsync(input);
  return parseEncryptedFileVaultEntryText(await readEncryptedFileVaultTextAsync(path), input);
}

/**
 * Seals one secret material value into an encrypted-file vault entry.
 *
 * @param input Secret material, master key, metadata, and target identity.
 * @returns Written encrypted entry envelope.
 * @throws VaultBackendError when key material or entry identity is invalid.
 */
export function sealEncryptedFileVaultEntry(
  input: SealEncryptedFileVaultEntryInput
): EncryptedFileVaultEntry {
  assertMasterKey(input.masterKey);

  const randomBytes = input.randomBytes ?? nodeRandomBytes;
  const dataKey = randomBytes(REQUIRED_KEY_BYTES);
  const material = Buffer.from(input.material);
  let entryNonce: Buffer | undefined;
  let wrapNonce: Buffer | undefined;

  try {
    entryNonce = randomBytes(REQUIRED_NONCE_BYTES);
    wrapNonce = randomBytes(REQUIRED_NONCE_BYTES);
    const associatedData = entryAssociatedDataBuffer({
      createdAt: input.createdAt,
      metadata: input.metadata,
      referenceId: input.referenceId,
      version: input.version,
      versionExpirations: input.versionExpirations ?? {},
    });
    const sealed = encryptAesGcm(material, dataKey, entryNonce, associatedData);
    const wrapped = encryptAesGcm(
      dataKey,
      input.masterKey,
      wrapNonce,
      dataKeyAssociatedDataBuffer(input.referenceId, input.version)
    );

    return writeEncryptedFileVaultEntry({
      ciphertext: sealed.ciphertext,
      createdAt: input.createdAt,
      dataKey: {
        algorithm: ENCRYPTED_FILE_AEAD_ALGORITHM,
        nonce: wrapNonce.toString('base64'),
        tag: wrapped.tag,
        wrapped: wrapped.ciphertext,
      },
      metadata: input.metadata,
      nonce: entryNonce.toString('base64'),
      referenceId: input.referenceId,
      storeDir: input.storeDir,
      tag: sealed.tag,
      version: input.version,
      versionExpirations: input.versionExpirations ?? {},
    });
  } finally {
    dataKey.fill(0);
    material.fill(0);
    entryNonce?.fill(0);
    wrapNonce?.fill(0);
  }
}

/**
 * Opens one encrypted-file vault entry into secret material bytes.
 *
 * @param input Entry identity, store directory, and master key.
 * @returns Secret material bytes.
 * @throws VaultBackendError when authentication fails or key material is invalid.
 */
function decryptEncryptedFileVaultEntry(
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

export function openEncryptedFileVaultEntry(input: OpenEncryptedFileVaultEntryInput): Uint8Array {
  assertMasterKey(input.masterKey);
  const entry = readEncryptedFileVaultEntry(input);
  return decryptEncryptedFileVaultEntry(entry, input.masterKey);
}

/** Authenticates one encrypted-file vault entry asynchronously without retaining plaintext. */
export async function authenticateEncryptedFileVaultEntryAsync(
  input: OpenEncryptedFileVaultEntryInput
): Promise<EncryptedFileVaultEntry> {
  assertMasterKey(input.masterKey);
  const entry = await readEncryptedFileVaultEntryAsync(input);
  const material = decryptEncryptedFileVaultEntry(entry, input.masterKey);
  material.fill(0);
  return entry;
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
function resolveEntrySourceFileName(input: ReadEncryptedFileVaultEntryInput): string {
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

  return sourceFileName;
}

function entrySourcePath(input: ReadEncryptedFileVaultEntryInput): string {
  const canonicalStoreDir = assertEncryptedFileVaultDirectory(input.storeDir);
  const entriesDir = assertEncryptedFileVaultDirectory(join(canonicalStoreDir, 'entries'));
  const referenceDirectory = assertEncryptedFileVaultDirectory(join(entriesDir, input.referenceId));
  return join(referenceDirectory, resolveEntrySourceFileName(input));
}

async function entrySourcePathAsync(input: ReadEncryptedFileVaultEntryInput): Promise<string> {
  const canonicalStoreDir = await assertEncryptedFileVaultDirectoryAsync(input.storeDir);
  const entriesDir = await assertEncryptedFileVaultDirectoryAsync(
    join(canonicalStoreDir, 'entries')
  );
  const referenceDirectory = await assertEncryptedFileVaultDirectoryAsync(
    join(entriesDir, input.referenceId)
  );
  return join(referenceDirectory, resolveEntrySourceFileName(input));
}

/**
 * Builds fixed associated data for master-key verification.
 *
 * @param createdAt Authenticated header creation timestamp.
 * @returns Stable non-secret header metadata bytes.
 */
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

/**
 * Writes one JSON file through a same-directory temp file and atomic rename.
 *
 * @param path Target path.
 * @param value JSON-serializable value.
 */
export function writeEncryptedFileVaultJsonAtomically(path: string, value: unknown): void {
  // A fresh nonce prevents a restarted process from colliding with its earlier temporary.
  const tempPath = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  let fileDescriptor: number | undefined;

  try {
    assertEncryptedFileVaultDirectory(dirname(path));
    if (pathExistsWithoutFollowing(path)) {
      assertEncryptedFileVaultRegularFile(path);
    }
    if (typeof constants.O_NOFOLLOW !== 'number' || constants.O_NOFOLLOW === 0) {
      throw invalidStoreFormatError(
        'Encrypted-file vault writes are unavailable on this platform.'
      );
    }

    fileDescriptor = openSync(
      tempPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      REQUIRED_STORE_FILE_MODE
    );
    fchmodSync(fileDescriptor, REQUIRED_STORE_FILE_MODE);
    writeFileSync(fileDescriptor, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fsyncSync(fileDescriptor);
    closeSync(fileDescriptor);
    fileDescriptor = undefined;
    renameSync(tempPath, path);
    syncEncryptedFileVaultDirectory(dirname(path));
  } catch (error) {
    if (error instanceof VaultBackendError) {
      throw error;
    }
    throw invalidStoreFormatError('Encrypted-file vault file could not be written securely.', {
      cause: error,
    });
  } finally {
    if (fileDescriptor !== undefined) {
      try {
        closeSync(fileDescriptor);
      } catch {
        // Every exposed failure remains redacted and the owned temp stays fail-closed.
      }
    }
  }
}

/** Commits a Vault directory entry without following a link or exposing native errors. */
function syncEncryptedFileVaultDirectory(path: string): void {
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
 * @throws VaultBackendError when the file is a symlink, wrong node type, or not mode 0600.
 */
export function readEncryptedFileVaultText(path: string): string {
  let fileDescriptor: number | undefined;

  try {
    if (typeof constants.O_NOFOLLOW !== 'number' || constants.O_NOFOLLOW === 0) {
      throw invalidStoreFormatError('Encrypted-file vault reads are unavailable on this platform.');
    }
    fileDescriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    assertEncryptedFileVaultDescriptor(fileDescriptor);
    return readFileSync(fileDescriptor, 'utf8');
  } catch (error) {
    if (error instanceof VaultBackendError) {
      throw error;
    }
    throw invalidStoreFormatError('Encrypted-file vault file could not be read securely.', {
      cause: error,
    });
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
 * Validates one exact owner-only regular Vault file without following a leaf symlink.
 *
 * @param path File path beneath already validated Vault directories.
 * @throws VaultBackendError when the file is a symlink, wrong node type, or not mode 0600.
 */
export function assertEncryptedFileVaultRegularFile(path: string): void {
  let fileDescriptor: number | undefined;

  try {
    if (typeof constants.O_NOFOLLOW !== 'number' || constants.O_NOFOLLOW === 0) {
      throw invalidStoreFormatError('Encrypted-file vault reads are unavailable on this platform.');
    }
    fileDescriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    assertEncryptedFileVaultDescriptor(fileDescriptor);
  } catch (error) {
    if (error instanceof VaultBackendError) {
      throw error;
    }
    throw invalidStoreFormatError('Encrypted-file vault file could not be validated securely.', {
      cause: error,
    });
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
 * @throws VaultBackendError when the descriptor is not an exact 0600 regular file.
 */
function assertEncryptedFileVaultDescriptor(fileDescriptor: number): void {
  const stats = fstatSync(fileDescriptor);

  if (!stats.isFile() || (stats.mode & 0o777) !== REQUIRED_STORE_FILE_MODE) {
    throw invalidStoreFormatError('Encrypted-file vault file must be a regular 0600 file.');
  }
}

/** Reads one exact owner-only regular Vault file asynchronously through a no-follow descriptor. */
export async function readEncryptedFileVaultTextAsync(path: string): Promise<string> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;

  try {
    if (typeof constants.O_NOFOLLOW !== 'number' || constants.O_NOFOLLOW === 0) {
      throw invalidStoreFormatError('Encrypted-file vault reads are unavailable on this platform.');
    }
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stats = await handle.stat();
    if (!stats.isFile() || (stats.mode & 0o777) !== REQUIRED_STORE_FILE_MODE) {
      throw invalidStoreFormatError('Encrypted-file vault file must be a regular 0600 file.');
    }
    return await handle.readFile({ encoding: 'utf8' });
  } catch (error) {
    if (error instanceof VaultBackendError) {
      throw error;
    }
    throw new VaultBackendError(
      'backend-unavailable',
      'Encrypted-file vault file could not be read securely.',
      { cause: error }
    );
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // Every exposed failure remains redacted.
      }
    }
  }
}

/** Validates one exact owner-only regular Vault file asynchronously without following a leaf symlink. */
export async function assertEncryptedFileVaultRegularFileAsync(path: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;

  try {
    if (typeof constants.O_NOFOLLOW !== 'number' || constants.O_NOFOLLOW === 0) {
      throw invalidStoreFormatError('Encrypted-file vault reads are unavailable on this platform.');
    }
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stats = await handle.stat();
    if (!stats.isFile() || (stats.mode & 0o777) !== REQUIRED_STORE_FILE_MODE) {
      throw invalidStoreFormatError('Encrypted-file vault file must be a regular 0600 file.');
    }
  } catch (error) {
    if (error instanceof VaultBackendError) {
      throw error;
    }
    throw new VaultBackendError(
      'backend-unavailable',
      'Encrypted-file vault file could not be validated securely.',
      { cause: error }
    );
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // Every exposed failure remains redacted.
      }
    }
  }
}

/**
 * Checks path existence without following a leaf symlink.
 *
 * @param path Candidate path.
 * @returns True when any filesystem node occupies the path.
 */
function pathExistsWithoutFollowing(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (isMissingPathError(error)) {
      return false;
    }
    throw error;
  }
}

/**
 * Checks whether one filesystem failure reports a missing path.
 *
 * @param error Candidate filesystem failure.
 * @returns True only for ENOENT failures.
 */
function isMissingPathError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { readonly code?: unknown }).code === 'ENOENT'
  );
}

/**
 * Encrypts one value with AES-256-GCM.
 *
 * @param plaintext Plaintext bytes.
 * @param key Raw 32-byte key.
 * @param nonce Raw nonce bytes.
 * @param associatedData AEAD associated data.
 * @returns Base64 ciphertext and tag.
 */
function encryptAesGcm(
  plaintext: Uint8Array,
  key: Uint8Array,
  nonce: Uint8Array,
  associatedData: Uint8Array
): { ciphertext: string; tag: string } {
  const cipher = createCipheriv(ENCRYPTED_FILE_AEAD_ALGORITHM, key, nonce);
  cipher.setAAD(associatedData);

  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);

  return {
    ciphertext: ciphertext.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
  };
}

/**
 * Decrypts one AES-256-GCM value.
 *
 * @param input Base64 ciphertext, key, nonce, associated data, and tag.
 * @returns Plaintext bytes.
 */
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
