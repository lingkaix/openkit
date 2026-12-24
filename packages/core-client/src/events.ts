import {
  isSealedTurnTerminal,
  ProductSseEventEnvelopeSchema,
  ProductTurnSchema,
  type TurnOutcomeStreamEvent,
  TurnOutcomeStreamEventSchema,
} from '@openkit/protocol';
import { z } from 'zod';

import { ProtocolValidationError } from './errors.js';
import { parseJsonResponse } from './http.js';
import type { EventSourceConstructor, EventSourceLike } from './sse.js';

type FetchLike = typeof globalThis.fetch;

/**
 * Validated SSE event envelope delivered by the core event stream.
 */
export type SseEventEnvelope = z.infer<typeof ProductSseEventEnvelopeSchema>;

interface DecodedSseFrame {
  readonly envelope: SseEventEnvelope | null;
  readonly sequence: number;
}

/**
 * Parses one ordinary SSE frame.
 *
 * @param data JSON SSE frame data.
 * @returns Product envelope.
 */
function decodeSseFrame(data: string): DecodedSseFrame {
  let payload: unknown;

  try {
    payload = JSON.parse(data) as unknown;
  } catch (error) {
    throw new ProtocolValidationError(
      {
        path: [],
        code: 'invalid_payload',
        message: 'SSE event failed protocol validation.',
      },
      { cause: error }
    );
  }

  const product = ProductSseEventEnvelopeSchema.safeParse(payload);

  if (product.success) {
    return { envelope: product.data, sequence: product.data.sequence };
  }

  throw new ProtocolValidationError(
    product.error.issues[0] ?? {
      path: [],
      code: 'invalid_payload',
      message: 'SSE event failed protocol validation.',
    },
    { cause: product.error }
  );
}

/**
 * Options for subscribing to one turn's event stream.
 */
export interface SubscribeTurnEventsOptions {
  /** Static headers applied to fetch-based SSE requests. */
  headers?: HeadersInit | undefined;
  workspaceId: string;
  threadId: string;
  turnId: string;
  since?: number;
  baseUrl: string;
  fetch?: FetchLike;
  eventSource?: EventSourceConstructor;
}

interface QueueState {
  readonly values: SseEventEnvelope[];
  readonly errors: unknown[];
  readonly resolvers: Array<() => void>;
}

/**
 * Classifies delivery for an envelope affiliated with the subscribed Turn's terminal event.
 *
 * @param envelope Validated forward-compatible stream envelope.
 * @param options Subscription owner identifiers.
 * @returns Whether to deliver an ordinary event, withhold a candidate completion event, or deliver the matching terminal Turn event and stop.
 */
function classifyTurnEventDelivery(
  envelope: SseEventEnvelope,
  options: SubscribeTurnEventsOptions
): 'deliver' | 'withhold' | 'terminal' {
  const terminalAffiliated =
    envelope.event === 'turn.completed' || envelope.data.type === 'turn-completed';

  if (!terminalAffiliated) {
    return 'deliver';
  }

  if (envelope.event !== 'turn.completed' || envelope.data.type !== 'turn-completed') {
    return 'withhold';
  }

  const turn = ProductTurnSchema.parse(envelope.data.turn);
  const terminal = isSealedTurnTerminal(turn.status);

  return terminal &&
    envelope.workspaceId === options.workspaceId &&
    envelope.threadId === options.threadId &&
    envelope.turnId === options.turnId &&
    turn.owner.kind === 'workspace' &&
    turn.owner.workspaceId === options.workspaceId &&
    turn.threadId === options.threadId &&
    turn.id === options.turnId
    ? 'terminal'
    : 'withhold';
}

/**
 * Subscribes to validated turn events with sequence-aware reconnects.
 */
export function subscribeTurnEvents(
  options: SubscribeTurnEventsOptions
): AsyncIterable<SseEventEnvelope> {
  if (options.fetch !== undefined || options.eventSource === undefined) {
    const fetcher = options.fetch ?? globalThis.fetch;

    if (fetcher === undefined) {
      throw new Error('fetch or EventSource is required to subscribe to turn events');
    }

    return subscribeTurnEventsWithFetch(options, fetcher);
  }

  return subscribeTurnEventsWithEventSource(options, options.eventSource);
}

/**
 * Builds an event URL from the subscription's normalized base and current cursor.
 *
 * @param normalizedBaseUrl Base URL normalized once when the subscription starts.
 * @param options Subscription identifiers to encode at request time.
 * @param lastSeen Latest sequence observed by the selected transport.
 * @returns Relative or absolute event URL with the exact subscription query.
 */
