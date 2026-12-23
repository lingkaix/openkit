import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { openArtifactContent, readArtifact } from '../artifacts.js';
import type { CoreServices } from '../composition/core-module.js';
import {
  openBoundedSourceView,
  type SourceViewCursor,
  type SourceViewIdentity,
} from '../context/bounded-source-view.js';
import type { MediaByteSource, MediaStageReservation } from '../context/media-process.js';
import { type PdfTextLayerDerivative, processPdfTextLayer } from '../context/pdf-text-layer.js';
import { processVisionView } from '../context/vision-view.js';
import { receiveNotebookInfluence } from '../knowledge/knowledge-retrieval.js';
import { readNotebookPages } from '../knowledge/notebook-pages.js';
import { OperationError } from '../operation-error.js';
import { findWorkerAdmissionForInferenceOffMain } from '../storage/execution-turn-storage-ops.js';
import { fileWorkerReadText } from '../storage/file-worker-client.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import { getWorkspaceMaterialRevisionAsync } from '../workspace-materials.js';
import {
  parseToolArguments as parse,
  WorkReadSourceArgsSchema,
  WorkSearchSourceArgsSchema,
  WorkViewSourceArgsSchema,
} from './openkit-work-supply.js';
import { openTurnFile } from './turn-files.js';
import { getTurnMetadata, workspaceHistory } from './work-history.js';
import { readerOf } from './worker-context.js';
import { contextPathRef, readKeptContext } from './worker-context-format.js';
import type { CallingWorker, CheckedCall, ToolUse } from './worker-tool-server.js';

/*
 * The sources that a Worker got with its work: `work.source.read`, `work.source.search` and
 * `work.source.view`.
 *
 * A Worker names a source only by its path in the index of its own Context Package. Each call admits
 * the source again through the operation that owns it, with the rights of the person of the work less
 * what the rules of the Thread close to the Agent. The text of a PDF and the picture of a page come
 * from processors in processes of their own, with bounds; nothing of them is kept.
 */

type Tool = (worker: CallingWorker, value: unknown, use: ToolUse) => CheckedCall;

/** Texts that are read as they are. */
const TEXT_MEDIA = new Set(['text/plain', 'text/markdown', 'application/json']);
const PDF = 'application/pdf';
const PICTURES = new Set(['image/png', 'image/jpeg']);
/** The largest text original that one read holds. */
const TEXT_BYTES = 32 * 1024 * 1024;
/** What the result of one read may take, besides its page. */
const ENVELOPE_BYTES = 60 * 1024;
/** Most bytes of one line that a search shows. */
const SNIPPET_BYTES = 512;
/** How long one search may match, and how much memory it may use. */
const SEARCH = { timeoutMs: 5_000, heapMb: 128 } as const;
const UNREADABLE_PAGES =
  'Core could not read the text of every page. No hit there proves nothing; view such a page to see it.';

/** One source of the index of a Context Package. */
interface SourceEntry {
  readonly source:
    | {
        readonly kind: 'artifact';
        readonly reference: { readonly objectId: string };
        readonly artifactVersion: number;
      }
    | {
        readonly kind: 'material';
        readonly reference: { readonly objectId: string };
        readonly revisionId: string;
      }
    | {
        readonly kind: 'turn-input';
        /** The place of the file in the list of files of the message. */
        readonly reference: { readonly objectId: string };
      };
  readonly originalDigest: string;
  readonly byteLength: number;
  readonly mediaType: string;
  readonly packagePath: string;
}

/** One page of the notebook that the package selected. */
interface KnowledgeEntry {
  readonly knowledgePageId: string;
  readonly notebookRevision: string;
  readonly contentDigest: string;
  readonly packagePath: string;
}

type Selected =
  | { readonly kind: 'source'; readonly entry: SourceEntry }
  | { readonly kind: 'knowledge'; readonly entry: KnowledgeEntry };

/** The original of one selected source as the person may read it now. */
interface Original extends MediaByteSource {
  readonly mediaType: string;
}

