// openkit-test-platform: posix
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type {
  ListAuthorizedWorkspacesResponse,
  ReadCallerResponse,
  StorageLayoutReportResponse,
} from '@openkit/app-api-schemas';
import { BootV1Schema } from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  copyRoot,
  disposeCores,
  fixtureRoot,
  mergeBootConfig,
  ok,
  startCore,
} from '../test-support/core-process.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const smokeScript = join(repoRoot, 'scripts', 'docker', 'app-persistence-smoke.sh');

/** Runs the app persistence smoke in assertion-only mode against a data root that no Core serves. */
function runAssertOnlySmoke(root: string, userId: string, workspaceDb: string) {
  return spawnSync('bash', [smokeScript], {
    encoding: 'utf8',
    env: {
      ...process.env,
      OPENKIT_APP_SMOKE_ASSERT_ONLY: '1',
      OPENKIT_APP_SMOKE_DATA_ROOT: root,
      OPENKIT_APP_SMOKE_WORKSPACE_ID: workspaceId,
      OPENKIT_APP_SMOKE_USER_ID: userId,
      OPENKIT_APP_SMOKE_WORKSPACE_DB: workspaceDb,
    },
  });
}

/** What Core answers to each operation that the smoke reads, or null when it refuses. */
interface CoreAnswers {
  readonly 'caller.read': ReadCallerResponse | null;
  readonly 'workspace.list': ListAuthorizedWorkspacesResponse;
  readonly 'storage.layout-report': StorageLayoutReportResponse;
}

/** One container life: what its Core answers, and one file that its mount has lost. */
interface ContainerLife {
  readonly answers: CoreAnswers;
  readonly lostFile: string | null;
}

/**
 * The stand-in for `docker`. It serves the answers of the current container life and runs nothing.
 * It finds each argument by its form, so the order of the options does not matter.
 */
const STAND_IN_DOCKER = `
const { cpSync, existsSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const place = __dirname;
const plan = JSON.parse(readFileSync(join(place, 'plan.json'), 'utf8'));
const statePath = join(place, 'state.json');
const state = existsSync(statePath)
  ? JSON.parse(readFileSync(statePath, 'utf8'))
  : { lives: 0, name: null, users: [], seededBootConfig: null };
const save = (next) => writeFileSync(statePath, JSON.stringify({ ...state, ...next }));
const args = process.argv.slice(2);
const refuse = (why) => {
  process.stderr.write('stand-in docker: ' + why + '\\n');
  process.exit(1);
};
if (args[0] === 'image') process.exit(0);
if (args[0] === 'rm') {
  if (state.name === null) process.exit(1);
  save({ name: null });
} else if (args[0] === 'ps') {
  if (state.name !== null) process.stdout.write(state.name + '\\n');
} else if (args[0] === 'run') {
  const valueOf = (name) => {
    const at = args.findIndex((arg) => arg === name || arg.startsWith(name + '='));
    if (at < 0) return null;
    return args[at].includes('=') ? args[at].slice(name.length + 1) : args[at + 1];
  };
  const mount = args.map((arg) => arg.match(/^(?:--volume=)?(.*):\\/data\\/openkit$/)).find(Boolean);
  if (!mount) refuse('no data root is mounted');
  let seededBootConfig = state.seededBootConfig;
  if (state.lives === 0) {
    const bootPath = join(mount[1], 'config', 'boot.jsonc');
    seededBootConfig = existsSync(bootPath) ? readFileSync(bootPath, 'utf8') : null;
    cpSync(plan.dataRoot, mount[1], { recursive: true });
  }
  const { lostFile } = plan.lives[state.lives];
  if (lostFile) rmSync(join(mount[1], lostFile));
  save({
    lives: state.lives + 1,
    name: valueOf('--name'),
    users: [...state.users, valueOf('--user')],
    seededBootConfig,
  });
} else if (args[0] === 'exec') {
  if (state.name === null || !args.includes(state.name)) refuse('no such container');
  const at = args.findIndex((arg) => arg.startsWith('http://127.0.0.1:8080/'));
  const path = new URL(args[at]).pathname;
  const operation = path.replace('/api/app/operations/', '');
  if (path === '/') process.stdout.write('<!doctype html><html></html>');
  else if (path === '/api/health') process.stdout.write('{}');
  else if (operation === 'workspace.create')
    process.stdout.write(JSON.stringify({ id: plan.workspaceId }));
  else {
    const answer = plan.lives[state.lives - 1].answers[operation];
    if (!answer) refuse(operation + ' is refused');
    process.stdout.write(JSON.stringify(answer));
  }
} else refuse('unexpected command ' + args[0]);
`;

