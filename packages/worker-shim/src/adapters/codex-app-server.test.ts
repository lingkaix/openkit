import { ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { LIFECYCLE_DEFAULTS } from '../lifecycle-deadline.js';
import {
  CODEX_APPROVAL_POLICY,
  CODEX_COMMAND_APPROVAL_DECISIONS,
  CODEX_ELICITATION_ACTIONS,
  CODEX_SANDBOX,
  CODEX_THREAD_ITEM_TYPES,
  CODEX_TURN_START_ALWAYS_SENT_FIELDS,
  CODEX_TURN_START_REQUIRED_FIELDS,
  CODEX_TURN_STATUSES,
  CodexAppServer,
  type CodexAuthTokensRefreshReply,
} from './codex-app-server.js';

/** Unspawned stdio transport; the test owns its native frames and observes response writes. */
function diagnosticFixture(
  values: string[] = [],
  options: {
    readonly onBroken?: (reason: string) => void;
    readonly refreshAuthTokens?: ConstructorParameters<typeof CodexAppServer>[5];
  } = {}
) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdio: ChildProcessWithoutNullStreams['stdio'] = [stdin, stdout, stderr, null, null];
  const child = Object.assign(new ChildProcess(), { stdin, stdout, stderr, stdio });
  const rpc = new CodexAppServer(
    child,
    values,
    () => undefined,
    options.onBroken ?? (() => undefined),
    undefined,
    options.refreshAuthTokens
  );
  return {
    rpc,
    stdin,
    stdout,
    stderr,
    close: () => {
      stdin.destroy();
      stdout.destroy();
      stderr.destroy();
    },
  };
}

// Work Data Retention, Confidentiality: late known material must not survive stream truncation.
it('excludes a late registered long credential split across stderr chunks', () => {
  const values: string[] = [];
  const f = diagnosticFixture(values);
  const credential = 'a'.repeat(22_000) + 'Z';
  values.push(credential);
  try {
    f.stderr.write(Buffer.from(credential.slice(0, 20_000)));
    f.stderr.write(Buffer.from(credential.slice(20_000)));
    const diagnostic = f.rpc.stderrDiagnostic();
    // Keep the synthetic credential and diagnostic out of failed assertion output.
    expect(diagnostic.includes(credential.slice(0, 16_384))).toBe(false);
    expect(Buffer.byteLength(diagnostic) <= 16 * 1024).toBe(true);
  } finally {
    f.close();
  }
});

it('preserves exclusion of a short credential split across stderr chunks', () => {
  const credential = 'synthetic-small-credential';
  const f = diagnosticFixture([credential]);
  try {
    f.stderr.write(Buffer.from(credential.slice(0, 8)));
    f.stderr.write(Buffer.from(credential.slice(8)));
    const diagnostic = f.rpc.stderrDiagnostic();
    expect(diagnostic === '[redacted]').toBe(true);
    expect(diagnostic.includes(credential)).toBe(false);
  } finally {
    f.close();
  }
});

it('preserves exact ordinary diagnostic text across stderr chunks', () => {
  const f = diagnosticFixture();
  try {
    f.stderr.write(Buffer.from('ordinary '));
    f.stderr.write(Buffer.from('diagnostic text'));
    expect(f.rpc.stderrDiagnostic() === 'ordinary diagnostic text').toBe(true);
  } finally {
    f.close();
  }
});

it('preserves the exact 16 KiB ordinary diagnostic prefix', () => {
  const f = diagnosticFixture();
  try {
    f.stderr.write(Buffer.from('p'.repeat(20_000)));
    const diagnostic = f.rpc.stderrDiagnostic();
    expect(diagnostic === 'p'.repeat(16 * 1024)).toBe(true);
    expect(Buffer.byteLength(diagnostic)).toBe(16 * 1024);
  } finally {
    f.close();
  }
});