const unavailable = (reason: string, options?: { readonly cause: unknown }) =>
  new OperationError(
    'source_unavailable',
    `This source cannot be given now (${reason}). Nothing of it was shown.`,
    409,
    options
  );

/** The index of the Context Package that this Worker got, as Core kept it. */
async function packageOf(
  dataRoot: string,
  environment: AgentEnvironmentPackage,
  signal: AbortSignal
): Promise<{ sources: readonly SourceEntry[]; knowledge: readonly KnowledgeEntry[] }> {
  const { workspaceId, threadId, turnId, launchId } = environment.scope;
  const directory = join(
    resolveDataRootPath(dataRoot, 'workspaces', workspaceId),
    contextPathRef(threadId, turnId)
  );
  const [record, index] = await Promise.all(
    [`${directory}.json`, join(directory, 'package.json')].map((path) =>
      fileWorkerReadText(path, { optional: true, signal })
    )
  );
  const kept = record?.text && index?.text ? readKeptContext(record.text, index.text) : null;
  if (
    !kept ||
    kept.record.launchId !== launchId ||
    kept.record.packageSnapshotId !== environment.snapshotId
  )
    return { sources: [], knowledge: [] };
  const manifest = JSON.parse(index?.text ?? '{}');
  return {
    sources: Array.isArray(manifest.sourceFiles) ? manifest.sourceFiles : [],
    knowledge: Array.isArray(manifest.knowledgeSelections) ? manifest.knowledgeSelections : [],
  };
}

/** Reads all of a stream, and refuses more than `limit` bytes. */
async function bytesOf(open: AsyncIterable<Uint8Array>, limit: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of open) {
    size += part.byteLength;
    if (size > limit) throw unavailable('too large');
    parts.push(Buffer.from(part));
  }
  return Buffer.concat(parts);
}

/** Splits a stream into parts of at most 64 KiB, as the processors require. */
async function* bounded(source: AsyncIterable<Uint8Array>): AsyncIterable<Uint8Array> {
  for await (const part of source)
    for (let offset = 0; offset < part.byteLength; offset += 65_536)
      yield part.subarray(offset, offset + 65_536);
}

