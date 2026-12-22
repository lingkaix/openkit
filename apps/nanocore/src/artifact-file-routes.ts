import { Readable } from 'node:stream';
import { OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { MAX_ARTIFACT_FILE_BYTES } from '@openkit/protocol';
import type { Context } from 'hono';
import { apiErrorPayload } from './api-errors.js';
import { projectArtifactVersion } from './artifact-authority.js';
import {
  commitArtifactVersion,
  importArtifact,
  openArtifactContent,
  readArtifact,
  withUploadedFile,
} from './artifacts.js';
import type { AuthVariables } from './auth/middleware.js';
import type { CoreApp } from './composition/core-module.js';
import { registerAppApiRoute } from './openapi.js';
import { type OperationAdmissionOwner, prepareOperation } from './operation-admission.js';
import type { AdmittedOperationContext } from './operation-contract.js';
import { OperationError, projectOperationError } from './operation-error.js';
import { type WorkspaceHistoryScope, workspaceHistory } from './runtime/work-history.js';
import {
  FileAdmissionError,
  type FileStorageAdmission,
} from './storage/artifacts/file-admission.js';
import { ArtifactPayloadIntegrityError } from './storage/artifacts/file-payload.js';

const MAX_METADATA_BYTES = 8_192;
const NO_STORE = { 'Cache-Control': 'no-store' };
const INLINE_MEDIA_TYPES = {
  markdown: 'text/markdown',
  text: 'text/plain',
  json: 'application/json',
} as const;

type RouteContext = Context<{ Variables: AuthVariables }>;

/** Registers the operations whose request or answer is the exact content of a file. */
export function registerArtifactFileRoutes(input: {
  readonly app: CoreApp;
  readonly owner: OperationAdmissionOwner;
  readonly fileAdmission: FileStorageAdmission;
}): void {
  const { app, owner, fileAdmission } = input;
  const { dataRoot } = owner;
  const scopeOf = (
    workspaceId: string,
    context: AdmittedOperationContext,
    c: RouteContext
  ): WorkspaceHistoryScope => ({
    ...workspaceHistory(dataRoot, workspaceId, context.caller),
    signal: c.req.raw.signal,
  });
  const receive = <T>(
    c: RouteContext,
    file: { workspaceId: string; byteLength: number; contentDigest: string },
    accept: (path: string) => Promise<T>
  ) => {
    const { workspaceId, byteLength, contentDigest } = file;
    const source = c.req.raw.body ? Readable.fromWeb(c.req.raw.body as never) : Readable.from([]);
    const { signal } = c.req.raw;
    return withUploadedFile(
      {
        dataRoot,
        workspaceId,
        admission: fileAdmission,
        source,
        byteLength,
        contentDigest,
        signal,
      },
      accept
    );
  };

  registerAppApiRoute(app, 'artifact.import', async (c) => {
    try {
      const definition = OPERATION_DEFINITIONS['artifact.import'];
      const call = await prepareOperation(
        owner,
        definition,
        { ...metadataOf(c), requestId: requestIdOf(c), byteLength: uploadLength(c) },
        { kind: 'public', actor: c.get('actor'), signal: c.req.raw.signal }
      );
      // The upload may take long. Its caller is checked before the first byte and again at the end.
      const file = await call.run(({ input }) => definition.inputSchema.parse(input));
      const imported = await receive(c, file, (payloadPath) =>
        call.run(({ context: admitted }) => {
          const context = asPerson(admitted);
          const { workspaceId, ...command } = file;
          return importArtifact(scopeOf(workspaceId, context, c), {
            ...command,
            actor: context.actorRef,
            payloadPath,
          });
        })
      );
      return c.json(imported, 201, NO_STORE);
    } catch (error) {
      return fileRouteError(error);
    }
  });

  registerAppApiRoute(app, 'artifact.version-file-commit', async (c) => {
    try {
      const definition = OPERATION_DEFINITIONS['artifact.version-file-commit'];
      const metadata = metadataOf(c);
      const call = await prepareOperation(
        owner,
        definition,
        {
          ...metadata,
          summary: jsonField(metadata.summary),
          requestId: requestIdOf(c),
          byteLength: uploadLength(c),
          expectedArtifactVersion: wholeNumber(metadata.expectedArtifactVersion),
        },
        { kind: 'public', actor: c.get('actor'), signal: c.req.raw.signal }
      );
      const file = await call.run(async ({ input, context: admitted }) => {
        const context = asPerson(admitted);
        const file = definition.inputSchema.parse(input);
        await readArtifact(scopeOf(file.workspaceId, context, c), file.artifactId);
        return file;
      });
      const record = await receive(c, file, (payloadPath) =>
        call.run(({ context: admitted }) => {
          const context = asPerson(admitted);
          const { workspaceId, mediaType, byteLength, ...command } = file;
          return commitArtifactVersion(scopeOf(workspaceId, context, c), {
            ...command,
            content: { format: 'file', mediaType, byteLength },
            actor: context.actorRef,
            payloadPath,
          });
        })
      );
      return c.json(
        { artifact: record.artifact, version: projectArtifactVersion(record) },
        201,
        NO_STORE
      );
    } catch (error) {
      return fileRouteError(error);
    }
  });

  registerAppApiRoute(app, 'artifact.download', async (c) => {
    try {
      const definition = OPERATION_DEFINITIONS['artifact.download'];
      const metadata = metadataOf(c);
      const call = await prepareOperation(
        owner,
        definition,
        { ...metadata, artifactVersion: wholeNumber(metadata.artifactVersion) },
        { kind: 'public', actor: c.get('actor'), signal: c.req.raw.signal }
      );
      return await call.run(async ({ input, context: admitted }) => {
        const context = asPerson(admitted);
        const { workspaceId, artifactId, artifactVersion } = definition.inputSchema.parse(input);
        const scope = scopeOf(workspaceId, context, c);
        const record = await readArtifact(scope, artifactId, artifactVersion);
        return deliver(record.artifact, await openArtifactContent(scope, record));
      });
    } catch (error) {
      return fileRouteError(error);
    }
  });
}

function deliver(
  artifact: Awaited<ReturnType<typeof readArtifact>>['artifact'],
  source: Readable
): Response {
  const { content, contentDigest } = artifact;
  const file = content.format === 'file';
  const byteLength = String(file ? content.byteLength : Buffer.byteLength(content.body, 'utf8'));
  // A stored title can hold unpaired UTF-16, which only this short file name hint replaces.
  const fileName = encodeURIComponent(
    Buffer.from(artifact.title.slice(0, 160), 'utf8').toString('utf8')
  ).replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  return new Response(Readable.toWeb(source) as unknown as ReadableStream<Uint8Array>, {
    headers: {
      ...NO_STORE,
      'Content-Type': file ? content.mediaType : INLINE_MEDIA_TYPES[content.format],
      'Content-Length': byteLength,
      'X-OpenKit-Byte-Length': byteLength,
      'Content-Disposition': `attachment; filename="artifact"; filename*=UTF-8''${fileName}`,
      'X-Content-Type-Options': 'nosniff',
      'X-OpenKit-Content-Digest': contentDigest,
      ETag: `"${contentDigest}"`,
    },
  });
}

/** A bootstrap call has no person; none of these operations admits one. */
function asPerson(context: AdmittedOperationContext | { readonly kind: 'bootstrap' }) {
  if (context.kind !== 'bootstrap') return context;
  throw new OperationError('core.auth.unauthenticated', 'Authentication required.', 401);
}

/** The query holds the metadata, because the body is the file. It never holds content. */
function metadataOf(c: RouteContext): Record<string, string> {
  if (Buffer.byteLength(new URL(c.req.url).search, 'utf8') > MAX_METADATA_BYTES)
    throw new OperationError('invalid_request', 'File metadata is too large.', 400);
  return c.req.query();
}

function requestIdOf(c: RouteContext): string | undefined {
  return c.req.header('x-openkit-request-id');
}

/** Reads a decimal number; anything else stays as it is, and the operation's input schema refuses it. */
function wholeNumber(value: string | undefined): number | string | undefined {
  return value !== undefined && /^(0|[1-9][0-9]*)$/.test(value) ? Number(value) : value;
}

function uploadLength(c: RouteContext): number | string | undefined {
  const byteLength = wholeNumber(c.req.query('byteLength'));
  if (typeof byteLength === 'number' && byteLength > MAX_ARTIFACT_FILE_BYTES)
    throw new FileAdmissionError('file_too_large');
  return byteLength;
}

function jsonField(value: string | undefined): unknown {
  try {
    return JSON.parse(value ?? '');
  } catch (cause) {
    throw new OperationError('invalid_request', 'Artifact summary metadata is invalid.', 400, {
      cause,
    });
  }
}

const CAPACITY_STATUS = {
  file_too_large: 413,
  invalid_file_size: 400,
  storage_capacity_unavailable: 507,
} as const;

/** Answers a refusal with its code; an unexpected failure says nothing about its cause. */
function fileRouteError(error: unknown): Response {
  const refusal =
    error instanceof ArtifactPayloadIntegrityError
      ? { code: error.code, message: error.message, status: 400 }
      : error instanceof FileAdmissionError
        ? { code: error.code, message: error.message, status: CAPACITY_STATUS[error.code] }
        : (projectOperationError(error) ?? {
            code: 'internal_error',
            message: 'Internal Server Error',
            status: 500,
          });
  const { status, ...body } = refusal;
  return Response.json(apiErrorPayload(body), { status, headers: NO_STORE });
}
