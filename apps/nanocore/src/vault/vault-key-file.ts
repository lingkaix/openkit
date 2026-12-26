import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';

import { VaultBackendError } from './vault-backend.js';

/** Required byte length for raw encrypted-file vault master keys. */
const RAW_KEY_BYTE_LENGTH = 32;

/** Required permission bits for encrypted-file vault key files. */
const REQUIRED_KEY_FILE_MODE = 0o600;

/** Closed posture state for a configured Vault key file. */
export type VaultKeyFileModeState =
  | 'ok'
  | 'invalid-mode'
  | 'wrong-owner'
  | 'inside-data-root'
  | 'symlink'
  | 'not-regular-file'
  | 'missing'
  | 'unreadable'
  | 'unsupported-platform';

/** Non-secret key-file permission observation sharing boot validation rules. */
export interface VaultKeyFileModeInspection {
  readonly state: VaultKeyFileModeState;
  readonly observedMode: string | null;
}

const formatOctalMode = (mode: number | bigint) =>
  `0${(Number(mode) & 0o777).toString(8).padStart(3, '0')}`;

type KeyFileFailure = {
  readonly ok: false;
  readonly state: Exclude<VaultKeyFileModeState, 'ok'>;
  readonly observedMode: string | null;
  readonly message: string;
  readonly cause?: unknown;
};

type OpenedKeyFile =
  | { readonly ok: true; readonly fd: number; readonly observedMode: string }
  | KeyFileFailure;

const fail = (
  state: KeyFileFailure['state'],
  observedMode: string | null,
  message: string,
  cause?: unknown
): KeyFileFailure => ({ ok: false, state, observedMode, message, cause });

const UNREADABLE_MSG = 'Vault key file could not be loaded securely.';