/** The only programs that the smoke finds next to the stand-in. */
const SMOKE_TOOLS = ['bash', 'cat', 'chmod', 'find', 'grep', 'id', 'mkdir', 'seq', 'sleep'];

/**
 * Runs the whole smoke with a stand-in for `docker`. Its PATH is one private directory, so it cannot
 * reach a container runtime, and `DOCKER_HOST` names an address that does not exist.
 */
function runSmokeOnStandIn(plan: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly lives: readonly [ContainerLife, ContainerLife];
}) {
  const place = mkdtempSync(join(tmpdir(), 'openkit-app-smoke-stand-in-'));
  try {
    const tools = join(place, 'bin');
    mkdirSync(tools);
    const systemPath = ['/usr/bin', '/bin', ...(process.env.PATH ?? '').split(delimiter)];
    for (const tool of SMOKE_TOOLS) {
      const found = systemPath.map((directory) => join(directory, tool)).find(existsSync);
      if (!found) throw new Error(`The smoke needs ${tool}, and this environment has none.`);
      symlinkSync(found, join(tools, tool));
    }
    symlinkSync(process.execPath, join(tools, 'node'));
    writeFileSync(join(place, 'stand-in.cjs'), STAND_IN_DOCKER);
    writeFileSync(join(place, 'plan.json'), JSON.stringify(plan));
    writeFileSync(
      join(tools, 'docker'),
      `#!${join(tools, 'bash')}\nexec node '${join(place, 'stand-in.cjs')}' "$@"\n`
    );
    chmodSync(join(tools, 'docker'), 0o700);
    const { status, stdout, stderr } = spawnSync(join(tools, 'bash'), [smokeScript], {
      encoding: 'utf8',
      env: {
        PATH: tools,
        DOCKER_HOST: 'unix:///nonexistent/openkit-app-smoke.sock',
        OPENKIT_APP_SMOKE_DATA_ROOT: join(place, 'data'),
      },
    });
    const state = JSON.parse(readFileSync(join(place, 'state.json'), 'utf8'));
    return {
      status,
      stdout,
      /** The user of each container start, or null when the start names none. */
      users: state.users as readonly (string | null)[],
      seededBootConfig: state.seededBootConfig as string | null,
      failures: [...stderr.matchAll(/^FAIL (.*?): /gm)].map(([, label]) => label),
      stderr,
    };
  } finally {
    rmSync(place, { recursive: true, force: true });
  }
}

/** One stopped data root that Core made itself, and what Core answered about it. */
let dataRoot: string;
let workspaceId: string;
let userId: string;
let workspaceDb: string;
let answers: CoreAnswers;

beforeAll(async () => {
  dataRoot = await fixtureRoot();
  await mergeBootConfig(dataRoot, { mode: 'local' });
  const core = await startCore({ dataRoot, mode: 'local' });
  workspaceId = ok(await core.call('workspace.create', { name: 'App Smoke' })).id;
  const caller: ReadCallerResponse = ok(await core.call('caller.read', { workspaceId }));
  const report: StorageLayoutReportResponse = ok(await core.call('storage.layout-report', {}));
  answers = {
    'caller.read': caller,
    'workspace.list': ok(await core.call('workspace.list', {})),
    'storage.layout-report': report,
  };
  await core.stop();
  userId = caller.userId;
  const selected = report.workspaces.find((item) => item.workspaceId === workspaceId);
  if (!selected) throw new Error('Core did not report the database of the Workspace.');
  workspaceDb = selected.workspaceDb.path;
});

afterAll(disposeCores);

