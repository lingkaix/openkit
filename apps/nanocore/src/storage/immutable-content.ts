import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { ContentReferenceSchema, settle } from '@openkit/protocol';
import {
  ensureCanonicalDirectoryAsync,
  type FilesPort,
  LocalStorage,
  STORAGE_LIMITS,
  type StorageAccess,
  type StorageContent,
} from '@openkit/storage';

import { CONTROL_PRODUCT_LIMITS } from './control-product-limits.js';
import { ControlProductPreconditionError } from './control-product-writer.js';
import {
  type ControlProductContentMount,
  type ControlProductEntry,
  ControlProductEntrySchema,
  type ControlProductOwner,
  inlineControlContentBytes,
} from './control-store-product-records.js';
import {
  copyImmutableStage,
  type ImmutableContentHandoff,
  immutableStageContent,
  publishImmutableContent,
} from './immutable-content-publish.js';
import { readImmutableContentBytes } from './immutable-content-read.js';

export {
  type ImmutableContentHandoff,
  publishImmutableContent,
} from './immutable-content-publish.js';

export const PENDING_PLAN_TEMPORARY_NAME =
  /^\.[a-f0-9]{64}\.[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.tmp$/;

/** Identifies the private directory the request can release even before decoding its plan. */
export function pendingPlanStagePath(root: string, temporary: string): string {
  if (!PENDING_PLAN_TEMPORARY_NAME.test(temporary)) throw new ControlProductPreconditionError();
  return join(root, `${temporary}.pending`);
}

/** Name shape reserved for grouped plan staging and abandoned-stage cleanup at Boot. */
export function isPendingPlanStageName(name: string): boolean {
  return (
    name.endsWith('.pending') && PENDING_PLAN_TEMPORARY_NAME.test(name.slice(0, -'.pending'.length))
  );
}

/** Publishes one bounded retained product body through the existing Storage stage owner. */
async function withStagedProductJson<T>(
  mount: ControlProductContentMount,
  owner: ControlProductOwner,
  stagingRoot: string,
  bytes: Buffer,
  consume: (input: ImmutableContentHandoff) => Promise<T>
): Promise<T> {
  if (mount.knowledgeBaseId !== null || mount.mount !== 'backend-evidence')
    throw new Error(
      'Canonical product publication requires the admitted native work-byte binding.'
    );
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (bytes.length > CONTROL_PRODUCT_LIMITS.immutableBodyBytes)
    throw new Error('Control product body exceeds its byte limit.');
  const storage = new LocalStorage({
    mounts: [
      {
        knowledgeBaseId: mount.knowledgeBaseId,
        ownerScope: owner,
        name: mount.mount,
        root: mount.root,
      },
    ],
    stagingRoot,
  });
  const access: StorageAccess = {
    basis: 'work-capture',
    knowledgeBaseId: null,
    ownerScope: owner,
    mount: mount.mount,
    pathPrefix: '',
    mode: 'staged-write',
  };
  const admitted = <T>(result: { status: string; value?: T }): T => {
    if (result.status !== 'ok') throw new Error('Control product Storage publication failed.');
    return result.value as T;
  };
  try {
    const { handle } = admitted(
      await storage.beginStage({
        access,
        locator: { ownerScope: owner, mount: mount.mount, path: `sha256/${digest}` },
        maxByteLength: bytes.length,
      })
    );
    try {
      for (let offset = 0; offset < bytes.length; offset += STORAGE_LIMITS.chunkBytes) {
        admitted(
          await storage.writeStage({
            access,
            handle,
            data: bytes.subarray(offset, offset + STORAGE_LIMITS.chunkBytes).toString('base64'),
          })
        );
      }
      const stage = admitted(await storage.finishStage({ access, handle }));
      return await consume({ storage, access, stage, mountRoot: mount.root });
    } finally {
      admitted(await storage.discardStage({ access, handle }));
    }
  } finally {
    await storage.close();
  }
}

/** Publishes bytes for private bootstrap SQL under its existing phase exclusion. */
export async function publishImmutableProductJson(
  mount: ControlProductContentMount,
  owner: ControlProductOwner,
  stagingRoot: string,
  value: unknown
): Promise<StorageContent> {
  await ensureCanonicalDirectoryAsync(mount.root);
  await ensureCanonicalDirectoryAsync(stagingRoot);
  return withStagedProductJson(
    mount,
    owner,
    stagingRoot,
    Buffer.from(JSON.stringify(value)),
    async (handoff) => {
      // Keep the owner error for the private caller, not in the port outcome.
      let cause: unknown;
      const files: FilesPort = {
        publishImmutable: (stage) =>
          settle(
            () =>
              publishImmutableContent({ ...handoff, stage }).catch((error: unknown) => {
                cause = error;
                throw error;
              }),
            null
          ),
      };
      const outcome = await files.publishImmutable(handoff.stage);
      if (outcome.status === 'committed') return outcome.value;
      throw new Error('Private bootstrap content publication did not acknowledge durable bytes.', {
        cause,
      });
    }
  );
}

/** Hands verified private bytes to the native publisher; neither a final name nor durability is published on Main. */
export async function prepareImmutableProductJson(
  mount: ControlProductContentMount,
  owner: ControlProductOwner,
  stagingRoot: string,
  value: unknown
): Promise<{ content: StorageContent; publication: { temporary: string } }> {
  return prepareProductFile(mount, owner, stagingRoot, Buffer.from(JSON.stringify(value)));
}

/** Selects the accepted retained work-body representation once, before native verification and FULL ACK. */
export async function prepareRetainedProductJson(
  mount: ControlProductContentMount,
  owner: ControlProductOwner,
  stagingRoot: string,
  value: unknown,
  privateRoot?: string,
  ownBody?: (path: string) => void
): Promise<Pick<ControlProductEntry, 'content' | 'publication'>> {
  const body = JSON.stringify(value);
  const bytes = Buffer.from(body, 'utf8');
  if (bytes.length > CONTROL_PRODUCT_LIMITS.inlineBytes)
    return prepareProductFile(mount, owner, stagingRoot, bytes, privateRoot, ownBody);
  if (mount.knowledgeBaseId !== null || mount.mount !== 'backend-evidence')
    throw new Error(
      'Canonical product publication requires the admitted native work-byte binding.'
    );
  return inlineProductJsonContent(owner, body, bytes);
}

/** The inline descriptor of one retained JSON body within the inline bound. */
function inlineProductJsonContent(
  owner: ControlProductOwner,
  body: string,
  bytes: Buffer
): Pick<ControlProductEntry, 'content'> {
  return {
    content: {
      reference: {
        representation: 'inline',
        body,
        contentDigest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
        ownerScope: owner,
      },
      byteLength: bytes.length,
      mediaType: 'application/json',
    },
  };
}

/**
 * The descriptor `prepareRetainedProductJson` gives one retained JSON body, computed in memory for a
 * proof that bounds a planned packet; nothing is staged or written. A body within the inline bound
 * gets the same inline descriptor. A larger body gets the native immutable-file reference its staged
 * publication derives from the digest (a JSON body never sniffs as a binary media type) and a
 * temporary publication name of the same length as the one the preparation draws.
 */
export function plannedRetainedProductJson(
  mount: ControlProductContentMount,
  owner: ControlProductOwner,
  value: unknown
): Pick<ControlProductEntry, 'content' | 'publication'> {
  const body = JSON.stringify(value);
  const bytes = Buffer.from(body, 'utf8');
  if (mount.knowledgeBaseId !== null || mount.mount !== 'backend-evidence')
    throw new Error(
      'Canonical product publication requires the admitted native work-byte binding.'
    );
  if (bytes.length <= CONTROL_PRODUCT_LIMITS.inlineBytes)
    return inlineProductJsonContent(owner, body, bytes);
  if (bytes.length > CONTROL_PRODUCT_LIMITS.immutableBodyBytes)
    throw new Error('Control product body exceeds its byte limit.');
  const hex = createHash('sha256').update(bytes).digest('hex');
  return {
    content: {
      reference: ContentReferenceSchema.parse({
        knowledgeBaseId: null,
        contentDigest: `sha256:${hex}`,
        locator: { ownerScope: owner, mount: mount.mount, path: `sha256/${hex}` },
        range: null,
        availability: 'available',
      }),
      byteLength: bytes.length,
      mediaType: 'application/octet-stream',
    },
    publication: { temporary: `.${hex}.${'00000000-0000-4000-8000-000000000000'}.tmp` },
  };
}

/** Keeps the existing file publication for large bodies and explicit immutable-file owners. */
export async function prepareProductFile(
  mount: ControlProductContentMount,
  owner: ControlProductOwner,
  stagingRoot: string,
  bytes: Buffer,
  privateRoot = mount.root,
  ownBody?: (path: string) => void
): Promise<{ content: StorageContent; publication: { temporary: string } }> {
  for (const path of [dirname(mount.root), dirname(stagingRoot)])
    if ((await realpath(path)) !== resolve(path))
      throw new Error('Native private staging must not traverse a link.');
  await mkdir(mount.root).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
  const metadata = await lstat(mount.root);
  if (
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    (await realpath(mount.root)) !== resolve(mount.root)
  )
    throw new Error('Native publication mount must not traverse a link.');
  let discardDestination: (() => Promise<void>) | undefined;
  try {
    return await withStagedProductJson(mount, owner, stagingRoot, bytes, async (input) => {
      const content = immutableStageContent(input);
      const temporary = `.${content.reference.contentDigest.slice('sha256:'.length)}.${randomUUID()}.tmp`;
      const path = join(privateRoot, temporary);
      const file = await open(path, 'wx', 0o600);
      discardDestination = async () => {
        await unlink(path);
      };
      try {
        ownBody?.(path);
        await copyImmutableStage(input, file, content);
        await file.chmod(0o444);
      } finally {
        await file.close();
      }
      return { content, publication: { temporary } };
    });
  } catch (error) {
    // The destination is still ours if its close or the scratch discard refuses.
    await discardDestination?.();
    throw error;
  }
}

/** Reads verified exact inline or immutable-file bytes under the owning scope, never a file-record fallback. */
export function readImmutableProductJson(
  mount: ControlProductContentMount,
  owner: ControlProductOwner,
  content: ControlProductEntry['content']
): unknown {
  content = ControlProductEntrySchema.shape.content.parse(content);
  const inline = inlineControlContentBytes(owner, content);
  if (inline) return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(inline));
  const bytes = readImmutableContentBytes(
    mount,
    owner,
    content,
    CONTROL_PRODUCT_LIMITS.immutableBodyBytes
  );
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}