// Codex native control deadline: a pending private refresh must lose its original allowance.
it('aborts the pending private refresh callback at the native request deadline', async () => {
  const held = Promise.withResolvers<CodexAuthTokensRefreshReply>();
  const complete = vi.fn(() => Promise.resolve());
  const reply = {
    result: {
      accessToken: 'synthetic-refresh-access',
      chatgptAccountId: 'synthetic-refresh-account',
      chatgptPlanType: null,
    },
    complete,
  };
  // The optional test parameter permits observing the same callback on OLD without setup refusal.
  const refreshAuthTokens = vi.fn((_params: unknown, _signal?: AbortSignal) => held.promise);
  const onBroken = vi.fn<(reason: string) => void>();
  const f = diagnosticFixture([], { onBroken, refreshAuthTokens });
  let responseWrites = 0;
  f.stdin.on('data', () => {
    responseWrites += 1;
  });
  vi.useFakeTimers();
  try {
    const params = { reason: 'unauthorized', previousAccountId: 'synthetic-refresh-account' };
    f.stdout.write(
      `${JSON.stringify({ id: 1, method: 'account/chatgptAuthTokens/refresh', params })}\n`
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(refreshAuthTokens).toHaveBeenCalledTimes(1);
    expect(refreshAuthTokens.mock.calls[0]?.[0]).toEqual(params);
    const signal = refreshAuthTokens.mock.calls[0]?.[1];

    await vi.advanceTimersByTimeAsync(LIFECYCLE_DEFAULTS.nativeRequestMs - 1);
    expect(signal?.aborted ?? false).toBe(false);
    expect(onBroken).not.toHaveBeenCalled();
    expect(responseWrites).toBe(0);
    expect(complete).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(onBroken.mock.calls).toEqual([
      ['Codex native authentication refresh deadline expired.'],
    ]);
    const abortedAtDeadline = signal?.aborted;

    // A late reply cannot write or complete. Join the callback before the deciding assertion.
    held.resolve(reply);
    await held.promise;
    await vi.advanceTimersByTimeAsync(0);
    expect(responseWrites).toBe(0);
    expect(complete).not.toHaveBeenCalled();
    expect(onBroken).toHaveBeenCalledTimes(1);
    expect(abortedAtDeadline).toBe(true);
  } finally {
    held.resolve(reply);
    try {
      await held.promise;
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      f.close();
      vi.useRealTimers();
    }
  }
});

// D21 upgrade-only Codex schema verification: accepts matching facts and refuses unsent required turn/start fields or enum drift.
it('verifies all seven consumed Codex App Server facts against generated schemas and refuses extra required turn/start fields', async () => {
  const { verifyGeneratedCodexSchemas } = await import(
    // @ts-expect-error ESM script without declaration file.
    '../../scripts/check-codex-app-server.mjs'
  );
  const facts = {
    CODEX_THREAD_ITEM_TYPES,
    CODEX_TURN_STATUSES,
    CODEX_APPROVAL_POLICY,
    CODEX_SANDBOX,
    CODEX_COMMAND_APPROVAL_DECISIONS,
    CODEX_ELICITATION_ACTIONS,
    CODEX_TURN_START_REQUIRED_FIELDS,
    CODEX_TURN_START_ALWAYS_SENT_FIELDS,
  };
  const dir = mkdtempSync(join(tmpdir(), 'openkit-codex-facts-'));
  try {
    mkdirSync(join(dir, 'v2'), { recursive: true });
    writeFileSync(
      join(dir, 'v2/ItemCompletedNotification.json'),
      JSON.stringify({
        definitions: {
          ThreadItem: {
            oneOf: CODEX_THREAD_ITEM_TYPES.map((t) => ({ properties: { type: { enum: [t] } } })),
          },
        },
      })
    );
    writeFileSync(
      join(dir, 'v2/TurnCompletedNotification.json'),
      JSON.stringify({ definitions: { TurnStatus: { enum: [...CODEX_TURN_STATUSES] } } })
    );
    writeFileSync(
      join(dir, 'v2/ThreadStartParams.json'),
      JSON.stringify({
        definitions: {
          AskForApproval: { enum: ['untrusted', 'on-request', 'never'] },
          SandboxMode: { enum: ['read-only', 'workspace-write', 'danger-full-access'] },
        },
      })
    );
    writeFileSync(
      join(dir, 'CommandExecutionRequestApprovalResponse.json'),
      JSON.stringify({
        definitions: {
          CommandExecutionApprovalDecision: { enum: ['accept', 'decline', 'cancel'] },
        },
      })
    );
    writeFileSync(
      join(dir, 'McpServerElicitationRequestResponse.json'),
      JSON.stringify({
        definitions: {
          McpServerElicitationAction: { enum: ['accept', 'decline', 'cancel'] },
        },
      })
    );
    writeFileSync(
      join(dir, 'v2/TurnStartParams.json'),
      JSON.stringify({ required: ['threadId', 'input'] })
    );

    expect(verifyGeneratedCodexSchemas(dir, facts)).toEqual([]);

    // Adding a new required turn/start field that codex.ts does not always send must fail even when threadId and input stay.
    writeFileSync(
      join(dir, 'v2/TurnStartParams.json'),
      JSON.stringify({ required: ['threadId', 'input', 'mandatoryNewOption'] })
    );
    const extraRequiredErrors = verifyGeneratedCodexSchemas(dir, facts) as string[];
    expect(extraRequiredErrors.some((e) => e.includes('mandatoryNewOption'))).toBe(true);

    // Restoring turn/start and adding an unrecognized ThreadItem discriminant must fail.
    writeFileSync(
      join(dir, 'v2/TurnStartParams.json'),
      JSON.stringify({ required: ['threadId', 'input'] })
    );
    writeFileSync(
      join(dir, 'v2/ItemCompletedNotification.json'),
      JSON.stringify({
        definitions: {
          ThreadItem: {
            oneOf: [...CODEX_THREAD_ITEM_TYPES, 'unexpectedNewItem'].map((t) => ({
              properties: { type: { enum: [t] } },
            })),
          },
        },
      })
    );
    const itemDriftErrors = verifyGeneratedCodexSchemas(dir, facts) as string[];
    expect(itemDriftErrors.some((e) => e.includes('unexpectedNewItem'))).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// D21 exact version matching and live source loading (not stale dist/).
it('requires an exact Codex version token and reads live adapter source even when stale dist exists', async () => {
  const { loadCodexAdapterFacts, matchesPinnedCodexVersion, verifyGeneratedCodexSchemas } =
    await import(
      // @ts-expect-error ESM script without declaration file.
      '../../scripts/check-codex-app-server.mjs'
    );
  expect(matchesPinnedCodexVersion('codex-cli 0.180.0', '0.180.0')).toBe(true);
  expect(matchesPinnedCodexVersion('0.180.0', '0.180.0')).toBe(true);
  expect(matchesPinnedCodexVersion('codex-cli 0.180.0-beta.1', '0.180.0')).toBe(false);
  expect(matchesPinnedCodexVersion('codex-cli 1.0.180.0', '0.180.0')).toBe(false);
  expect(matchesPinnedCodexVersion('codex-cli 0.180.0 extra', '0.180.0')).toBe(false);

  const workerShimRoot = resolve(import.meta.dirname, '../..');
  const fixture = mkdtempSync(join(tmpdir(), 'openkit-codex-stale-dist-'));
  try {
    mkdirSync(join(fixture, 'src/adapters'), { recursive: true });
    mkdirSync(join(fixture, 'dist/adapters'), { recursive: true });
    copyFileSync(
      join(workerShimRoot, 'src/lifecycle-deadline.ts'),
      join(fixture, 'src/lifecycle-deadline.ts')
    );
    const liveSource = readFileSync(
      join(workerShimRoot, 'src/adapters/codex-app-server.ts'),
      'utf8'
    );
    // Mutate only src/ while keeping a valid-looking stale dist/ file beside it.
    writeFileSync(
      join(fixture, 'src/adapters/codex-app-server.ts'),
      liveSource.replace("'inProgress'", "'fixtureStatus'")
    );
    writeFileSync(
      join(fixture, 'dist/adapters/codex-app-server.js'),
      "export const CODEX_TURN_STATUSES = ['completed', 'interrupted', 'failed', 'inProgress'];\n"
    );

    const factsFromDriftedSource = await loadCodexAdapterFacts(fixture);
    expect(factsFromDriftedSource.CODEX_TURN_STATUSES).toContain('fixtureStatus');
    expect(factsFromDriftedSource.CODEX_TURN_STATUSES).not.toContain('inProgress');

    // Also verify clean checkout (no dist/ at all) loads live source cleanly.
    rmSync(join(fixture, 'dist'), { recursive: true, force: true });
    writeFileSync(join(fixture, 'src/adapters/codex-app-server.ts'), liveSource);
    const factsClean = await loadCodexAdapterFacts(fixture);
    expect(factsClean.CODEX_TURN_STATUSES).toEqual(CODEX_TURN_STATUSES);

    // Schema verification against the drifted source facts catches the mismatch.
    const schemaDir = join(fixture, 'schemas');
    mkdirSync(join(schemaDir, 'v2'), { recursive: true });
    writeFileSync(
      join(schemaDir, 'v2/ItemCompletedNotification.json'),
      JSON.stringify({
        definitions: {
          ThreadItem: {
            oneOf: CODEX_THREAD_ITEM_TYPES.map((t) => ({ properties: { type: { enum: [t] } } })),
          },
        },
      })
    );
    writeFileSync(
      join(schemaDir, 'v2/TurnCompletedNotification.json'),
      JSON.stringify({ definitions: { TurnStatus: { enum: [...CODEX_TURN_STATUSES] } } })
    );
    writeFileSync(
      join(schemaDir, 'v2/ThreadStartParams.json'),
      JSON.stringify({
        definitions: {
          AskForApproval: { enum: ['never'] },
          SandboxMode: { enum: ['danger-full-access'] },
        },
      })
    );
    writeFileSync(
      join(schemaDir, 'CommandExecutionRequestApprovalResponse.json'),
      JSON.stringify({
        definitions: { CommandExecutionApprovalDecision: { enum: ['accept', 'cancel'] } },
      })
    );
    writeFileSync(
      join(schemaDir, 'McpServerElicitationRequestResponse.json'),
      JSON.stringify({
        definitions: { McpServerElicitationAction: { enum: ['accept', 'cancel'] } },
      })
    );
    writeFileSync(
      join(schemaDir, 'v2/TurnStartParams.json'),
      JSON.stringify({ required: ['threadId', 'input'] })
    );
    const driftErrors = verifyGeneratedCodexSchemas(schemaDir, factsFromDriftedSource) as string[];
    expect(driftErrors.some((e) => e.includes('fixtureStatus') && e.includes('inProgress'))).toBe(
      true
    );
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