describe('app persistence smoke script', () => {
  /** Copies the data root and adds the agent snapshot and logs of an App that has worked. */
  async function usedDataRoot(): Promise<string> {
    const root = await copyRoot(dataRoot);
    for (const file of [
      join('server', 'runtime', 'agents', 'agent_codex_host', 'resolved', 'latest.json'),
      join('server', 'logs', 'app-smoke.log'),
      join('workspaces', workspaceId, 'logs', 'app-smoke.log'),
    ]) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), '{}\n');
    }
    return root;
  }

  it('seeds a server config accepted by the current strict schema', () => {
    const { status, stderr, seededBootConfig } = runSmokeOnStandIn({
      dataRoot,
      workspaceId,
      lives: [
        { answers, lostFile: null },
        { answers, lostFile: null },
      ],
    });

    expect(status, stderr).toBe(0);
    expect(
      seededBootConfig,
      'smoke script must seed config/boot.jsonc before container start'
    ).toBeTruthy();
    expect(() => BootV1Schema.parse(JSON.parse(seededBootConfig!))).not.toThrow();
  });

  it('passes on the layout that Core makes, without the retired Workspace record file', async () => {
    const root = await usedDataRoot();
    const result = runAssertOnlySmoke(root, userId, workspaceDb);

    expect(existsSync(join(root, 'workspaces', workspaceId, 'workspace-record.json'))).toBe(false);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('PASS data-root server/db/core.sqlite');
    expect(result.stdout).toContain('PASS data-root config/boot.jsonc');
    expect(result.stdout).toContain('PASS data-root server/files');
    expect(result.stdout).toContain('PASS data-root server/runtime');
    expect(result.stdout).toContain('PASS data-root server/vendor');
    expect(result.stdout).toContain(`PASS data-root workspaces/${workspaceId}/runtime`);
    expect(result.stdout).toContain(`PASS mounted file ${workspaceDb}`);
    expect(result.stdout).toContain('OpenKit app persistence smoke PASS');
  });

  it('fails when a required canonical subtree is missing', async () => {
    const root = await usedDataRoot();
    rmSync(join(root, 'server', 'runtime'), { recursive: true });

    const result = runAssertOnlySmoke(root, userId, workspaceDb);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('FAIL data-root server/runtime');
    expect(result.stderr).toContain('OpenKit app persistence smoke FAIL');
  });

  it.each([
    ['User', () => runAssertOnlySmoke(dataRoot, '', workspaceDb), 'OPENKIT_APP_SMOKE_USER_ID'],
    [
      'selected database',
      () => runAssertOnlySmoke(dataRoot, userId, ''),
      'OPENKIT_APP_SMOKE_WORKSPACE_DB',
    ],
  ])('refuses to check a layout when the caller does not name the %s', (_, run, input) => {
    const result = run();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${input} is required`);
    expect(result.stdout).not.toContain('PASS');
  });
});

describe('app persistence smoke across a container restart', () => {
  /** Runs the smoke when the second container differs from the first one in what the case names. */
  const restartInto = (second: Partial<CoreAnswers>, lostFile: string | null = null) =>
    runSmokeOnStandIn({
      dataRoot,
      workspaceId,
      lives: [
        { answers, lostFile: null },
        { answers: { ...answers, ...second }, lostFile },
      ],
    });

  it('passes when Core gives the same answers and the mount keeps the selected database', () => {
    const { status, stdout, stderr, failures } = restartInto({});

    expect(failures, stderr).toEqual([]);
    expect(status, stderr).toBe(0);
    for (const fact of ['User', 'Workspace record', 'selected database'])
      expect(stdout).toContain(`PASS ${fact} unchanged across restart`);
    expect(stdout).toContain(`PASS mounted file ${workspaceDb}`);
    expect(stdout).toContain('OpenKit app persistence smoke PASS');
  });

  it('starts both containers as the user who runs the smoke', () => {
    const { users, stderr } = restartInto({});
    const invoking = `${process.getuid?.()}:${process.getgid?.()}`;

    expect(users, stderr).toEqual([invoking, invoking]);
  });

  it.each<[string, () => ReturnType<typeof restartInto>, () => string]>([
    [
      'Core serves another User',
      () => {
        const caller = answers['caller.read'];
        if (!caller?.workspace) throw new Error('Core did not admit the User to the Workspace.');
        const otherUserId = allocateEntityId('usr');
        return restartInto({
          'caller.read': {
            ...caller,
            userId: otherUserId,
            workspace: { ...caller.workspace, ownerUserId: otherUserId },
          },
        });
      },
      () => 'User unchanged across restart',
    ],
    [
      'Core refuses the User the Workspace',
      () => restartInto({ 'caller.read': null }),
      () => 'User after restart',
    ],
    [
      'the Workspace record changed',
      () => {
        const list = structuredClone(answers['workspace.list']);
        for (const item of list.items) item.registryRevision += 1;
        return restartInto({ 'workspace.list': list });
      },
      () => 'Workspace record unchanged across restart',
    ],
    [
      'Core selects another database',
      () => {
        const report = structuredClone(answers['storage.layout-report']);
        for (const { workspaceDb } of report.workspaces)
          workspaceDb.path = workspaceDb.path.replace('.gen_1.', '.gen_2.');
        return restartInto({ 'storage.layout-report': report });
      },
      () => 'selected database unchanged across restart',
    ],
    [
      'the mount lost the selected database',
      () => restartInto({}, workspaceDb),
      () => `mounted file ${workspaceDb}`,
    ],
  ])('fails when %s after the restart', (_, run, firstFailure) => {
    const { status, stderr, failures } = run();

    expect(failures[0], stderr).toBe(firstFailure());
    expect(status).toBe(1);
    expect(stderr).toContain('OpenKit app persistence smoke FAIL');
  });
});
