// openkit-test-platform: posix
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startMainLoopObserver } from '../main-loop-observer.js';
import { type Core, disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { page } from '../test-support/workspace-content.js';

/*
 * The required latency job runs this file alone. Core's main loop stays free while a real Core
 * writes a notebook and exports a Workspace: 99 % of the delay is at most 20 ms, and 99.9 % is at
 * most 50 ms. The limits do not change.
 */

let core: Core;
let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
});

afterAll(disposeCores);

it('keeps the main loop of a real Core within 20 ms at 99 % and 50 ms at 99.9 %', async () => {
  const held: string[] = [];
  const observer = startMainLoopObserver({
    emit: (record) => held.push(JSON.stringify(record)),
  });
  const histogram = monitorEventLoopDelay({ resolution: 1 });
  histogram.enable();
  try {
    const call = (operation: string, input: object) =>
      core.call(operation, { workspaceId: team.workspaceId, ...input }, team.owner.session);
    const { notebookRevision: baseRevision } = ok(await call('knowledge.notebook.list', {}));
    ok(
      await call('knowledge.notebook.create', {
        baseRevision,
        path: 'lantern.md',
        summary: 'Add the lantern',
        content: page('Lantern', 'The lantern is on the shelf.', {
          kind: 'workspace',
          workspaceId: team.workspaceId,
        }),
      })
    );
    const listed = ok(await call('knowledge.notebook.list', {}));
    ok(
      await call('knowledge.notebook.update', {
        baseRevision: listed.notebookRevision,
        summary: 'Write the lantern again.',
        changes: [
          {
            path: 'lantern.md',
            content: page('Lantern', 'The lantern is still on the shelf.', {
              kind: 'workspace',
              workspaceId: team.workspaceId,
            }),
          },
        ],
      })
    );
    ok(await call('knowledge.notebook.list', {}));
    ok(
      await core.call(
        'workspace.export',
        { workspaceId: team.workspaceId },
        team.administrator.session
      )
    );
  } finally {
    histogram.disable();
    observer.flush();
    observer.stop();
  }
  const p99Ms = histogram.percentile(99) / 1e6;
  const p999Ms = histogram.percentile(99.9) / 1e6;
  const measured = `samples=${histogram.count} p99=${p99Ms.toFixed(3)}ms p99.9=${p999Ms.toFixed(3)}ms max=${(histogram.max / 1e6).toFixed(3)}ms held=${held.join(' | ') || 'none'}`;
  process.stdout.write(`main-loop-stays-free ${measured}\n`);
  expect(histogram.count).toBeGreaterThan(0);
  expect(p99Ms, measured).toBeLessThanOrEqual(20);
  expect(p999Ms, measured).toBeLessThanOrEqual(50);
}, 60_000);
