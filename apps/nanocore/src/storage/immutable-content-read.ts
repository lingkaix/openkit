import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ContentReferenceSchema } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import type { ContentOwner } from './content-body.js';

/** Mount descriptor accepted by immutable content readers (backend-evidence or knowledge-content). */
export interface ImmutableContentMount {
  readonly root: string;
  readonly knowledgeBaseId: string | null;
  readonly mount: string;
}

/** Reads exact immutable bytes through one trusted product mount and owner binding. */
export function readImmutableContentBytes(
  mount: ImmutableContentMount,
  owner: ContentOwner,
  content: { readonly reference: unknown; readonly byteLength: number },
  requiredByteCap: number
): Uint8Array {
  const reference = ContentReferenceSchema.parse(content.reference);
  if (
    reference.range !== null ||
    reference.availability !== 'available' ||
    reference.knowledgeBaseId !== mount.knowledgeBaseId ||
    reference.locator.mount !== mount.mount ||
    !isDeepStrictEqual(reference.locator.ownerScope, owner) ||
    !Number.isSafeInteger(content.byteLength) ||
    content.byteLength < 0 ||
    content.byteLength > requiredByteCap
  )
    throw new Error('Control product immutable binding is recovery_required.');
  const root = realpathSync(mount.root);
  if (root !== resolve(mount.root))
    throw new Error('Control product immutable mount is recovery_required.');
  const path = resolve(root, reference.locator.path);
  const rel = relative(root, path);
  if (
    !rel ||
    rel.startsWith('..') ||
    isAbsolute(rel) ||
    realpathSync(dirname(path)) !== dirname(path)
  )
    throw new Error('Control product immutable path is recovery_required.');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== content.byteLength)
      throw new Error('Control product immutable size is recovery_required.');
    const bytes = readFileSync(fd);
    if (`sha256:${sha256Hex(bytes)}` !== reference.contentDigest)
      throw new Error('Control product immutable digest is recovery_required.');
    return bytes;
  } finally {
    closeSync(fd);
  }
}

/** Reads exact immutable bytes off-loop with whole-file EOF, stat, named-identity, and incremental SHA-256 verification. */
export async function readImmutableContentBytesAsync(
  mount: ImmutableContentMount,
  owner: ContentOwner,
  content: { readonly reference: unknown; readonly byteLength: number },
  requiredByteCap: number,
  signal?: AbortSignal
): Promise<Uint8Array> {
  signal?.throwIfAborted();
  const reference = ContentReferenceSchema.parse(content.reference);
  const length = content.byteLength;
  if (
    reference.range !== null ||
    reference.availability !== 'available' ||
    reference.knowledgeBaseId !== mount.knowledgeBaseId ||
    reference.locator.mount !== mount.mount ||
    !isDeepStrictEqual(reference.locator.ownerScope, owner) ||
    !Number.isSafeInteger(length) ||
    length < 0 ||
    length > requiredByteCap
  )
    throw new Error('Control product immutable binding is recovery_required.');
  const root = await realpath(mount.root);
  if (root !== resolve(mount.root))
    throw new Error('Control product immutable mount is recovery_required.');
  const path = resolve(root, reference.locator.path);
  const rel = relative(root, path);
  if (
    !rel ||
    rel.startsWith('..') ||
    isAbsolute(rel) ||
    (await realpath(dirname(path))) !== dirname(path)
  )
    throw new Error('Control product immutable path is recovery_required.');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size !== BigInt(length))
      throw new Error('Control product immutable size is recovery_required.');
    const bytes = Buffer.allocUnsafe(length);
    const hash = createHash('sha256');
    let offset = 0;
    while (offset < length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(
        bytes,
        offset,
        Math.min(65_536, length - offset),
        offset
      );
      if (bytesRead === 0) throw new Error('Control product immutable size is recovery_required.');
      hash.update(bytes.subarray(offset, offset + bytesRead));
      offset += bytesRead;
    }
    signal?.throwIfAborted();
    const trailing = Buffer.allocUnsafe(1);
    const eof = await handle.read(trailing, 0, 1, length);
    const after = await handle.stat({ bigint: true });
    const selected = await lstat(path, { bigint: true });
    if (
      eof.bytesRead !== 0 ||
      offset !== length ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs ||
      !selected.isFile() ||
      selected.isSymbolicLink() ||
      selected.dev !== before.dev ||
      selected.ino !== before.ino
    )
      throw new Error('Control product immutable size is recovery_required.');
    if (`sha256:${hash.digest('hex')}` !== reference.contentDigest)
      throw new Error('Control product immutable digest is recovery_required.');
    return bytes;
  } finally {
    await handle.close();
  }
}