function buildTurnEventsUrl(
  normalizedBaseUrl: string,
  options: SubscribeTurnEventsOptions,
  lastSeen: number
): string {
  const path = `/api/workspaces/${encodeURIComponent(options.workspaceId)}/threads/${encodeURIComponent(
    options.threadId
  )}/events`;
  const params = new URLSearchParams({
    turnId: options.turnId,
    since: String(lastSeen),
  });

  if (normalizedBaseUrl === '') {
    return `${path}?${params.toString()}`;
  }

  const url = new URL(path, normalizedBaseUrl);
  url.search = params.toString();
  return url.toString();
}

/**
 * Subscribes to turn events through a status-aware fetch SSE stream.
 */
function subscribeTurnEventsWithFetch(
  options: SubscribeTurnEventsOptions,
  fetcher: FetchLike
): AsyncIterable<SseEventEnvelope> {
  const normalizedBaseUrl = options.baseUrl.replace(/\/$/, '');
  const queue: QueueState = { values: [], errors: [], resolvers: [] };
  let activeController: AbortController | null = null;
  let stopped = false;
  let lastSeen = options.since ?? 0;

  const wake = (): void => {
    const resolvers = queue.resolvers.splice(0);

    for (const resolve of resolvers) {
      resolve();
    }
  };

  const pushError = (error: unknown): void => {
    queue.errors.push(error);
    stopped = true;
    activeController?.abort();
    wake();
  };

  const pushEvent = (data: string): void => {
    try {
      const decoded = decodeSseFrame(data);

      if (decoded.sequence <= lastSeen) {
        return;
      }

      lastSeen = decoded.sequence;

      if (decoded.envelope === null) {
        return;
      }

      const delivery = classifyTurnEventDelivery(decoded.envelope, options);

      if (delivery === 'withhold') {
        return;
      }

      queue.values.push(decoded.envelope);

      if (delivery === 'terminal') {
        stopped = true;
        activeController?.abort();
      }

      wake();
    } catch (error) {
      pushError(error);
    }
  };

  const run = async (): Promise<void> => {
    while (!stopped) {
      const controller = new AbortController();
      activeController = controller;

      try {
        const response = await fetcher(buildTurnEventsUrl(normalizedBaseUrl, options, lastSeen), {
          credentials: 'include',
          headers: mergeHeaders(options.headers, { accept: 'text/event-stream' }),
          signal: controller.signal,
        });

        if (response.status === 204) {
          stopped = true;
          wake();
          return;
        }

        if (!response.ok) {
          try {
            await parseJsonResponse(response, z.never());
          } catch (error) {
            pushError(error);
          }
          return;
        }

        await readSseBody(response, pushEvent, () => stopped);
      } catch (error) {
        if (!stopped && !isAbortError(error)) {
          pushError(error);
          return;
        }
      } finally {
        if (activeController === controller) {
          activeController = null;
        }
      }
    }
  };

  void run();

  return createIterator(
    queue,
    () => stopped,
    () => {
      stopped = true;
      activeController?.abort();
      wake();
    }
  );
}

/**
 * Merges static request headers with per-request headers.
 */
function mergeHeaders(base: HeadersInit | undefined, headers: HeadersInit): Headers {
  const merged = new Headers(base);

  new Headers(headers).forEach((value, key) => {
    merged.set(key, value);
  });

  return merged;
}

/**
 * Subscribes to turn events through an EventSource fallback.
 */
