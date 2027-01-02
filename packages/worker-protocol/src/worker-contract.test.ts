import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  canonicalWorkerLiveReport,
  findSupportedWorkerAdapterPair,
  parseWorkerLiveReport,
  recognizedWorkerFeatures,
  WORKER_CONTRACT_V2,
  WORKER_LIVE_REPORT_MAX_ADAPTERS,
  WORKER_LIVE_REPORT_MAX_FEATURES,
  WORKER_LIVE_STEER_FEATURE,
  WORKER_SUPPORTED_ADAPTER_PAIRS,
  WorkerLiveReportEmissionSchema,
} from './worker-contract.js';

describe('worker contract v2 live report', () => {
  it('admits a valid v2 report and ignores unknown optional fields and features', () => {
    const raw = {
      contract: WORKER_CONTRACT_V2,
      extraDescriptiveField: { note: 'ignored' },
      adapters: [
        {
          kind: 'codex',
          nativeVersion: '0.180.0',
          features: [WORKER_LIVE_STEER_FEATURE, 'future.optional.feature'],
          buildHint: 'ignored',
        },
        {
          kind: 'custom-harness',
          nativeVersion: '1.0.0',
          features: [],
        },
      ],
    };

    const parsed = parseWorkerLiveReport(raw);
    expect(parsed).toEqual({
      contract: WORKER_CONTRACT_V2,
      adapters: [
        {
          kind: 'codex',
          nativeVersion: '0.180.0',
          features: [WORKER_LIVE_STEER_FEATURE, 'future.optional.feature'],
        },
        {
          kind: 'custom-harness',
          nativeVersion: '1.0.0',
          features: [],
        },
      ],
    });
    expect(recognizedWorkerFeatures(parsed!.adapters[0]!.features)).toEqual([
      WORKER_LIVE_STEER_FEATURE,
    ]);
  });

  it('refuses malformed reports, duplicate kinds, oversize payloads, and unknown requiredFeatures', () => {
    const cases: unknown[] = [
      null,
      undefined,
      'openkit-worker-v2',
      [],
      {},
      { contract: '', adapters: [] },
      { contract: 'openkit-worker-v2\n', adapters: [] },
      { contract: WORKER_CONTRACT_V2, adapters: 'codex' },
      {
        contract: WORKER_CONTRACT_V2,
        adapters: [
          { kind: 'codex', nativeVersion: '0.180.0', features: [] },
          { kind: 'codex', nativeVersion: '0.180.0', features: [] },
        ],
      },
      {
        contract: WORKER_CONTRACT_V2,
        adapters: [{ kind: 'codex', nativeVersion: '', features: [] }],
      },
      {
        contract: WORKER_CONTRACT_V2,
        adapters: [
          { kind: 'codex', nativeVersion: '0.180.0', features: ['turn.steer', 'turn.steer'] },
        ],
      },
      {
        contract: WORKER_CONTRACT_V2,
        requiredFeatures: ['future.mandatory'],
        adapters: [],
      },
      {
        contract: WORKER_CONTRACT_V2,
        adapters: [
          {
            kind: 'codex',
            nativeVersion: '0.180.0',
            features: [],
            requiredFeatures: ['future.adapter.mandatory'],
          },
        ],
      },
      {
        contract: WORKER_CONTRACT_V2,
        actor: { kind: 'user', id: 'spoof' },
        adapters: [],
      },
      {
        contract: WORKER_CONTRACT_V2,
        adapters: Array.from({ length: WORKER_LIVE_REPORT_MAX_ADAPTERS + 1 }, (_, index) => ({
          kind: `adapter-${index}`,
          nativeVersion: '1.0.0',
          features: [],
        })),
      },
      {
        contract: WORKER_CONTRACT_V2,
        adapters: [
          {
            kind: 'codex',
            nativeVersion: '0.180.0',
            features: Array.from(
              { length: WORKER_LIVE_REPORT_MAX_FEATURES + 1 },
              (_, index) => `feat-${index}`
            ),
          },
        ],
      },
      {
        contract: WORKER_CONTRACT_V2,
        adapters: [],
        bloat: 'x'.repeat(9000),
      },
    ];

    for (const candidate of cases) {
      expect(parseWorkerLiveReport(candidate), JSON.stringify(candidate)?.slice(0, 120)).toBeNull();
    }
  });

  it('produces identical canonical keys regardless of adapter or feature order', () => {
    const left = WorkerLiveReportEmissionSchema.parse({
      contract: WORKER_CONTRACT_V2,
      adapters: [
        { kind: 'pi', nativeVersion: '1.11.0', features: ['turn.steer', 'z.opt'] },
        { kind: 'codex', nativeVersion: '0.180.0', features: ['a.opt', 'turn.steer'] },
      ],
    });
    const right = WorkerLiveReportEmissionSchema.parse({
      contract: WORKER_CONTRACT_V2,
      adapters: [
        { kind: 'codex', nativeVersion: '0.180.0', features: ['turn.steer', 'a.opt'] },
        { kind: 'pi', nativeVersion: '1.11.0', features: ['z.opt', 'turn.steer'] },
      ],
    });
    expect(canonicalWorkerLiveReport(left)).toBe(canonicalWorkerLiveReport(right));
  });

  it('supports each adapter at the version that the Worker image installs, with its steering', () => {
    const installed = JSON.parse(
      readFileSync(
        new URL('../../../containers/worker-runtimes/versions.json', import.meta.url),
        'utf8'
      )
    );
    expect(WORKER_SUPPORTED_ADAPTER_PAIRS).toEqual([
      { kind: 'codex', nativeVersion: installed.codex.version, features: ['turn.steer'] },
      { kind: 'opencode', nativeVersion: installed.opencode.version, features: [] },
      { kind: 'pi', nativeVersion: installed.pi.version, features: ['turn.steer'] },
    ]);
  });

  it('finds the features of an adapter only for its exact tested version', () => {
    for (const pair of WORKER_SUPPORTED_ADAPTER_PAIRS) {
      expect(findSupportedWorkerAdapterPair(pair.kind, pair.nativeVersion)).toEqual(pair);
      expect(findSupportedWorkerAdapterPair(pair.kind, `${pair.nativeVersion}1`)).toBeUndefined();
    }
    expect(WORKER_SUPPORTED_ADAPTER_PAIRS.length).toBeGreaterThan(0);
  });
});
