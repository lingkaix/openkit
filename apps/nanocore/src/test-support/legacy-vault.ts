import { createCipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { allocateEntityId, writeRetainedV1 } from '@openkit/protocol';
import type { VaultEntryMetadata } from '../vault/vault-backend.js';

const createdAt = '2026-12-01T00:00:00.000Z';
const algorithm = 'aes-256-gcm';
function envelope(key: Buffer, bytes: Buffer, context: object) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv(algorithm, key, nonce);
  cipher.setAAD(Buffer.from(JSON.stringify(context)));
  const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final()]).toString('base64');
  return {
    algorithm,
    nonce: nonce.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext,
  };
}
function write(path: string, value: object) {
  writeFileSync(path, JSON.stringify(writeRetainedV1(value)), { mode: 0o600 });
}

/** The last format before owner databases held values. This fixture uses independent, synthetic bytes. */
export function oldSecretFiles(
  dataRoot: string,
  key: Buffer,
  metadata: VaultEntryMetadata,
  options: {
    withdrawn?: boolean;
    grace?: string;
    prepared?: boolean;
    second?: 'prepared' | 'ahead';
    material?: Buffer;
  } = {}
) {
  const root = join(dataRoot, 'server', 'vault');
  const referenceId = allocateEntityId('vault');
  const dir = join(root, 'entries', referenceId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const header = join(root, 'header.json');
  if (!existsSync(header)) {
    const kdf = { kind: 'raw-key-file' };
    const { nonce, tag } = envelope(
      key,
      Buffer.alloc(0),
      writeRetainedV1({ createdAt, kdf, purpose: 'openkit.encrypted-file.master-key-verification' })
    );
    write(header, { createdAt, kdf, masterKeyVerification: { algorithm, nonce, tag } });
  }
  const material = options.material ?? randomBytes(173);
  const version = options.grace ? 2 : 1;
  const versionExpirations = options.grace ? { '1': options.grace } : {};
  const file = join(dir, `${version}.enc`);
  function writeVersion(file: string, version: number, versionExpirations: object) {
    const associatedData = { createdAt, metadata, referenceId, version, versionExpirations };
    const dataKey = randomBytes(32);
    const { ciphertext: wrapped, ...wrap } = envelope(key, dataKey, {
      purpose: 'openkit.encrypted-file.data-key',
      referenceId,
      version,
    });
    write(file, {
      metadata,
      referenceId,
      createdAt,
      version,
      associatedData,
      dataKey: { ...wrap, wrapped },
      ...envelope(dataKey, material, associatedData),
    });
  }
  if (!options.withdrawn) writeVersion(file, version, versionExpirations);
  if (options.second) writeVersion(join(dir, '2.enc'), 2, { '1': createdAt });
  const ahead = options.second === 'ahead';
  if (!options.prepared)
    write(join(dir, 'state.json'), {
      metadata,
      referenceId,
      versionCount: ahead ? 2 : version,
      currentVersion: ahead ? 2 : version,
      revoked: !!options.withdrawn,
      updatedAt: createdAt,
      versionExpirations: ahead ? { '1': createdAt } : versionExpirations,
    });
  const { providerSubscriptionAccount: _pair, ...ownerId } = metadata;
  return {
    input: { referenceId, owner: ownerId },
    root,
    header,
    dir,
    file,
    material,
    version,
    createdAt,
  };
}
