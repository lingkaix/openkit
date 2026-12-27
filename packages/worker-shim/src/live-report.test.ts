import { WORKER_CONTRACT_V2, WORKER_LIVE_STEER_FEATURE } from '@openkit/worker-protocol';
import { describe, expect, it } from 'vitest';
import { discoverWorkerLiveReport, type WorkerAdapterVersionProber } from './live-report.js';

describe('discoverWorkerLiveReport', () => {
  it('reports all runnable adapters with parsed versions and features', async () => {
    const prober: WorkerAdapterVersionProber = {
      async probeVersion(command) {
        if (command === 'codex') return 'codex-cli 0.180.0';
        if (command === 'opencode') return 'opencode v2.4.3';
        if (command === 'pi') return '1.11.0';
        return null;
      },
      async hasExecutable(command) {
        return command === 'openkit-pi-runtime-host';
      },
    };

    const report = await discoverWorkerLiveReport({ prober });
    expect(report).toEqual({
      contract: WORKER_CONTRACT_V2,
      adapters: [
        { kind: 'codex', nativeVersion: '0.180.0', features: [WORKER_LIVE_STEER_FEATURE] },
        { kind: 'opencode', nativeVersion: '2.4.3', features: [] },
        { kind: 'pi', nativeVersion: '1.11.0', features: [WORKER_LIVE_STEER_FEATURE] },
      ],
    });
  });

  it('omits absent adapters and requires openkit-pi-runtime-host for pi', async () => {
    const prober: WorkerAdapterVersionProber = {
      async probeVersion(command) {
        if (command === 'codex') return 'codex-cli 0.180.0\n';
        if (command === 'pi') return '1.11.0';
        return null;
      },
      async hasExecutable() {
        return false;
      },
    };

    const report = await discoverWorkerLiveReport({ prober });
    expect(report).toEqual({
      contract: WORKER_CONTRACT_V2,
      adapters: [
        { kind: 'codex', nativeVersion: '0.180.0', features: [WORKER_LIVE_STEER_FEATURE] },
      ],
    });
  });

  it('omits adapters whose version output is malformed', async () => {
    const prober: WorkerAdapterVersionProber = {
      async probeVersion(command) {
        if (command === 'codex') return 'not a version string with spaces';
        if (command === 'opencode') return '';
        return null;
      },
      async hasExecutable() {
        return false;
      },
    };

    const report = await discoverWorkerLiveReport({ prober });
    expect(report).toEqual({
      contract: WORKER_CONTRACT_V2,
      adapters: [],
    });
  });
});
