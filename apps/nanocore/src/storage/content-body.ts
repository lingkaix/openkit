import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ContentReferenceSchema } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { z } from 'zod';
import { resolveDataRootPath } from './fs-layout.js';
import { StoredWorkOwnerV1Schema } from './retained-work-metadata-v1.js';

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
