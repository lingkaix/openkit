import { describe, expect, it } from 'vitest';
import { nextSheetStack } from './phone';

describe('phone sheet stack', () => {
  it('keeps the first sheet underneath when a third replaces the second', () => {
    const first = { kind: 'decision' as const, id: 'ap_1' };
    const second = { kind: 'steps' as const, id: 'tu_1' };
    const third = { kind: 'inspect' as const, id: 'tu_2' };
    const two = nextSheetStack([first], second.kind, second.id);
    expect(two).toEqual({ mode: 'push', stack: [first, second] });
    expect(nextSheetStack(two.stack, third.kind, third.id)).toEqual({
      mode: 'replace',
      stack: [first, third],
    });
  });
});
