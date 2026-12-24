import { takeCoverage } from 'node:v8';

/**
 * Writes this isolate's coverage before a hard kill.
 *
 * A worker is another isolate. This signal does not reach it, and a following SIGKILL does not let it exit.
 */
if (process.env.NODE_V8_COVERAGE) {
  process.on('SIGUSR2', () => {
    try {
      takeCoverage();
    } catch {
      // Coverage is not active yet. The hard stop then keeps nothing of this process.
    }
  });
}