/** Opens the Tools with which a Worker reads, searches and sees what its work brought. */
export function createWorkSourceTools(services: CoreServices) {
  const { dataRoot, fileAdmission } = services;

  /**
   * The rights with which this Worker reads now: those of its person, less what the rules of the
   * Thread close to its Agent. They are read again for each call.
   */
  async function readerNow(environment: AgentEnvironmentPackage, use: ToolUse) {
    await use.authorize();
    const { workspaceId, threadId, turnId, launchId, triggerActor, requestId } = environment.scope;
    const packageSnapshotId = environment.snapshotId;
    const lineage = { workspaceId, threadId, turnId, launchId, packageSnapshotId };
    const authority = await findWorkerAdmissionForInferenceOffMain(dataRoot, lineage, use.signal);
    if (!authority)
      throw new OperationError(
        'turn_not_active',
        'The Turn of this Worker does not run any more.',
        409
      );
    const { caller, isOwnOpen } = await readerOf(services, {
      workspaceId,
      turn: { id: turnId, threadId, triggerActor },
      agentId: environment.agent.agentId,
      launchId,
      packageSnapshotId,
      requestId: requestId ?? turnId,
      authority,
    }).catch((error: unknown) => {
      logRedactedErrorCause('work_source_not_admitted', error);
      throw unavailable('the person of this work may not read it now', { cause: error });
    });
    const scope = { ...workspaceHistory(dataRoot, workspaceId, caller), signal: use.signal };
    return { scope, caller, isOwnOpen };
  }

  /** Finds the source that the Worker names. Only the index of its own package counts. */
  async function selectedOf(
    environment: AgentEnvironmentPackage,
    path: string,
    signal: AbortSignal
  ) {
    const { sources, knowledge } = await packageOf(dataRoot, environment, signal);
    const source = sources.find((entry) => entry.packagePath === path);
    if (source) return { kind: 'source', entry: source } as Selected;
    const page = knowledge.find((entry) => entry.packagePath === path);
    if (page) return { kind: 'knowledge', entry: page } as Selected;
    throw new OperationError(
      'source_not_selected',
      'Name a packagePath of sourceFiles or knowledgeSelections in package.json of this Turn.',
      404
    );
  }

  /**
   * The original of a selected source, read with the current rights. Each call reads them again, so a
   * source that the person lost or that the rules of the Thread closed meanwhile is refused.
   */
  async function originalOf(
    environment: AgentEnvironmentPackage,
    selected: Selected,
    use: ToolUse
  ): Promise<Original> {
    const { workspaceId, threadId, turnId } = environment.scope;
    const { scope, caller, isOwnOpen } = await readerNow(environment, use);
    // A Thread closed to the Agent gives it only what its message gave: the files and the Artifacts.
    if (selected.kind === 'knowledge' || selected.entry.source.kind === 'material')
      if (!isOwnOpen) throw unavailable('the Thread is closed to this Agent');
    if (selected.kind === 'knowledge') {
      const { knowledgePageId, contentDigest, notebookRevision } = selected.entry;
      const notebook = await readNotebookPages(scope, threadId).catch((cause: unknown) => {
        throw unavailable('the notebook is not readable now', { cause });
      });
      const page = notebook.pages.get(knowledgePageId);
      if (!page?.isOpen || page.isSensitive) throw unavailable('not open for this Worker');
      // The selected commit is read while it is the current one; a later page is not it.
      if (page.contentDigest !== contentDigest) throw unavailable('changed since it was selected');
      await receiveNotebookInfluence(scope, turnId, notebook);
      const bytes = Buffer.from(page.content, 'utf8');
      return {
        sourceKey: `knowledge/workspace/${workspaceId}/${knowledgePageId}`,
        revision: notebookRevision,
        originalDigest: contentDigest,
        byteLength: bytes.byteLength,
        mediaType: 'text/markdown',
        open: async function* () {
          yield bytes;
        },
      };
    }
    const { entry } = selected;
    if (entry.source.kind === 'material') {
      const { objectId: materialId } = entry.source.reference;
      const { revisionId } = entry.source;
      const revision = await getWorkspaceMaterialRevisionAsync(
        dataRoot,
        workspaceId,
        materialId,
        revisionId,
        caller
      ).catch((cause: unknown) => {
        throw unavailable('not readable for this work any more', { cause });
      });
      const bytes = Buffer.from(revision.content, 'utf8');
      if (revision.contentDigest !== entry.originalDigest) throw unavailable('changed');
      return {
        sourceKey: `material/workspace/${workspaceId}/${materialId}`,
        revision: revisionId,
        originalDigest: entry.originalDigest,
        byteLength: bytes.byteLength,
        mediaType: entry.mediaType,
        open: async function* () {
          yield bytes;
        },
      };
    }
    if (entry.source.kind === 'turn-input') {
      const { objectId } = entry.source.reference;
      const ordinal = Number(objectId);
      // The message belongs to its person, also in a Thread that is closed to the Agent.
      const person = caller.kind === 'user' ? { ...caller, closed: undefined } : caller;
      const turn = await getTurnMetadata({ ...scope, caller: person }, turnId).catch(
        (cause: unknown) => {
          throw unavailable('not readable for this work any more', { cause });
        }
      );
      const file = turn.fileInputs?.[ordinal];
      if (file?.contentDigest !== entry.originalDigest) throw unavailable('changed');
      return {
        sourceKey: `input/turn/${workspaceId}/${threadId}/${turnId}/${objectId}`,
        revision: objectId,
        originalDigest: file.contentDigest,
        byteLength: file.sizeBytes,
        mediaType: file.mediaType,
        open: (signal) => ({
          [Symbol.asyncIterator]: async function* () {
            yield* bounded(await openTurnFile(scope, turn, ordinal, file, signal));
          },
        }),
      };
    }
    const { objectId: artifactId } = entry.source.reference;
    const { artifactVersion } = entry.source;
    const record = await readArtifact(scope, artifactId, artifactVersion).catch(
      (cause: unknown) => {
        throw unavailable('not readable for this work any more', { cause });
      }
    );
    if (record.artifact.contentDigest !== entry.originalDigest) throw unavailable('changed');
    return {
      sourceKey: `artifact/workspace/${workspaceId}/${artifactId}`,
      revision: String(artifactVersion),
      originalDigest: entry.originalDigest,
      byteLength: entry.byteLength,
      mediaType: entry.mediaType,
      open: (signal) => ({
        [Symbol.asyncIterator]: async function* () {
          yield* bounded(await openArtifactContent({ ...scope, signal }, record));
        },
      }),
    };
  }

  /** Runs a processor with private staging space that the shared disk owner reserved. */
  async function withStaging<T>(
    forecast: number,
    signal: AbortSignal,
    run: (staging: {
      temporaryRoot: string;
      reserveTemporaryBytes: (bytes: number) => MediaStageReservation;
    }) => Promise<T>
  ): Promise<T> {
    const temporaryRoot = tmpdir();
    const reservation = await fileAdmission.reserveTargetsAsync(
      [
        {
          path: temporaryRoot,
          writes: {
            stagingBytes: BigInt(forecast),
            extractionBytes: 0n,
            derivativeBytes: 0n,
            publicationBytes: 0n,
          },
        },
      ],
      { signal }
    );
    let claimed = 0;
    try {
      return await run({
        temporaryRoot,
        reserveTemporaryBytes: (bytes) => {
          claimed += bytes;
          if (claimed > forecast) throw unavailable('not enough space');
          return {
            recordWritten: (written) => reservation.recordWritten(Number(written)),
            release: () => {},
          };
        },
      });
    } finally {
      reservation.release();
    }
  }

  /** The text layer of a PDF, or why there is none. A partial one says which pages it lacks. */
  async function pdfText(original: Original, signal: AbortSignal): Promise<PdfTextLayerDerivative> {
    const result = await withStaging(original.byteLength * 4 + 8_388_608, signal, (staging) =>
      processPdfTextLayer({ source: original, signal, ...staging })
    );
    if (result.status === 'unavailable') throw unavailable(result.reason);
    return result.derivative;
  }

  /** What one source reads as text: the original, or the text layer of a PDF. */
  async function textOf(original: Original, signal: AbortSignal) {
    if (TEXT_MEDIA.has(original.mediaType)) {
      if (original.byteLength > TEXT_BYTES) throw unavailable('too large');
      const bytes = await bytesOf(original.open(signal), TEXT_BYTES);
      return {
        bytes,
        representationId: 'original-utf8',
        representationDigest: original.originalDigest,
        coverage: { kind: 'original-utf8', complete: true } as const,
        pages: null,
      };
    }
    if (original.mediaType === PDF) {
      const derivative = await pdfText(original, signal);
      return {
        bytes: Buffer.from(derivative.text, 'utf8'),
        representationId: derivative.representationId,
        representationDigest: derivative.representationDigest,
        coverage: derivative.coverage,
        pages: derivative.pages,
        processor: {
          id: derivative.processor.id,
          resourceProfileDigest: derivative.processor.resourceProfileDigest,
        },
      };
    }
    throw new OperationError(
      'source_unsupported',
      PICTURES.has(original.mediaType)
        ? 'This source is a picture. See it with work_source_view.'
        : 'This source has no text that Core can read. Its original is in the package.',
      409
    );
  }

  /** Checks again, just before the result is shown, that the Worker may still have it. */
  const recheck = async (
    environment: AgentEnvironmentPackage,
    selected: Selected,
    use: ToolUse
  ) => {
    await originalOf(environment, selected, use);
  };

  const read: Tool = ({ environment }, value, use) => {
    const { path, mode, cursor } = parse(WorkReadSourceArgsSchema, value);
    const run = async () => {
      const { signal } = use;
      const selected = await selectedOf(environment, path, signal);
      const original = await originalOf(environment, selected, use);
      const text = await textOf(original, signal);
      const identity: SourceViewIdentity = {
        sourceKey: original.sourceKey,
        revision: original.revision,
        originalDigest: original.originalDigest,
        representationId: text.representationId,
        representationDigest: text.representationDigest,
      };
      const facts = {
        path,
        sourceByteLength: original.byteLength,
        coverage: text.coverage,
        ...(text.coverage.complete ? {} : { note: UNREADABLE_PAGES }),
        ...('processor' in text ? { processor: text.processor } : {}),
      };
      const view = await openBoundedSourceView(
        {
          identity,
          byteLength: text.bytes.byteLength,
          read: async (offset, maximum, readSignal) => {
            readSignal.throwIfAborted();
            return text.bytes.subarray(offset, offset + maximum);
          },
          assertUnchanged: (checkSignal) => checkSignal.throwIfAborted(),
        },
        {
          maxRepresentationBytes: TEXT_BYTES,
          timeoutMs: 30_000,
          maxEnvelopeBytes: ENVELOPE_BYTES - Buffer.byteLength(JSON.stringify(facts)),
        },
        signal
      );
      if (view.status !== 'ready') throw unavailable(view.reason);
      const page =
        mode === 'read'
          ? await view.read(cursor as SourceViewCursor | undefined, signal)
          : await view.preview(signal);
      if (page.status !== 'ready') throw unavailable(page.reason);
      await recheck(environment, selected, use);
      return { ...page, ...facts };
    };
    return { run };
  };

  const search: Tool = ({ environment }, value, use) => {
    const { path, mode, query, limit } = parse(WorkSearchSourceArgsSchema, value);
    const run = async () => {
      const { signal } = use;
      const selected = await selectedOf(environment, path, signal);
      const original = await originalOf(environment, selected, use);
      if (original.mediaType !== PDF)
        throw new OperationError(
          'source_unsupported',
          'Only the text of a PDF is searched here. Read a text source with work_source_read.',
          409
        );
      const derivative = await pdfText(original, signal);
      const found = await matchLines(derivative, { mode, query, limit }, signal);
      await recheck(environment, selected, use);
      return {
        path,
        original: { digest: original.originalDigest, mediaType: original.mediaType },
        representation: {
          id: derivative.representationId,
          digest: derivative.representationDigest,
        },
        processor: {
          id: derivative.processor.id,
          resourceProfileDigest: derivative.processor.resourceProfileDigest,
        },
        coverage: derivative.coverage,
        ...(derivative.coverage.complete ? {} : { note: UNREADABLE_PAGES }),
        ...found,
      };
    };
    return { run };
  };

  const view: Tool = ({ environment }, value, use) => {
    const { path, page, crop } = parse(WorkViewSourceArgsSchema, value);
    const run = async () => {
      const { signal } = use;
      const selected = await selectedOf(environment, path, signal);
      const original = await originalOf(environment, selected, use);
      if (original.mediaType !== PDF && !PICTURES.has(original.mediaType))
        throw new OperationError(
          'source_unsupported',
          'Only a PNG or JPEG picture or a page of a PDF can be seen.',
          409
        );
      if ((original.mediaType === PDF) !== (page !== undefined))
        throw new OperationError(
          'invalid_request',
          'Name a one-based page for a PDF, and no page for a picture.',
          400
        );
      const seen = await withStaging(original.byteLength + 8_388_608, signal, (staging) =>
        processVisionView({
          source: original,
          mediaType: original.mediaType,
          page,
          crop,
          signal,
          ...staging,
        })
      );
      if (seen.status !== 'available') throw unavailable(seen.reason);
      await recheck(environment, selected, use);
      const facts = {
        path,
        original: {
          digest: original.originalDigest,
          mediaType: original.mediaType,
          ...seen.originalDimensions,
        },
        page: seen.page,
        crop: seen.crop,
        coordinateSpace: seen.coordinateSpace,
        processor: {
          id: seen.processor.id,
          resourceProfileDigest: seen.processor.resourceProfileDigest,
        },
        delivered: seen.delivered,
      };
      // No `structuredContent`: a client that prefers it gives its agent the facts without the picture.
      return {
        content: [
          { type: 'text', text: JSON.stringify(facts) },
          { type: 'image', data: seen.bytes.toString('base64'), mimeType: 'image/jpeg' },
        ],
      };
    };
    return { run, givesMcpResult: true };
  };

  return {
    read,
    search,
    view,
    /** Whether the package of this Worker has a source for these Tools. Without one they are not offered. */
    hasSources: async (environment: AgentEnvironmentPackage, signal: AbortSignal) => {
      const { sources, knowledge } = await packageOf(dataRoot, environment, signal).catch(
        (error) => {
          logRedactedErrorCause('work_source_index_unreadable', error);
          return { sources: [], knowledge: [] };
        }
      );
      return sources.length + knowledge.length > 0;
    },
  };
}

