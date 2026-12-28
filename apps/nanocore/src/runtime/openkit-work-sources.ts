import { join } from 'node:path';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { sha256Hex } from '@openkit/protocol/digest';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { ensureTreeDirectory } from '@openkit/storage';
import type { CoreServices } from '../composition/core-module.js';
import {
  openBoundedSourceView,
  type SourceViewCursor,
  type SourceViewIdentity,
} from '../context/bounded-source-view.js';
import type { MediaByteSource, MediaStageReservation } from '../context/media-process.js';
import { type PdfTextLayerDerivative, processPdfTextLayer } from '../context/pdf-text-layer.js';
import { processVisionView } from '../context/vision-view.js';
import { openArtifactContent, readArtifact } from '../files/artifacts.js';
import { getWorkspaceMaterialRevisionAsync } from '../files/workspace-materials.js';
import { openTurnFile } from '../history/turn-files.js';
import { getTurnMetadata, workspaceHistory } from '../history/work-history.js';
import { receiveNotebookInfluence } from '../knowledge/knowledge-retrieval.js';
import { NotebookPageRefused, readNotebookPages } from '../knowledge/notebook-pages.js';
import {
  getRetrievalService,
  type RetrievalDocument,
  type RetrievalResult,
  RetrievalServiceError,
} from '../knowledge/retrieval-service.js';
import { OperationError } from '../operation-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  fileWorkerReadText,
  fileWorkerRemoveDerivedTree,
  fileWorkerWriteDerivedText,
} from '../storage/file-worker-client.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import { findWorkerAdmissionForInferenceOffMain } from './execution-turn-storage-ops.js';
import {
  parseToolArguments as parse,
  WorkReadSourceArgsSchema,
  WorkSearchSourceArgsSchema,
  WorkViewSourceArgsSchema,
} from './openkit-work-supply.js';
import { readerOf, readGoalTaskContext } from './worker-context.js';
import { contextPathRef, readKeptContext } from './worker-context-format.js';
import {
  type CallingWorker,
  type CheckedCall,
  resultTooLong,
  type ToolUse,
} from './worker-tool-server.js';

