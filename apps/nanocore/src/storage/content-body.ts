import { randomUUID } from 'node:crypto';
import {
  closeSync,
  fchmodSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ContentReferenceSchema } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { z } from 'zod';
import { StoredWorkOwnerV1Schema } from '../history/retained-work-metadata-v1.js';
import { StorageOperationRefusalError } from './core-write-operation-table.js';
import { resolveDataRootPath } from './fs-layout.js';

/** Largest body kept in its database row, and largest body kept as one immutable file (A-STO-68). */
export const CONTENT_BODY_LIMITS = {
  inlineBytes: 65_536,
  fileBytes: 32 * 1024 * 1024,
} as const;

/** Owner of retained work bytes: one Workspace, or the server. */
export type ContentOwner = z.infer<typeof StoredWorkOwnerV1Schema>;

/** Directory that holds one owner's immutable work bytes. */
export interface ContentMount {
  readonly root: string;
  readonly knowledgeBaseId: null;
  readonly mount: 'backend-evidence';
}

// A file reference tolerates additive fields; a tagged representation must never be read as a file.
const FileReferenceSchema = z.preprocess(
  (value) => (value && typeof value === 'object' && 'representation' in value ? null : value),
  ContentReferenceSchema
);

/** Exact retained bytes of one body: inline in the row, or one immutable file. */
export const ContentBodySchema = z
  .object({
    reference: z.union([
      FileReferenceSchema,
      z
        .object({
          representation: z.literal('inline'),
          body: z.string().max(CONTENT_BODY_LIMITS.inlineBytes),
          contentDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
          ownerScope: StoredWorkOwnerV1Schema,
        })
        .strict(),
    ]),
    byteLength: z.number().int().nonnegative(),
    mediaType: z.string().min(1),
  })
  .strict();
export type ContentBody = z.infer<typeof ContentBodySchema>;

/** Resolves the immutable work-byte directory of one owner. */
export function contentMount(dataRoot: string, owner: ContentOwner): ContentMount {
  const root =
    owner.kind === 'workspace'
      ? resolveDataRootPath(dataRoot, 'workspaces', owner.workspaceId, 'evidence', 'backend')
      : join(resolveDataRootPath(dataRoot, 'server'), 'evidence', 'backend');
  return { root, knowledgeBaseId: null, mount: 'backend-evidence' };
}

/** Describes a body that fits in its row. The body is stored as given and never re-encoded. */
export function inlineContentBody(owner: ContentOwner, body: string): ContentBody {
  const bytes = Buffer.from(body, 'utf8');
  if (bytes.length > CONTENT_BODY_LIMITS.inlineBytes || bytes.toString('utf8') !== body) {
    throw new Error('Content body cannot be stored inline.');
  }
  return {
    reference: {
      representation: 'inline',
      body,
      contentDigest: `sha256:${sha256Hex(bytes)}`,
      ownerScope: owner,
    },
    byteLength: bytes.length,
    mediaType: 'application/json',
  };
}

/** Returns the verified inline body, or undefined when the body is an immutable file of the same owner. */
export function readInlineContentBody(
  owner: ContentOwner,
  content: ContentBody
): string | undefined {
  const { reference } = content;
  if (!('representation' in reference)) {
    if (!isDeepStrictEqual(reference.locator.ownerScope, owner)) {
      throw new Error('Content body belongs to another owner.');
    }
    return undefined;
  }
  const bytes = Buffer.from(reference.body, 'utf8');
  if (
    !isDeepStrictEqual(reference.ownerScope, owner) ||
    bytes.length !== content.byteLength ||
    bytes.length > CONTENT_BODY_LIMITS.inlineBytes ||
    `sha256:${sha256Hex(bytes)}` !== reference.contentDigest
  ) {
    throw new Error('Inline content body does not match its descriptor.');
  }
  return reference.body;
}

/**
 * Stores the exact bytes of one body, inline when they fit and otherwise as one immutable file.
 *
 * Pass a null root when the body must fit inline.
 */
export function storeContentBody(
  root: string | null,
  owner: ContentOwner,
  body: string
): ContentBody {
  if (Buffer.byteLength(body) <= CONTENT_BODY_LIMITS.inlineBytes)
    return inlineContentBody(owner, body);
  const content = fileContentBody(owner, body);
  storeContentFile(root, body);
  return content;
}

/** Makes the immutable file of a body that `fileContentBody` describes. */
export function storeContentFile(root: string | null, body: string): void {
  if (root === null) throw new Error('Content body cannot be stored.');
  const bytes = Buffer.from(body, 'utf8');
  publishImmutableFile(join(root, 'sha256'), sha256Hex(bytes), bytes);
}

/** Describes a body as one immutable file, which `storeContentFile` makes. */
export function fileContentBody(owner: ContentOwner, body: string): ContentBody {
  const bytes = Buffer.from(body, 'utf8');
  if (bytes.length > CONTENT_BODY_LIMITS.fileBytes || bytes.toString('utf8') !== body)
    throw new Error('Content body cannot be stored.');
  const digest = sha256Hex(bytes);
  return {
    reference: ContentReferenceSchema.parse({
      knowledgeBaseId: null,
      contentDigest: `sha256:${digest}`,
      locator: { ownerScope: owner, mount: 'backend-evidence', path: `sha256/${digest}` },
      range: null,
      availability: 'available',
    }),
    byteLength: bytes.length,
    mediaType: 'application/json',
  };
}

/**
 * Reads one file that a record or a transfer describes, and proves that it holds exactly those bytes.
 *
 * Whether a file was ever made is told by the record that names it. A file that a record names and
 * that is missing or different is damage, so it never reads as empty.
 */
export function readVerifiedFile(
  path: string,
  { contentDigest, byteLength }: { readonly contentDigest: string; readonly byteLength: number }
): Buffer {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  const bytes = stat?.isFile() && stat.size === byteLength ? readFileSync(path) : null;
  if (!bytes || `sha256:${sha256Hex(bytes)}` !== contentDigest)
    throw new StorageOperationRefusalError('recovery_required', {
      check: 'described-file',
      stage: 'load',
    });
  return bytes;
}

/**
 * Makes one file durable under a name that is never used again, before the row that names it commits.
 *
 * Runs in the storage worker inside the owning transaction. A rolled back transaction may leave an
 * unreferenced file; it never removes a file that another record can name.
 */
export function publishImmutableFile(directory: string, name: string, bytes: Buffer): void {
  const created = mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (realpathSync(directory) !== resolve(directory)) {
    throw new Error('Content directory is not canonical.');
  }
  const destination = join(directory, name);
  const temporary = join(directory, `.${name}.${randomUUID()}.tmp`);
  const file = openSync(temporary, 'wx', 0o600);
  try {
    writeFileSync(file, bytes);
    fchmodSync(file, 0o444);
    fsyncSync(file);
    // Link never replaces: an existing file under this name stays and must hold the same bytes.
    linkSync(temporary, destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if (!lstatSync(destination).isFile() || !readFileSync(destination).equals(bytes)) {
      throw new Error('Existing content file holds other bytes.', { cause: error });
    }
  } finally {
    closeSync(file);
    unlinkSync(temporary);
  }
  // A new directory is durable only when the directory that holds it is, up to the first old one.
  const last = created === undefined ? directory : dirname(created);
  for (let current = directory; ; current = dirname(current)) {
    syncDirectory(current);
    if (current === last) return;
  }
}

function syncDirectory(directory: string): void {
  const handle = openSync(directory, 'r');
  try {
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
}