function subscribeTurnEventsWithEventSource(
  options: SubscribeTurnEventsOptions,
  eventSourceFactory: EventSourceConstructor
): AsyncIterable<SseEventEnvelope> {
  const normalizedBaseUrl = options.baseUrl.replace(/\/$/, '');
  const queue: QueueState = { values: [], errors: [], resolvers: [] };
  let source: EventSourceLike | null = null;
  let stopped = false;
  let terminalSeen = false;
  let lastSeen = options.since ?? 0;

  const wake = (): void => {
    const resolvers = queue.resolvers.splice(0);

    for (const resolve of resolvers) {
      resolve();
    }
  };

  const reopen = (): void => {
    if (stopped) {
      return;
    }

    const previousSource = source;
    source = null;
    previousSource?.close();
    source = new eventSourceFactory(buildTurnEventsUrl(normalizedBaseUrl, options, lastSeen));
    const openedSource = source;

    source.addEventListener('message', (event) => {
      if (stopped || source !== openedSource) return;

      try {
        const decoded = decodeSseFrame((event as MessageEvent<string>).data);

        if (decoded.sequence <= lastSeen) {
          return;
        }

        lastSeen = decoded.sequence;

        if (decoded.envelope === null) {
          return;
        }

        const delivery = classifyTurnEventDelivery(decoded.envelope, options);

        if (delivery === 'withhold') {
          return;
        }

        queue.values.push(decoded.envelope);

        if (delivery === 'terminal') {
          terminalSeen = true;
          stopped = true;
          source?.close();
        }

        wake();
      } catch (error) {
        queue.errors.push(error);
        stopped = true;
        source?.close();
        wake();
      }
    });

    source.addEventListener('error', () => {
      if (source !== openedSource) return;

      if (terminalSeen) {
        source?.close();
        wake();
        return;
      }

      try {
        reopen();
      } catch (error) {
        queue.errors.push(error);
        stopped = true;
        wake();
      }
    });
  };

  reopen();

  return createIterator(
    queue,
    () => stopped,
    () => {
      stopped = true;
      source?.close();
      wake();
    }
  );
}

/**
 * Creates an async iterator over a queued stream.
 */
function createIterator(
  queue: QueueState,
  isStopped: () => boolean,
  stop: () => void
): AsyncIterable<SseEventEnvelope> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<SseEventEnvelope> {
      return {
        async next(): Promise<IteratorResult<SseEventEnvelope>> {
          while (true) {
            const value = queue.values.shift();

            if (value !== undefined) {
              return { value, done: false };
            }

            const error = queue.errors.shift();

            if (error !== undefined) {
              throw error;
            }

            if (isStopped()) {
              return { value: undefined, done: true };
            }

            await new Promise<void>((resolve) => {
              queue.resolvers.push(resolve);
            });
          }
        },
        async return(): Promise<IteratorResult<SseEventEnvelope>> {
          stop();
          return { value: undefined, done: true };
        },
      };
    },
  };
}

/**
 * Reads an SSE response body and dispatches complete data frames.
 */
async function readSseBody(
  response: Response,
  onData: (data: string) => void,
  shouldStop: () => boolean
): Promise<void> {
  const reader = response.body?.getReader();

  if (!reader) {
    return;
  }

  const decoder = new TextDecoder();
  let lineBuffer = '';
  let dataLines: string[] = [];

  const processLine = (rawLine: string): void => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;

    if (line === '') {
      if (dataLines.length > 0) {
        onData(dataLines.join('\n'));
        dataLines = [];
      }
      return;
    }

    if (line.startsWith(':')) {
      return;
    }

    const separator = line.indexOf(':');
    const field = separator === -1 ? line : line.slice(0, separator);
    let value = separator === -1 ? '' : line.slice(separator + 1);

    if (value.startsWith(' ')) {
      value = value.slice(1);
    }

    if (field === 'data') {
      dataLines.push(value);
    }
  };

  const processText = (text: string): void => {
    lineBuffer += text;
    const lines = lineBuffer.split('\n');
    lineBuffer = lines.pop() ?? '';

    for (const line of lines) {
      processLine(line);

      if (shouldStop()) {
        return;
      }
    }
  };

  while (!shouldStop()) {
    const { done, value } = await reader.read();

    if (done) {
      break;
    }

    processText(decoder.decode(value, { stream: true }));
  }

  const tail = decoder.decode();

  if (tail && !shouldStop()) {
    processText(tail);
  }
}

/**
 * Checks whether an error came from an intentional abort.
 */
function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

export type { TurnOutcomeStreamEvent };

/** Options for subscribing to one Workspace's authorized Turn-outcome SSE stream. */
export interface SubscribeWorkspaceTurnOutcomesOptions {
  headers?: HeadersInit | undefined;
  workspaceId: string;
  since?: number | undefined;
  signal?: AbortSignal | undefined;
  baseUrl: string;
  fetch?: FetchLike | undefined;
}

function buildWorkspaceTurnOutcomesUrl(
  normalizedBaseUrl: string,
  workspaceId: string,
  since?: number
): string {
  const path = `/api/workspaces/${encodeURIComponent(workspaceId)}/turn-outcomes`;
  const params = new URLSearchParams();
  if (since !== undefined) params.set('since', String(since));
  const query = params.toString();
  const suffix = query ? `${path}?${query}` : path;
  if (normalizedBaseUrl === '') return suffix;
  const url = new URL(path, normalizedBaseUrl);
  url.search = query;
  return url.toString();
}