/*
 * The sources that a Worker got with its work: `work.source.read`, `work.source.search` and
 * `work.source.view`.
 *
 * A Worker names a source only by its path in the index of its own Context Package. Each call admits
 * the source again through the operation that owns it, with the rights of the person of the work less
 * what the rules of the Thread close to the Agent. The text of a PDF and the picture of a page come
 * from processors in processes of their own, with bounds; nothing of them is kept. Search of that
 * text goes through the Retrieval Kernel, as one representation with a fragment for each page.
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
/** How long one search may run. The Kernel ends a pattern it cannot run before this. */
const SEARCH_TIMEOUT_MS = 5_000;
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
        /** The original message Turn and ordinal, not the current Worker's Turn. */
        readonly reference: { readonly scopeId: string; readonly objectId: string };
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
      // Bytes come from the selected commit. The current head decides whether that page may be read.
      const page = await notebook
        .readPageAtCommit(knowledgePageId, notebookRevision)
        .catch((cause: unknown) => {
          if (cause instanceof NotebookPageRefused) throw unavailable(cause.message, { cause });
          throw unavailable('the notebook is not readable now', { cause });
        });
      if (page.contentDigest !== contentDigest) throw unavailable('not the selected page');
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
      const { objectId, scopeId } = entry.source.reference;
      const ordinal = Number(objectId);
      if (!Number.isSafeInteger(ordinal) || ordinal < 0 || String(ordinal) !== objectId) {
        throw unavailable('The source is not a current input of this work.');
      }
      const turn = await (async () => {
        if (scopeId === `input/turn/${workspaceId}/${threadId}/${turnId}`) {
          // `readerNow` already verified that the person may read this Thread now. Lift only the
          // Agent's closure of this Thread (and any governing managed ancestors already cleared
          // for the person) for this current-message lookup, keeping all other closed facts.
          const currentMessageCaller =
            caller.kind === 'user' && caller.closed
              ? {
                  ...caller,
                  closed: {
                    ...caller.closed,
                    threadIds: caller.closed.threadIds.filter(
                      (id) =>
                        id !== threadId &&
                        !(caller.closed?.restrictedBoundaries?.[threadId]?.includes(id) ?? false)
                    ),
                  },
                }
              : caller;
          const ownTurn = await getTurnMetadata({ ...scope, caller: currentMessageCaller }, turnId);
          if (ownTurn.id !== turnId || ownTurn.threadId !== threadId) {
            throw unavailable('The source is not a current input of this work.');
          }
          return ownTurn;
        }
        const goal = await readGoalTaskContext(scope, threadId, turnId);
        for (const pin of goal?.upstreamInputs ?? []) {
          if (
            pin.kind === 'item' &&
            pin.readable &&
            pin.exists &&
            pin.digestMatches &&
            pin.turn &&
            scopeId === `input/turn/${workspaceId}/${pin.threadId}/${pin.turnId}` &&
            entry.packagePath === `sources/card-input-files/${pin.itemId}/${objectId}.txt`
          )
            return pin.turn;
        }
        throw unavailable('The source is not a current input of this work.');
      })().catch((cause: unknown) => {
        throw unavailable('not readable for this work any more', { cause });
      });
      const file = turn.fileInputs?.[ordinal];
      if (file?.contentDigest !== entry.originalDigest) throw unavailable('changed');
      return {
        sourceKey: `${scopeId}/${objectId}`,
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

  /**
   * One reservation for this call, in FileStorageAdmission. It equals the bytes that can still be
   * on disk because of the call: what is live, plus the page being made. This function only counts.
   * The processor removes a page file, then `release` gives those written bytes back for the next
   * page. The search text file is written and removed by the file worker. Cleanup that is not
   * certain keeps its bytes, and the call stops. The private copy lies under `workspaces/.staging`,
   * which belongs to Core. The reservation asks the disk there, so a file a crash left still counts.
   * The next start, after Core owns the Data Root, runs `removeInterruptedUploads` and removes those
   * leftovers by their name. A removal that fails at the end of the call is not certain either.
   */
  async function withStaging<T>(
    forecast: number,
    signal: AbortSignal,
    run: (staging: {
      temporaryRoot: string;
      reserveTemporaryBytes: (bytes: number) => MediaStageReservation;
    }) => Promise<T>
  ): Promise<T> {
    const temporaryRoot = resolveDataRootPath(dataRoot, 'workspaces', '.staging');
    const reservation = await fileAdmission
      .reserveTargetsAsync(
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
      )
      .catch((cause: unknown) => {
        throw unavailable('not enough space', { cause });
      });
    const carveFrom = reservation.consumePrepared;
    if (!carveFrom) {
      reservation.release();
      throw unavailable('not enough space');
    }
    let held = 0;
    try {
      try {
        await ensureTreeDirectory(temporaryRoot);
      } catch (cause) {
        throw new OperationError(
          'source_unavailable',
          'This source cannot be given now (temporary storage is unavailable). Nothing of it was shown.',
          409,
          { cause }
        );
      }
      return await run({
        temporaryRoot,
        reserveTemporaryBytes: (bytes) => {
          let carve: ReturnType<typeof carveFrom>;
          try {
            carve = carveFrom(bytes);
          } catch (cause) {
            throw new OperationError(
              'source_unavailable',
              'This source cannot be given now (not enough space). Nothing of it was shown.',
              409,
              { cause }
            );
          }
          held += 1;
          let written = 0;
          let open = true;
          return {
            recordWritten: (count) => {
              const amount = Number(count);
              carve.recordWritten(amount);
              written += amount;
            },
            release: () => {
              if (!open) return;
              open = false;
              // This page's file is already gone. Its bytes fund the next page of this call.
              if (written > 0) carve.returnWritten(written);
              carve.release();
              held -= 1;
            },
          };
        },
      });
    } finally {
      if (held === 0) reservation.release();
    }
  }

  /** The text layer of a PDF, or why there is none. A partial one says which pages it lacks. */
  async function pdfText(original: Original, signal: AbortSignal): Promise<PdfTextLayerDerivative> {
    // One copy of the source, one split page and one text output. Later pages reuse it.
    const forecast = original.byteLength * 2 + 2_097_152 + 1_048_576;
    const result = await withStaging(forecast, signal, (staging) =>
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
    return { run, tooLong: resultTooLong };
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
      const found = await searchText(
        dataRoot,
        environment.scope.workspaceId,
        original,
        derivative,
        { mode, query, limit },
        signal
      );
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
    return { run, tooLong: resultTooLong };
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
    return { run, givesMcpResult: true, tooLong: resultTooLong };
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

/** Searches of one source text, one after another. The next one of that source owns the file. */
const searches = new Map<string, Promise<unknown>>();

const pageNumber = (place: string | null): number | null => {
  const found = /^page:(\d+)$/.exec(place ?? '');
  return found ? Number(found[1]) : null;
};

const lineNumber = (text: string, start: number): number =>
  Buffer.from(text).subarray(0, start).toString('utf8').split('\n').length;

const hexDigest = (digest: string): string =>
  digest.startsWith('sha256:') ? digest.slice('sha256:'.length) : digest;

/**
 * Searches one PDF text layer through the Retrieval Kernel. The Kernel sees one document, and each
 * page with text is a fragment of that representation. The text file is written for this search and
 * removed after it. A pattern the Kernel refuses is said plainly. A whitespace lexical query has no
 * term, so it matches nothing and does not ask the Kernel.
 */
async function searchText(
  dataRoot: string,
  workspaceId: string,
  original: Original,
  derivative: PdfTextLayerDerivative,
  request: { mode: 'lexical' | 'exact' | 'regex'; query: string; limit: number },
  signal: AbortSignal
): Promise<{ hits: Hit[]; more: boolean }> {
  if (request.mode === 'lexical' && !/[\p{L}\p{N}]/u.test(request.query))
    return { hits: [], more: false };
  const text = derivative.text;
  const textDigest = hexDigest(derivative.representationDigest);
  const originalDigest = hexDigest(original.originalDigest);
  if (!/^[a-f0-9]{64}$/.test(textDigest) || !/^[a-f0-9]{64}$/.test(originalDigest))
    throw unavailable('search failed');
  const ownerRoot = resolveDataRootPath(dataRoot, 'workspaces', workspaceId);
  const textRoot = join(ownerRoot, 'indexes', 'work-source-text');
  const partition = JSON.stringify(['work-source', original.sourceKey, textDigest]);
  // The file is this source's, not every PDF that extracted the same text.
  const textName = sha256Hex(partition);
  const textPath = join(textRoot, textName);
  const document: RetrievalDocument = {
    key: { namespace: 'turn-source', id: original.sourceKey },
    revision: textDigest,
    digest: originalDigest,
    size: original.byteLength,
    name: original.sourceKey,
    media_type: original.mediaType,
    content: {
      kind: 'representation',
      path: `workspaces/${workspaceId}/indexes/work-source-text/${textName}`,
      digest: textDigest,
      size: Buffer.byteLength(text),
      processor: derivative.representationId,
      fragments: derivative.pages.flatMap((page) =>
        page.hasText && page.endByte > page.startByte
          ? [{ start: page.startByte, end: page.endByte, locator: `page:${page.page}` }]
          : []
      ),
      complete: derivative.coverage.complete,
    },
  };
  const view = { scope: partition, documents: [document] };
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(SEARCH_TIMEOUT_MS)]);
  const key = `${ownerRoot}\n${partition}`;
  let run: Promise<RetrievalResult> | undefined;
  try {
    const service = await getRetrievalService(dataRoot, ownerRoot);
    const queued = (searches.get(key) ?? Promise.resolve())
      .catch(() => undefined)
      .then(async () => {
        const ask = {
          mode: request.mode,
          query: request.query,
          scopes: [view],
          limit: request.limit,
        };
        const publishAndSearch = async () => {
          const once = async () => {
            await service.publish(view, await service.inspect(partition, bounded), bounded);
            return service.search(ask, bounded);
          };
          try {
            return await once();
          } catch (error) {
            bounded.throwIfAborted();
            if (!(error instanceof RetrievalServiceError) || error.code !== 'unavailable')
              throw error;
            try {
              const generation = await service.inspect(partition, bounded);
              if (generation !== null) {
                const found = await service.search(ask, bounded);
                if (found.coverage.stale_revisions === 0) return found;
              }
              await service.publish(view, generation, bounded);
              return await service.search(ask, bounded);
            } catch (inspectError) {
              bounded.throwIfAborted();
              if (
                !(inspectError instanceof RetrievalServiceError) ||
                inspectError.code !== 'unavailable'
              )
                throw inspectError;
              await service.health();
            }
            await fileWorkerRemoveDerivedTree(
              join(ownerRoot, 'indexes', 'retrieval', sha256Hex(partition))
            );
            return await once();
          }
        };
        // The Kernel opens this path at publish. The exclusive write needs it gone first.
        // Both removals, and the removal after a failed write or search, are this path only.
        // A failed final removal does not fail the answer. The next search of this source
        // removes the file before it writes. It cannot remove another PDF's file.
        await fileWorkerRemoveDerivedTree(textPath);
        try {
          await fileWorkerWriteDerivedText(
            {
              directory: textRoot,
              name: textName,
              text,
              byteLength: Buffer.byteLength(text),
              contentDigest: textDigest,
              deadlineAt: Date.now() + SEARCH_TIMEOUT_MS,
            },
            bounded
          );
          return await getCoreStorageClient(dataRoot).inWorkspace(workspaceId, publishAndSearch, {
            signal: bounded,
          });
        } finally {
          await fileWorkerRemoveDerivedTree(textPath).catch(() => undefined);
        }
      });
    run = queued;
    searches.set(key, queued);
    const result = await queued;
    if (
      result.coverage.stale_revisions > 0 ||
      (derivative.coverage.complete && !result.coverage.representations_complete)
    )
      throw unavailable('search failed');
    const hits: Hit[] = [];
    for (const hit of result.hits) {
      if (hit.locator.kind !== 'text') continue;
      const { start, end, original: place } = hit.locator;
      const snippet = hit.snippet;
      hits.push({
        page: pageNumber(place),
        line: lineNumber(text, start),
        startByte: start,
        endByte: end,
        text: snippet,
        ...(Buffer.byteLength(snippet) < end - start ? { truncated: true as const } : {}),
      });
    }
    const kept = hits.slice(0, request.limit);
    return {
      hits: kept,
      more: result.coverage.omitted_matches > 0 || hits.length > request.limit,
    };
  } catch (error) {
    if (signal.aborted)
      throw new OperationError(
        'source_unavailable',
        'This source cannot be given now (cancelled). Nothing of it was shown.',
        409,
        { cause: error }
      );
    if (error instanceof OperationError) throw error;
    if (error instanceof RetrievalServiceError && error.code === 'invalid-request')
      throw new OperationError(
        'invalid_request',
        'This pattern is not one the search can run.',
        400,
        { cause: error }
      );
    const timedOut =
      bounded.aborted ||
      (error instanceof RetrievalServiceError && error.code === 'resource-limited');
    const reason = timedOut ? 'search took too long' : 'search failed';
    throw new OperationError(
      'source_unavailable',
      `This source cannot be given now (${reason}). Nothing of it was shown.`,
      409,
      { cause: error }
    );
  } finally {
    if (run && searches.get(key) === run) searches.delete(key);
  }
}
