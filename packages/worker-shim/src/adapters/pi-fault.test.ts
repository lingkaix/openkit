// openkit-test-platform: posix

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runFaultProbe } from '../test-support/fault-probe-runner.js';

const PROBE_URL = new URL('../test-support/pi-fault-probe.ts', import.meta.url);

// Defaults are image supply; scripted-peer runs never import the developer's native home.
let imageHome: string;
beforeEach(() => {
  imageHome = mkdtempSync(join(tmpdir(), 'pi-fault-image-'));
  vi.stubEnv('HOME', imageHome);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(imageHome, { force: true, recursive: true });
});

describe('Pi scripted-peer failure boundaries', () => {
  it.each([
    'drop',
    'drop-error',
    'malformed-frame',
    'malformed-terminal',
    'premature-close',
    'barrier-timeout',
    'unproved-stop',
  ])(
    'stops or fences %s without escaping the supervisor',
    async (scenario) => {
      const result = await runFaultProbe(PROBE_URL, scenario);
      expect(result.output).not.toMatch(/Unhandled|unhandled rejection/i);
      expect(result.code, result.output).toBe(0);
      expect(result.output).toContain(`PROBE-PASS scripted-peer pi ${scenario}`);
    },
    30_000
  );
});
