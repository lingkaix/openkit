import { ApiCallError, type CoreClient, parseJsonResponse } from '@openkit/core-client';
import { MetaResponseSchema } from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CoreClientProvider, useConnection } from '../../../app/core-client';
import { useLiveThreadItems } from '../data';
import { readRetryAfterSeconds, retryAfterDelayMs } from './degraded';

afterEach(() => {
  vi.useRealTimers();
});

function Probe() {
  useConnection();
  return null;
}

function StreamProbe() {
  useLiveThreadItems('ws_busy', 'th_busy', true, true);
  return null;
}

function headerError(header: string): ApiCallError {
  return new ApiCallError(503, 'busy', { retryAfter: header });
}

describe('busy Retry-After', () => {
  const now = Date.parse('2026-11-18T00:00:00.000Z');

  it('uses the HTTP Retry-After header ahead of error.details.retryAfter', () => {
    const withDetails = new ApiCallError(503, 'busy', {
      details: { retryAfter: 9 },
      retryAfter: '3',
    });
    expect(readRetryAfterSeconds(withDetails, now)).toBe(3);
  });

  it('honours a Retry-After delta-seconds header when details omit it', () => {
    expect(readRetryAfterSeconds(headerError('7'), now)).toBe(7);
  });

  it('honours a Retry-After HTTP-date header', () => {
    expect(readRetryAfterSeconds(headerError('Wed, 18 Nov 2026 00:00:30 GMT'), now)).toBe(30);
  });

  it('rejects an IMF-fixdate calendar rollover and falls back to details.retryAfter', () => {
    const invalid = new ApiCallError(503, 'busy', {
      details: { retryAfter: 8 },
      retryAfter: 'Sun, 31 Nov 2026 00:00:00 GMT',
    });
    expect(readRetryAfterSeconds(invalid, now)).toBe(8);
  });

  it('uses error.details.retryAfter when the header is not a valid delay', () => {
    const withDetails = new ApiCallError(503, 'busy', {
      details: { retryAfter: 8 },
      retryAfter: 'garbage 11',
    });
    expect(readRetryAfterSeconds(withDetails, now)).toBe(8);
  });

  it('waits 20 seconds when a Retry-After header is not a delay', () => {
    for (const header of ['-1', 'garbage 11', '1e2', '0x10', '1.5']) {
      expect(readRetryAfterSeconds(headerError(header), now)).toBe(20);
    }
  });

  it('caps a large delay so the timer cannot overflow to an immediate retry', () => {
    expect(retryAfterDelayMs(3_000_000)).toBe(2_147_483_647);
    const saturated = readRetryAfterSeconds(headerError('1'.repeat(309)), now);
    expect(retryAfterDelayMs(saturated)).toBe(2_147_483_647);
  });

  it('does not probe again before the advertised Retry-After', async () => {
    vi.useFakeTimers();
    const error = new ApiCallError(503, 'busy', { retryAfter: '60' });
    const meta = vi.fn().mockRejectedValue(error);
    const client = { core: { meta }, operations: {} } as unknown as CoreClient;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <CoreClientProvider client={client}>
          <Probe />
        </CoreClientProvider>
      </QueryClientProvider>
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(meta).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(meta).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(40_000);
    });
    expect(meta).toHaveBeenCalledTimes(2);
  });

  it('honours Retry-After on the plain-text proxy error that carried it', async () => {
    async function failed(header: string): Promise<ApiCallError> {
      try {
        await parseJsonResponse(
          new Response('upstream unavailable', { status: 503, headers: { 'Retry-After': header } }),
          MetaResponseSchema
        );
      } catch (error) {
        if (error instanceof ApiCallError) return error;
        throw error;
      }
      throw new Error('expected the proxy response to fail');
    }
    const sixty = await failed('60');
    const five = await failed('5');
    expect(sixty.requestId).toBeUndefined();
    expect(five.requestId).toBeUndefined();
    expect(sixty.retryAfter).toBe('60');
    expect(five.retryAfter).toBe('5');
    expect(readRetryAfterSeconds(sixty, now)).toBe(60);
    expect(readRetryAfterSeconds(five, now)).toBe(5);
  });

  it('continues polling after consecutive busy responses advertise Retry-After zero', async () => {
    vi.useFakeTimers();
    const error = new ApiCallError(503, 'busy', { retryAfter: '0' });
    const meta = vi.fn().mockRejectedValue(error);
    const client = { core: { meta }, operations: {} } as unknown as CoreClient;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <CoreClientProvider client={client}>
          <Probe />
        </CoreClientProvider>
      </QueryClientProvider>
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(meta).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(meta).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(meta).toHaveBeenCalledTimes(3);
  });

  it('floors consecutive busy stream retries at one second when Retry-After is zero', async () => {
    const error = new ApiCallError(503, 'busy', { retryAfter: '0' });
    const timeout = vi.spyOn(globalThis, 'setTimeout');
    const subscribeTurnEvents = vi.fn(() => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          throw error;
        },
        return: async () => ({ done: true as const }),
      }),
    }));
    const client = {
      core: { meta: async () => ({}), subscribeTurnEvents },
      operations: {
        'thread.dashboard': async () => ({
          viewerUserId: 'usr_00000000-0000-7000-8000-000000000001',
          turns: [{ id: 'tu_busy', status: 'running', items: [] }],
          participants: [],
        }),
      },
    } as unknown as CoreClient;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <CoreClientProvider client={client}>
          <StreamProbe />
        </CoreClientProvider>
      </QueryClientProvider>
    );
    await waitFor(() => expect(subscribeTurnEvents).toHaveBeenCalledTimes(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(subscribeTurnEvents).toHaveBeenCalledTimes(1);
    const streamRetryDelays = timeout.mock.calls
      .map((call) => call[1])
      .filter((delay): delay is number => typeof delay === 'number');
    expect(streamRetryDelays).toContain(1_000);
    timeout.mockRestore();
  });

  it('carries Retry-After from a schema-valid JSON error response', async () => {
    try {
      await parseJsonResponse(
        new Response(
          JSON.stringify({ code: 'busy', message: 'busy', details: { retryAfter: 20 } }),
          { status: 503, headers: { 'Retry-After': '4' } }
        ),
        MetaResponseSchema
      );
      throw new Error('expected the response to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(ApiCallError);
      expect((error as ApiCallError).retryAfter).toBe('4');
      expect(readRetryAfterSeconds(error, now)).toBe(4);
    }
  });
});
