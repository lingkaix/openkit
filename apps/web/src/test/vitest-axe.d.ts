import type { AxeMatchers } from 'vitest-axe/matchers';

// Vitest 5 types custom matchers via `Matchers<R, T>` in the `vitest` module; vitest-axe only
// augments the legacy global `Vi` namespace, so bridge its matchers here.
declare module 'vitest' {
  interface Matchers<R extends void | Promise<void> = void | Promise<void>, T = unknown>
    extends AxeMatchers {}
}
