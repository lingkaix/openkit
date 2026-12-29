import { act, renderHook } from '@testing-library/react';
import { createElement } from 'react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { useTimelineSheets } from './PhoneChrome';

describe('phone sheet stack', () => {
  it('returns to the first sheet on the same Thread after opening a third', () => {
    const thread = '/w/ws/t/th';
    const { result } = renderHook(
      () => ({
        ...useTimelineSheets(),
        pathname: useLocation().pathname,
        navigate: useNavigate(),
      }),
      {
        wrapper: ({ children }) =>
          createElement(MemoryRouter, { initialEntries: [thread] }, children),
      }
    );
    const empty = {
      pathname: thread,
      decisionId: null,
      stepsTurnId: null,
      inspectTurnId: null,
      under: null,
    };
    const first = { kind: 'decision', id: 'ap_1' } as const;

    act(() => result.current.open(first.kind, first.id));
    expect(result.current).toMatchObject({ ...empty, decisionId: first.id });

    act(() => result.current.open('steps', 'tu_1'));
    expect(result.current).toMatchObject({ ...empty, stepsTurnId: 'tu_1', under: first });

    // DESIGN.md §3.4 limits the stack to two sheets and keeps Back on the Thread.
    act(() => result.current.open('inspect', 'tu_2'));
    expect(result.current).toMatchObject({ ...empty, inspectTurnId: 'tu_2', under: first });

    act(() => {
      void result.current.navigate(-1);
    });
    expect(result.current).toMatchObject({ ...empty, decisionId: first.id });

    act(() => {
      void result.current.navigate(-1);
    });
    expect(result.current).toMatchObject(empty);
  });
});
