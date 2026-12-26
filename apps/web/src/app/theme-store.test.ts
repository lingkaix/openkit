import { afterEach, describe, expect, it } from 'vitest';
import { useThemeStore } from './theme-store';

describe('stored appearance', () => {
  afterEach(() => {
    useThemeStore.setState(useThemeStore.getInitialState());
    localStorage.removeItem('openkit-theme');
  });

  it.each([
    [{ theme: 'light', style: 'spectrum' }, 'light', 'spectrum'],
    [{ theme: 'dark', style: 'classic' }, 'dark', 'classic'],
    [{ theme: 'system', style: 'classic' }, 'system', 'classic'],
    [{ theme: 'unknown', style: 'classic' }, 'system', 'classic'],
    [{ theme: 'dark', style: 'unknown' }, 'dark', 'spectrum'],
    [null, 'system', 'spectrum'],
    [{}, 'system', 'spectrum'],
    [{ theme: [], style: 42 }, 'system', 'spectrum'],
  ] as const)('restores %j as %s and %s', async (state, theme, style) => {
    localStorage.setItem('openkit-theme', JSON.stringify({ state, version: 2 }));
    await useThemeStore.persist.rehydrate();
    expect(useThemeStore.getState()).toMatchObject({ theme, style });
  });
});
