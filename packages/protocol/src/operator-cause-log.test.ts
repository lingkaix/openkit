import { describe, expect, it, vi } from 'vitest';
import { logRedactedErrorCause } from './operator-cause-log.js';

function capture(error: unknown): readonly { class: string }[] {
  const sink = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    logRedactedErrorCause('review', error);
    const record = sink.mock.calls[0]?.[1] as { causes: { class: string }[] };
    return record.causes;
  } finally {
    sink.mockRestore();
  }
}

function countedArray(entries: unknown[]): { readonly array: unknown[]; reads: () => number } {
  let reads = 0;
  const array = new Proxy(entries, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads += 1;
      return Reflect.get(target, key, receiver);
    },
  });
  return { array, reads: () => reads };
}

describe('operator cause inspection budget', () => {
  it('stops a self-reference aggregate after the shared budget', () => {
    const aggregate = new AggregateError([]);
    const counted = countedArray(Array.from({ length: 2000 }, () => aggregate));
    aggregate.errors = counted.array;
    const causes = capture(aggregate);
    expect(counted.reads()).toBe(7);
    expect(causes).toHaveLength(1);
  });

  it('stops a null aggregate after the shared budget', () => {
    const aggregate = new AggregateError([]);
    const counted = countedArray(Array.from({ length: 2000 }, () => null));
    aggregate.errors = counted.array;
    const causes = capture(aggregate);
    expect(counted.reads()).toBe(7);
    expect(causes).toHaveLength(1);
  });

  it('reads seven distinct entries and emits eight links', () => {
    const aggregate = new AggregateError([]);
    const counted = countedArray(Array.from({ length: 2000 }, () => ({})));
    aggregate.errors = counted.array;
    const causes = capture(aggregate);
    expect(counted.reads()).toBe(7);
    expect(causes).toHaveLength(8);
  });

  it('keeps the depth limit at eight links', () => {
    let linked: Error = new Error('root');
    for (let index = 0; index < 30; index += 1) linked = new Error('outer', { cause: linked });
    expect(capture(linked)).toHaveLength(8);
  });

  it('does not call a constructor getter', () => {
    let gets = 0;
    const error = Object.defineProperty({}, 'constructor', {
      get() {
        gets += 1;
        return Object;
      },
    });
    capture(error);
    expect(gets).toBe(0);
  });
});
