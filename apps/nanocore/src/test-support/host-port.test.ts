// openkit-test-platform: posix
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { afterAll, expect, it } from 'vitest';
import { disposeCores } from './core-process.js';
import { reserveHostPort } from './host-port.js';

afterAll(disposeCores);

it('keeps the Host port out of another test process before Core starts and between restarts', async () => {
  const port = await reserveHostPort();
  const module = new URL('./host-port.ts', import.meta.url).href;
  const other = () =>
    Number(
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { reserveHostPort } from ${JSON.stringify(module)};
          console.log(await reserveHostPort(new Set(), ${port}));`,
        ],
        { timeout: 10_000 }
      )
    );
  for (let start = 0; start < 2; start++) {
    const chosen = other();
    expect(Number.isInteger(chosen)).toBe(true);
    expect(chosen).not.toBe(port);
    const core = createServer();
    core.listen(port, '127.0.0.1');
    await once(core, 'listening');
    await new Promise<void>((resolve) => core.close(() => resolve()));
  }
});
