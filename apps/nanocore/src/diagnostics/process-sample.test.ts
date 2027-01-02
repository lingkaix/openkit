// openkit-test-platform: posix
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { shutdownTelemetry, startTelemetry, startTurnQueueWaitTelemetry } from '../telemetry.js';
import { createProcessDiagnosticsSample } from './process-sample.js';

const VALID_ENDPOINT = 'http://127.0.0.1:4318';
const tempRoots: string[] = [];

afterEach(async () => {
  try {
    await shutdownTelemetry();
  } finally {
    for (const dir of tempRoots.splice(0)) {
      await fs.chmod(dir, 0o700).catch(() => {});
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('App Diagnostics process sample', () => {
  it('projects nested process.telemetry flags from admitted configuration with local null when off', () => {
    const observedAt = new Date('2026-09-09T12:00:00.000Z');
    const sample = createProcessDiagnosticsSample({
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: VALID_ENDPOINT, OTEL_SDK_DISABLED: 'true' },
      memory: {
        arrayBuffers: 0,
        external: 0,
        heapTotal: 30,
        heapUsed: 20,
        rss: 10,
      },
      nodeVersion: 'v24.0.0',
      now: observedAt,
      uptimeSeconds: 1.5,
    });

    expect(sample).toEqual({
      observedAt: '2026-09-09T12:00:00.000Z',
      nodeVersion: 'v24.0.0',
      uptimeSeconds: 1.5,
      memory: {
        rssBytes: 10,
        heapUsedBytes: 20,
        heapTotalBytes: 30,
      },
      telemetry: {
        enabled: false,
        exportConfigured: true,
        local: null,
      },
    });
    expect(sample).not.toHaveProperty('hostHealthy');
    expect(sample).not.toHaveProperty('buildId');
  });

  it('keeps local capture enabled when unsupported headers disable external export', () => {
    const sample = createProcessDiagnosticsSample({
      env: {
        OTEL_EXPORTER_OTLP_ENDPOINT: VALID_ENDPOINT,
        OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=secret-token',
      },
      memory: {
        arrayBuffers: 0,
        external: 0,
        heapTotal: 1,
        heapUsed: 1,
        rss: 1,
      },
      nodeVersion: 'v24.0.0',
      now: new Date('2026-09-09T12:00:00.000Z'),
      uptimeSeconds: 1,
    });
    expect(JSON.stringify(sample)).not.toContain('secret-token');
    expect(sample.telemetry).toEqual({ enabled: true, exportConfigured: true, local: null });
  });

  it('reads live local telemetry bytes from disk without host paths, rolls todayBytes to zero at idle midnight, and reports null counts on read faults', async () => {
    const parent = await fs.mkdtemp(join(tmpdir(), 'process-sample-telemetry-'));
    tempRoots.push(parent);
    const telemetryDirectory = join(parent, 'data.telemetry');

    startTelemetry({
      bootId: 'boot_process-sample',
      telemetryDirectory,
      readReserveBytes: () => 0,
      env: {
        OPENKIT_TELEMETRY_LOCAL_MAX_BYTES: '65536',
        OPENKIT_TELEMETRY_LOCAL_MAX_BYTES_PER_DAY: '16384',
      },
    } as never);
    const handle = startTurnQueueWaitTelemetry({ turnId: 'turn_sample_live' });
    handle.finish('success');

    // Wait for asyncBatchSpanProcessor or force check via repeated brief wait until file lands.
    const todayUtc = new Date().toISOString().slice(0, 10);
    let activeSample = createProcessDiagnosticsSample({
      now: new Date(`${todayUtc}T12:00:00.000Z`),
    });
    const deadline = Date.now() + 6_000;
    while (
      ((activeSample.telemetry as { local?: { usedBytes: number | null } | null }).local
        ?.usedBytes ?? 0) === 0 &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      activeSample = createProcessDiagnosticsSample({ now: new Date(`${todayUtc}T12:00:00.000Z`) });
    }

    const entries = await fs.readdir(telemetryDirectory);
    expect(entries.length).toBeGreaterThan(0);
    const onDiskBytes = (
      await Promise.all(
        entries.map(async (name) => (await fs.lstat(join(telemetryDirectory, name))).size)
      )
    ).reduce((sum, size) => sum + size, 0);

    const local = (
      activeSample.telemetry as {
        local?: {
          usedBytes: number | null;
          limitBytes: number;
          todayBytes: number | null;
          dailyLimitBytes: number;
          droppedRequests: number;
        } | null;
      }
    ).local;
    expect(local).toEqual({
      usedBytes: onDiskBytes,
      limitBytes: 65_536,
      todayBytes: onDiskBytes,
      dailyLimitBytes: 16_384,
      droppedRequests: 0,
    });
    expect(JSON.stringify(activeSample)).not.toContain(parent);
    expect(JSON.stringify(activeSample)).not.toContain('data.telemetry');

    // Idle UTC midnight rollover reports todayBytes === 0 immediately before any new export.
    const nextDaySample = createProcessDiagnosticsSample({
      now: new Date('2099-01-01T00:00:01.000Z'),
    });
    expect((nextDaySample.telemetry as { local?: unknown }).local).toEqual({
      usedBytes: onDiskBytes,
      limitBytes: 65_536,
      todayBytes: 0,
      dailyLimitBytes: 16_384,
      droppedRequests: 0,
    });

    // Unreadable or symlink-replaced directory reports unknown (null) byte counts, never zero or stale numbers.
    const moved = join(parent, 'moved-telemetry');
    await fs.rename(telemetryDirectory, moved);
    await fs.symlink(moved, telemetryDirectory, 'dir');
    const faultSample = createProcessDiagnosticsSample({
      now: new Date(`${todayUtc}T12:05:00.000Z`),
    });
    expect((faultSample.telemetry as { local?: unknown }).local).toEqual({
      usedBytes: null,
      limitBytes: 65_536,
      todayBytes: null,
      dailyLimitBytes: 16_384,
      droppedRequests: 0,
    });
  });
});
