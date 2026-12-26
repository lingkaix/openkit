import { Readable } from 'node:stream';
import {
  MAX_CONVERSATION_FILE_METADATA_BYTES,
  OPERATION_DEFINITIONS,
  type SubmitConversationRequest,
  type SubmitConversationResponse,
} from '@openkit/app-api-schemas';
import { asOperationError } from '../api-errors.js';
import type { CoreServices } from '../composition/core-module.js';
import { fileRefusal, withUploadedFiles } from '../files/artifacts.js';
import { prepareOperation } from '../operation-admission.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError, projectOperationError } from '../operation-error.js';
import { runDefined } from '../operation-invocation.js';
import { bindRequestId, type FileBodyHandler } from '../operation-json-routes.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';

/** Files that Core received completely for a message that it did not store yet. */
export interface ReceivedFiles {
  /** The private directory that the message takes over. */
  readonly path: string;
  /** Tells that the message is stored. An answer can still take long after that. */
  readonly stored: () => void;
}

/** A message that passed every check of this moment. Nothing of it is stored. */
export interface CheckedMessage {
  /** Core accepted this message before. It gets the first result, and its files are not needed again. */
  readonly isRepeat: boolean;
  readonly send: (files: ReceivedFiles | null) => Promise<SubmitConversationResponse>;
}

const { inputSchema } = OPERATION_DEFINITIONS['conversation.submit'];
type SubmitInput = SubmitConversationRequest & { workspaceId: string; threadId: string };

export type CheckMessage = (
  input: SubmitInput,
  context: AdmittedOperationContext
) => Promise<CheckedMessage>;

/** Sends a message that came as JSON. One with new files comes again with their bytes. */
export async function sendWithoutBytes(
  message: CheckedMessage,
  { fileInputs }: Pick<SubmitConversationRequest, 'fileInputs'>
): Promise<SubmitConversationResponse> {
  if (fileInputs?.length && !message.isRepeat)
    throw new OperationError(
      'file_input_bytes_required',
      'Send this message again with the bytes of its files. Nothing was stored.',
      400
    );
  return message.send(null);
}

/**
 * Takes a message with its files in one body: the message as JSON, then the bytes of each file.
 *
 * The upload may take long. So everything about the message is checked before the first byte of a file
 * is stored, and again after the last one.
 */
export function createMessageFileBody(
  { dataRoot, admission, fileAdmission: fileSpace }: CoreServices,
  check: CheckMessage
): FileBodyHandler {
  const definition = OPERATION_DEFINITIONS['conversation.submit'];
  return async (c, requestId) => {
    const { signal } = c.req.raw;
    const body = new FramedBody(c.req.raw.body);
    try {
      let status: 200 | 201 | 202 | 204 = definition.successStatus;
      const call = await prepareOperation(
        admission,
        definition,
        bindRequestId('conversation.submit', definition, await body.metadata(), requestId),
        {
          kind: 'public',
          actor: c.get('actor'),
          delivery: 'human',
          signal,
          ...(requestId === undefined ? {} : { publicRequestId: requestId }),
          observeSuccessStatus: (observed) => {
            status = observed;
          },
        }
      );
      const checked = <T>(use: (message: CheckedMessage, input: SubmitInput) => T | Promise<T>) =>
        call.run(async ({ input, context }) => {
          if (context.kind === 'bootstrap') throw new Error('A person sends a message.');
          const message = inputSchema.parse(input);
          return use(await check(message, context), message);
        });
      const answer = await checked(async (message, { workspaceId, fileInputs }) => {
        if (!fileInputs?.length)
          throw new OperationError('invalid_request', 'A body of files names its files.', 400);
        return message.isRepeat ? { reply: await message.send(null) } : { workspaceId, fileInputs };
      });
      const output =
        'reply' in answer
          ? answer.reply
          : await withUploadedFiles(
              {
                dataRoot,
                workspaceId: answer.workspaceId,
                destination: 'threads',
                admission: fileSpace,
                files: answer.fileInputs.map(({ sizeBytes, contentDigest }) => ({
                  byteLength: sizeBytes,
                  contentDigest,
                  open: () => Readable.from(body.file(sizeBytes)),
                })),
                signal,
              },
              async ({ directory, settle }) => {
                await body.end();
                // As every command does that changes files, it waits for a copy of the deployment.
                return getCoreStorageClient(dataRoot).asFileWriter(() =>
                  checked((message) =>
                    message.send({
                      path: directory,
                      // The upload settles once and reports a failure of that at its end.
                      stored: () => void settle().catch(() => undefined),
                    })
                  )
                );
              }
            );
      return c.json(await runDefined(definition, () => output), status);
    } catch (error) {
      const refusal = projectOperationError(fileRefusal(error) ?? error);
      return asOperationError(error, refusal, c.get('actor'));
    } finally {
      await body.cancel();
    }
  };
}

const INVALID_FRAME = 'The body does not hold a message and its files.';
const invalidFrame = () => new OperationError('invalid_request', INVALID_FRAME, 400);

/** A body with a length of four bytes, that many bytes of JSON, and then one file after the other. */
class FramedBody {
  readonly #source: ReadableStreamDefaultReader<Uint8Array> | undefined;
  #rest: Uint8Array = new Uint8Array();

  constructor(source: ReadableStream<Uint8Array> | null) {
    this.#source = source?.getReader();
  }

  async metadata(): Promise<unknown> {
    const length = (await this.#exactly(4)).readUInt32BE();
    if (length < 1 || length > MAX_CONVERSATION_FILE_METADATA_BYTES) throw invalidFrame();
    const text = await this.#exactly(length);
    try {
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(text));
    } catch (cause) {
      throw new OperationError('invalid_request', INVALID_FRAME, 400, { cause });
    }
  }

  async *file(byteLength: number): AsyncGenerator<Buffer> {
    for (let left = byteLength; left > 0; ) {
      const part = await this.#next(left);
      if (!part) throw invalidFrame();
      left -= part.byteLength;
      yield part;
    }
  }

  async end(): Promise<void> {
    if (await this.#next(1)) throw invalidFrame();
  }

  /** Leaves the rest of the body unread. */
  async cancel(): Promise<void> {
    await this.#source?.cancel().catch(() => undefined);
  }

  async #exactly(byteLength: number): Promise<Buffer> {
    const parts: Buffer[] = [];
    for await (const part of this.file(byteLength)) parts.push(part);
    return Buffer.concat(parts);
  }

  /** The next bytes, at most `limit` of them, or null at the end. */
  async #next(limit: number): Promise<Buffer | null> {
    while (this.#rest.byteLength === 0) {
      const { done, value } = (await this.#source?.read()) ?? { done: true };
      if (done || !value) return null;
      this.#rest = value;
    }
    const { buffer, byteOffset, byteLength } = this.#rest;
    const taken = Math.min(limit, byteLength);
    this.#rest = this.#rest.subarray(taken);
    return Buffer.from(buffer, byteOffset, taken);
  }
}