/** One line of the text layer that matches, with the page that it is on. */
interface Hit {
  readonly page: number | null;
  readonly line: number;
  readonly startByte: number;
  readonly endByte: number;
  readonly text: string;
  readonly truncated?: true;
}

/**
 * Matches the lines of a text layer in a thread of its own, so that a slow pattern ends with a reason
 * and never holds the main thread.
 */
async function matchLines(
  derivative: PdfTextLayerDerivative,
  request: { mode: 'lexical' | 'exact' | 'regex'; query: string; limit: number },
  signal: AbortSignal
): Promise<{ hits: Hit[]; more: boolean }> {
  if (request.mode === 'regex') {
    try {
      new RegExp(request.query, 'u');
    } catch (cause) {
      throw new OperationError('invalid_request', 'The query is not a valid pattern.', 400, {
        cause,
      });
    }
  }
  const worker = new Worker(MATCHER, {
    eval: true,
    workerData: {
      text: derivative.text,
      pages: derivative.pages.map(({ page, startByte, endByte }) => ({ page, startByte, endByte })),
      snippetBytes: SNIPPET_BYTES,
      ...request,
    },
    resourceLimits: { maxOldGenerationSizeMb: SEARCH.heapMb },
  });
  const ended = AbortSignal.any([signal, AbortSignal.timeout(SEARCH.timeoutMs)]);
  const [found] = await once(worker, 'message', { signal: ended })
    .catch((cause: unknown) => {
      throw unavailable(
        signal.aborted ? 'cancelled' : ended.aborted ? 'search took too long' : 'search failed',
        { cause }
      );
    })
    .finally(() => worker.terminate());
  return found;
}