/**
 * Subscribes to authorized Workspace-scoped Turn outcomes with cursor-aware reconnects.
 * Access denial (401/403) stops immediately without reconnecting so callers can clear notifications.
 */
export function subscribeWorkspaceTurnOutcomes(
  options: SubscribeWorkspaceTurnOutcomesOptions
): AsyncIterable<TurnOutcomeStreamEvent> {
  const fetcher = options.fetch ?? globalThis.fetch;
  if (fetcher === undefined) {
    throw new Error('fetch is required to subscribe to workspace turn outcomes');
  }
  const normalizedBaseUrl = options.baseUrl.replace(/\/$/, '');
  const values: TurnOutcomeStreamEvent[] = [];
  const errors: unknown[] = [];
  const resolvers: Array<() => void> = [];
  let activeController: AbortController | null = null;
  let stopped = Boolean(options.signal?.aborted);
  let lastCursor: number | undefined = options.since;

  const wake = (): void => {
    const waiting = resolvers.splice(0);
    for (const resolve of waiting) resolve();
  };

  const stop = (): void => {
    stopped = true;
    activeController?.abort();
    wake();
  };

  options.signal?.addEventListener('abort', stop, { once: true });

  const pushError = (error: unknown): void => {
    errors.push(error);
    stop();
  };

  const pushFrame = (data: string): void => {
    try {
      const payload: unknown = JSON.parse(data);
      const parsed = TurnOutcomeStreamEventSchema.safeParse(payload);
      if (!parsed.success) {
        throw new ProtocolValidationError(
          parsed.error.issues[0] ?? {
            path: [],
            code: 'invalid_payload',
            message: 'Turn outcome SSE frame failed protocol validation.',
          },
          { cause: parsed.error }
        );
      }
      const event = parsed.data;
      if (event.type === 'primed') {
        if (lastCursor === undefined || event.cursor > lastCursor) lastCursor = event.cursor;
        values.push(event);
        wake();
        return;
      }
      if (lastCursor !== undefined && event.cursor <= lastCursor) return;
      lastCursor = event.cursor;
      values.push(event);
      wake();
    } catch (error) {
      pushError(error);
    }
  };

  const run = async (): Promise<void> => {
    let attempt = 0;
    while (!stopped) {
      const controller = new AbortController();
      activeController = controller;
      try {
        const response = await fetcher(
          buildWorkspaceTurnOutcomesUrl(normalizedBaseUrl, options.workspaceId, lastCursor),
          {
            credentials: 'include',
            headers: mergeHeaders(options.headers, { accept: 'text/event-stream' }),
            signal: controller.signal,
          }
        );

        if (response.status === 204) {
          stop();
          return;
        }
        if (!response.ok) {
          await parseJsonResponse(response, z.never());
        }
        if (response.body === null) {
          throw new Error('SSE response body was empty.');
        }

        attempt = 0;
        await readSseBody(response, pushFrame, () => stopped);
      } catch (error) {
        if (stopped || isAbortError(error)) {
          wake();
          return;
        }
        // Fail closed on auth/access denial or schema mismatch; retry transient stream drops.
        if (
          error instanceof ProtocolValidationError ||
          (typeof error === 'object' &&
            error !== null &&
            'status' in error &&
            typeof (error as { status: unknown }).status === 'number' &&
            (error as { status: number }).status >= 400 &&
            (error as { status: number }).status < 500)
        ) {
          pushError(error);
          return;
        }
        attempt += 1;
        const delayMs = Math.min(5_000, 250 * 2 ** Math.min(attempt, 4));
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delayMs);
          controller.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true }
          );
        });
      } finally {
        if (activeController === controller) activeController = null;
      }
    }
    wake();
  };

  let started = false;
  return {
    [Symbol.asyncIterator](): AsyncIterator<TurnOutcomeStreamEvent> {
      if (!started) {
        started = true;
        void run();
      }
      return {
        async next(): Promise<IteratorResult<TurnOutcomeStreamEvent>> {
          while (true) {
            const nextValue = values.shift();
            if (nextValue !== undefined) return { value: nextValue, done: false };
            const nextError = errors.shift();
            if (nextError !== undefined) throw nextError;
            if (stopped) return { value: undefined, done: true };
            await new Promise<void>((resolve) => {
              resolvers.push(resolve);
            });
          }
        },
        async return(): Promise<IteratorResult<TurnOutcomeStreamEvent>> {
          stop();
          return { value: undefined, done: true };
        },
      };
    },
  };
}