/** Validates and opens the configured Vault key file once; caller owns closing `fd`. */
function openValidatedEncryptedFileVaultKeyFile(input: {
  readonly dataRoot: string;
  readonly keyFilePath: string;
}): OpenedKeyFile {
  if (
    !isAbsolute(input.dataRoot) ||
    !isAbsolute(input.keyFilePath) ||
    typeof process.geteuid !== 'function' ||
    typeof constants.O_NOFOLLOW !== 'number' ||
    constants.O_NOFOLLOW === 0
  ) {
    return fail(
      'unsupported-platform',
      null,
      'Vault key file cannot be loaded securely on this platform.'
    );
  }

  let fileDescriptor: number | undefined;
  let observedMode: string | null = null;
  try {
    fileDescriptor = openSync(input.keyFilePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stats = fstatSync(fileDescriptor, { bigint: true });
    observedMode = formatOctalMode(stats.mode);
    if (!stats.isFile())
      return fail('not-regular-file', observedMode, 'Vault key source must be a regular file.');
    if ((stats.mode & 0o777n) !== BigInt(REQUIRED_KEY_FILE_MODE))
      return fail('invalid-mode', observedMode, 'Vault key file must use 0600 permissions.');
    if (stats.uid !== BigInt(process.geteuid()))
      return fail('wrong-owner', observedMode, 'Vault key file must be owned by the current user.');

    const canonicalDataRoot = realpathSync(input.dataRoot);
    const canonicalKeyFile = realpathSync(input.keyFilePath);
    const canonicalKeyStats = statSync(canonicalKeyFile, { bigint: true });
    const relativeKeyPath = relative(canonicalDataRoot, canonicalKeyFile);
    if (canonicalKeyStats.dev !== stats.dev || canonicalKeyStats.ino !== stats.ino)
      return fail('unreadable', observedMode, 'Vault key file identity changed during validation.');
    if (
      relativeKeyPath === '' ||
      (relativeKeyPath !== '..' &&
        !relativeKeyPath.startsWith(`..${sep}`) &&
        !isAbsolute(relativeKeyPath))
    ) {
      return fail(
        'inside-data-root',
        observedMode,
        'Vault key file must remain outside the Data Root.'
      );
    }

    const fd = fileDescriptor;
    fileDescriptor = undefined;
    return { ok: true, fd, observedMode };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') return fail('missing', null, UNREADABLE_MSG, error);
    if (code === 'ELOOP') return fail('symlink', null, UNREADABLE_MSG, error);
    try {
      const linkStats = lstatSync(input.keyFilePath);
      if (linkStats.isSymbolicLink()) return fail('symlink', null, UNREADABLE_MSG, error);
      observedMode = formatOctalMode(linkStats.mode);
      if (!linkStats.isFile())
        return fail(
          'not-regular-file',
          observedMode,
          'Vault key source must be a regular file.',
          error
        );
    } catch {
      // Keep the descriptor failure classification when lstat also fails.
    }
    return fail('unreadable', observedMode, UNREADABLE_MSG, error);
  } finally {
    if (fileDescriptor !== undefined) {
      try {
        closeSync(fileDescriptor);
      } catch {
        // The descriptor is process-local and every exposed failure remains redacted.
      }
    }
  }
}

/**
 * Inspects the configured Vault key file permissions using the exact boot check without reading key bytes.
 */
export function inspectEncryptedFileVaultKeyFileMode(input: {
  readonly dataRoot: string;
  readonly keyFilePath: string;
}): VaultKeyFileModeInspection {
  const opened = openValidatedEncryptedFileVaultKeyFile(input);
  if (!opened.ok) {
    return { state: opened.state, observedMode: opened.observedMode };
  }
  try {
    const stats = fstatSync(opened.fd, { bigint: true });
    if (stats.size !== BigInt(RAW_KEY_BYTE_LENGTH)) {
      return { state: 'unreadable', observedMode: opened.observedMode };
    }
    return { state: 'ok', observedMode: opened.observedMode };
  } catch {
    return { state: 'unreadable', observedMode: opened.observedMode };
  } finally {
    try {
      closeSync(opened.fd);
    } catch {
      // Process-local descriptor cleanup stays redacted.
    }
  }
}

/**
 * Loads a raw encrypted-file vault master key from an owner-only key file.
 *
 * @param input Absolute Data Root path and absolute external key-file path.
 * @returns Raw 32-byte master key.
 * @throws VaultBackendError when either configured path is not absolute or the canonical key is not external to the canonical Data Root.
 * @throws VaultBackendError when descriptor and canonical identities differ or the key source is not a current-owner regular exact-0600 file containing exactly 32 bytes.
 */
export function loadEncryptedFileVaultKeyFile(input: {
  readonly dataRoot: string;
  readonly keyFilePath: string;
}): Buffer {
  const opened = openValidatedEncryptedFileVaultKeyFile(input);
  if (!opened.ok) {
    throw invalidKeyFileError(
      opened.message,
      opened.cause === undefined ? undefined : { cause: opened.cause }
    );
  }

  const readBuffer = Buffer.alloc(RAW_KEY_BYTE_LENGTH + 1);
  try {
    let bytesRead = 0;

    while (bytesRead < readBuffer.byteLength) {
      const count = readSync(
        opened.fd,
        readBuffer,
        bytesRead,
        readBuffer.byteLength - bytesRead,
        bytesRead
      );

      if (count === 0) {
        break;
      }
      bytesRead += count;
    }

    if (bytesRead !== RAW_KEY_BYTE_LENGTH) {
      throw invalidKeyFileError('Vault key file must contain exactly 32 bytes.');
    }

    return Buffer.from(readBuffer.subarray(0, RAW_KEY_BYTE_LENGTH));
  } catch (error) {
    if (error instanceof VaultBackendError) {
      throw error;
    }

    throw invalidKeyFileError('Vault key file could not be loaded securely.', { cause: error });
  } finally {
    readBuffer.fill(0);

    try {
      closeSync(opened.fd);
    } catch {
      // The descriptor is process-local and every exposed failure remains redacted.
    }
  }
}

/**
 * Creates a redacted backend error for invalid key file sources.
 *
 * @param message Redacted diagnostic message.
 * @returns Typed vault backend error.
 */
function invalidKeyFileError(message: string, options?: ErrorOptions): VaultBackendError {
  return new VaultBackendError('backend-unavailable', message, options);
}