/** The matcher of `matchLines`. It reads only what it is given and answers once. */
const MATCHER = `
const { parentPort, workerData } = require('node:worker_threads');
const { text, pages, mode, query, limit, snippetBytes } = workerData;
const terms = query.toLowerCase().split(/\\s+/).filter(Boolean);
const pattern = mode === 'regex' ? new RegExp(query, 'u') : null;
const matches = (line) =>
  mode === 'exact' ? line.includes(query)
  : mode === 'regex' ? pattern.test(line)
  : terms.every((term) => line.toLowerCase().includes(term));
const pageAt = (byte) => {
  const found = pages.find((one) => byte >= one.startByte && byte < one.endByte);
  return found ? found.page : null;
};
const hits = [];
let more = false;
let offset = 0;
const lines = text.split('\\n');
for (let index = 0; index < lines.length; index++) {
  const line = lines[index];
  const bytes = Buffer.byteLength(line);
  if (matches(line)) {
    if (hits.length === limit) { more = true; break; }
    const buffer = Buffer.from(line);
    let shown = buffer.subarray(0, snippetBytes).toString('utf8');
    if (shown.endsWith('\\uFFFD')) shown = shown.slice(0, -1);
    hits.push({
      page: pageAt(offset),
      line: index + 1,
      startByte: offset,
      endByte: offset + bytes,
      text: shown,
      ...(bytes > snippetBytes ? { truncated: true } : {}),
    });
  }
  offset += bytes + 1;
}
parentPort.postMessage({ hits, more });
`;
