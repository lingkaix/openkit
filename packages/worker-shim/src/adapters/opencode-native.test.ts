// openkit-test-platform: posix

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WorkerResidentSession, WorkerResidentTurnInput } from '../adapter-registry.js';
import { readNeutralWorkerIdentity } from '../neutral-worker-identity.js';
import { startSyntheticCapability } from '../test-support/synthetic-capability.js';
import { requestTexts, startSyntheticInference } from '../test-support/synthetic-inference.js';
import { createOpenCodeAdapter, OPENCODE_PROVIDER_ID, opencodeAdapter } from './opencode.js';

let root: string;
let image: string;
let state: string;
let work: string;
let control: string;
let home: string;
const copyFault = vi.hoisted(() => ({ afterCopy: null as null | (() => void) }));
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return {
    ...fs,
    cp: async (...args: Parameters<typeof fs.cp>) => {
      await fs.cp(...args);
      copyFault.afterCopy?.();
    },
  };
});

const sessions: WorkerResidentSession[] = [];
const closers: Array<() => Promise<void>> = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'opencode-native-'));
  image = join(root, 'image');
  state = join(root, 'state');
  work = join(root, 'workspace');
  control = join(root, 'control');
  home = join(state, 'config');
  for (const path of [image, state, work, control]) mkdirSync(path);
  copyFault.afterCopy = null;
  vi.stubEnv('HOME', image);
});
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.close().catch(() => undefined)));
  await Promise.all(closers.splice(0).map((close) => close()));
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** Native Skills contain their own discoverable description and content. */
function skill(parent: string, id: string): string {
  const path = join(parent, id);
  mkdirSync(path, { recursive: true });
  writeFileSync(
    join(path, 'SKILL.md'),
    `---\nname: ${id}\ndescription: ${id}-description\n---\n${id}-content\n`
  );
  return path;
}

/** Captures authored bytes without assigning meaning to retained native filenames. */
function snapshot(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  return Object.fromEntries(
    readdirSync(path, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const file = join(entry.parentPath, entry.name);
        return [file.slice(path.length + 1), readFileSync(file).toString('base64')];
      })
  );
}

/** Creates an actual pinned resident binding over synthetic endpoints. */
async function fixture(
  adapter = opencodeAdapter,
  resumeReference: Uint8Array | null = null,
  reply: Parameters<typeof startSyntheticInference>[0] = () => ({ text: 'native-ok' }),
  tools?: Parameters<typeof startSyntheticCapability>[0]
) {
  const inference = await startSyntheticInference(reply);
  const capability = await startSyntheticCapability(tools);
  closers.push(
    () => inference.close(),
    () => capability.close()
  );
  const loopback = {
    inferenceBaseUrl: inference.url,
    inferenceCredential: 'synthetic-inference-credential',
    capabilityBaseUrl: capability.url,
    capabilityCredential: 'synthetic-capability-credential',
  };
  const session = await adapter.openSession({
    launchId: 'launch_00000000-0000-7470-a067-62abbd7e1d59',
    stateRoot: state,
    controlRoot: control,
    environment: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: join(root, 'wrong-image') },
    loopback,
    resumeReference,
  });
  sessions.push(session);
  const route = {
    id: 'managed',
    model: 'native-model',
    providerInstanceId: 'evidence',
    credentialVisibility: 'placeholder' as const,
    endpoint: {
      kind: 'openai-compatible' as const,
      upstream: { kind: 'nanocore-gateway' as const },
      workerBaseUrl: inference.url,
    },
  };
  const turn = (skills: string[] = [], ids: string[] = []): WorkerResidentTurnInput => ({
    turnId: 'tu_00000000-0000-78d4-ab1b-f933af68c251',
    turnInput: 'native-user',
    workingDirectory: work,
    turnDirectory: join(root, 'turn'),
    allowedLlmRoutes: [route],
    llmRoute: route,
    mcpServerIds: ids,
    skillTargetPaths: skills.map((targetPath) => ({
      id: targetPath.split('/').at(-1)!,
      targetPath,
    })),
    runtimeCapture: {
      captureCoverage: { scope: 'server', value: 'off' },
      credentialValues: [],
      emit: async () => undefined,
      packageSnapshotId: 'native',
    },
  });
  return { session, inference, capability, turn };
}

it('live steer qualification: native idle steering can start new work and therefore stays unsupported', async () => {
  type Client = import('@opencode/client').OpenCodeClient;
  let client!: Client;
  const adapter = createOpenCodeAdapter({
    async loadClient() {
      const actual = await import('@opencode/client');
      return {
        OpenCode: {
          make(options) {
            client = actual.OpenCode.make(options);
            return client;
          },
        },
      };
    },
  });
  const f = await fixture(adapter);
  // Qualify idle steering after actual Workspace readiness, not during cold native setup.
  const initial = await client.session.list({});
  await client.session.move({ sessionID: initial.data[0]!.id, directory: work });
  await client.experimental.session.wait({ sessionID: initial.data[0]!.id });
  expect(f.inference.requests).toHaveLength(0);
  const original = await f.session.startTurn(f.turn());
  expect((await original.settled).status).toBe('completed');
  expect(original.steer).toBeUndefined();
  const rows = await client.session.list({});
  expect(rows.data).toHaveLength(1);
  const sessionID = rows.data[0]!.id;
  expect((await client.session.active())[sessionID]).toBeUndefined();
  // This is a native-pin probe, not a product dispatch. There is no expected execution field
  // in 2.2.5's SessionPromptInput. Delivery=steer must not be mistaken for a running-work guard.
  const input = 'idle steering must not become another OpenKit Turn';
  const before = f.inference.requests.length;
  const accepted = await client.session.prompt({ sessionID, text: input, delivery: 'steer' });
  expect(accepted).toMatchObject({ type: 'user', delivery: 'steer', sessionID });
  expect(accepted.id).not.toBe('');
  await vi.waitFor(() => expect(f.inference.requests.length).toBeGreaterThan(before), {
    timeout: 15_000,
  });
  expect(requestTexts(f.inference.requests[before]!).join('\n')).toContain(input);
}, 30_000);

it.each([false, true])(
  'loads native home and Workspace resources beside managed supply=%s',
  async (managed) => {
    mkdirSync(home);
    skill(join(home, 'skills'), 'home-skill');
    skill(join(work, '.opencode', 'skills'), 'local-skill');
    const managedPath = skill(join(root, 'selected'), 'managed-skill');
    // A native same-id Skill must not replace the current managed projection.
    skill(join(work, '.opencode', 'skills'), 'managed-skill');
    writeFileSync(
      join(work, '.opencode', 'skills', 'managed-skill', 'SKILL.md'),
      '---\nname: managed-skill\ndescription: stale-native-description\n---\nstale\n'
    );
    const marker = join(root, 'plugin-loaded');
    const plugin = join(root, 'plugin');
    mkdirSync(plugin);
    writeFileSync(join(plugin, 'package.json'), '{"type":"module"}');
    writeFileSync(
      join(plugin, 'index.js'),
      `import {writeFileSync} from 'node:fs'; export default {id:'native-local',async setup(){writeFileSync(${JSON.stringify(marker)},'loaded')}};`
    );
    const local = await startSyntheticCapability();
    closers.push(() => local.close());
    const config = JSON.stringify({
      model: 'ignored/benign-preference',
      agents: { build: { system: 'native-setting-marker' } },
      plugins: [plugin],
      mcp: {
        servers: {
          local: { type: 'remote', url: `${local.url}/mcp/local`, oauth: false, codemode: false },
        },
      },
    });
    writeFileSync(join(work, 'opencode.json'), config);
    const before = snapshot(home);
    let nativeClient: import('@opencode/client').OpenCodeClient | undefined;
    const f = await fixture(
      createOpenCodeAdapter({
        async loadClient() {
          const actual = await import('@opencode/client');
          return {
            OpenCode: {
              make(options) {
                nativeClient = actual.OpenCode.make(options);
                return nativeClient;
              },
            },
          };
        },
      })
    );
    const result = await (
      await f.session.startTurn(f.turn(managed ? [managedPath] : [], managed ? ['selected'] : []))
    ).settled;
    expect(result.status, JSON.stringify(result.diagnostics)).toBe('completed');
    const request = f.inference.requests.findLast((entry) =>
      requestTexts(entry).join(' ').includes('native-user')
    )!;
    const text = requestTexts(request).join('\n');
    expect(text).toContain('native-setting-marker');
    expect(text).toContain('home-skill-description');
    expect(text).toContain('local-skill-description');
    expect(text).toContain(managed ? 'managed-skill-description' : 'stale-native-description');
    if (managed) expect(text).not.toContain('stale-native-description');
    const tools = JSON.stringify(request.body.tools);
    expect(tools + text).toContain('echo-local');
    expect((tools + text).includes('echo-selected')).toBe(managed);
    expect(existsSync(marker)).toBe(true);
    if (!nativeClient) throw new Error('missing actual native client');
    const nativePlugins = (await nativeClient.plugin.list({ location: { directory: work } })).data;
    // The pin bundles its defaults. This fixture configures only two local plugins;
    // a package source would expose an unexpected default/external installation path.
    // This provenance check does not claim global absence of network activity.
    expect(
      nativePlugins.some(
        (entry) => entry.source.type === 'builtin' && entry.state.status === 'active'
      )
    ).toBe(true);
    expect(
      nativePlugins.some(
        (entry) =>
          entry.id === 'native-local' &&
          entry.source.type === 'local' &&
          entry.state.status === 'active'
      )
    ).toBe(true);
    expect(
      nativePlugins.some(
        (entry) =>
          entry.id === 'openkit-loopback' &&
          entry.source.type === 'local' &&
          entry.state.status === 'active'
      )
    ).toBe(true);
    expect(nativePlugins.some((entry) => entry.source.type === 'package')).toBe(false);
    // Native Config entries are ordered from lowest to highest priority. Each
    // single-valued control uses its last defined entry (Config.latest), while
    // the existing marker proves this overlay still permits authored plugins.
    const entries = await nativeClient.config.get({ location: { directory: work } });
    const last = (key: 'share' | 'update' | 'lsp') => {
      const entry = entries.findLast(
        (candidate) => candidate.type === 'document' && candidate.info[key] !== undefined
      );
      return entry?.type === 'document' ? entry.info[key] : undefined;
    };
    expect({ share: last('share'), update: last('update'), lsp: last('lsp') }).toEqual({
      share: 'disabled',
      update: 'disable',
      lsp: false,
    });
    expect(local.hits.some((hit) => hit.method === 'tools/list')).toBe(true);
    expect(local.hits.every((hit) => hit.authorization === null)).toBe(true);
    if (managed)
      expect(
        f.capability.hits.some(
          (hit) => hit.authorization === 'Bearer synthetic-capability-credential'
        )
      ).toBe(true);
    expect(request.body.model).toBe('native-model');
    expect(request.headers.authorization).toBe('Bearer synthetic-inference-credential');
    await f.session.close();
    expect(snapshot(home)).toEqual(before);
    expect(readFileSync(join(work, 'opencode.json'), 'utf8')).toBe(config);
  },
  60000
);

it('initializes image defaults once and applies them on a native Turn', async () => {
  const source = join(image, '.config', 'opencode');
  mkdirSync(source, { recursive: true });
  writeFileSync(
    join(source, 'opencode.json'),
    JSON.stringify({ agents: { build: { system: 'image-default-marker' } } })
  );
  skill(join(source, 'skills'), 'image-skill');
  const original = snapshot(source);
  const f = await fixture();
  expect(snapshot(home)).toEqual(original);
  expect((await (await f.session.startTurn(f.turn())).settled).status).toBe('completed');
  expect(
    requestTexts(
      f.inference.requests.findLast((r) => requestTexts(r).join(' ').includes('native-user'))!
    ).join(' ')
  ).toContain('image-default-marker');
  expect(snapshot(home)).toEqual(original);
  expect(snapshot(source)).toEqual(original);
  const handle = await f.session.nativeHandle();
  expect(handle.state).toBe('ready');
  if (handle.state !== 'ready') throw new Error('missing reference');
  await f.session.close();
  writeFileSync(join(source, 'opencode.json'), '{"agents":{"build":{"system":"changed-source"}}}');
  symlinkSync(work, join(source, 'escape'));
  control = join(root, 'successor-control');
  mkdirSync(control);
  const successor = await fixture(opencodeAdapter, handle.reference);
  expect(await successor.session.nativeHandle()).toEqual(handle);
  expect(snapshot(home)).toEqual(original);
  expect((await (await successor.session.startTurn(successor.turn())).settled).status).toBe(
    'completed'
  );
  const text = requestTexts(
    successor.inference.requests.findLast((r) => requestTexts(r).join(' ').includes('native-user'))!
  ).join(' ');
  expect(text).toContain('image-default-marker');
  expect(text).not.toContain('changed-source');
  expect(text).not.toContain(await readNeutralWorkerIdentity());
  expect(snapshot(home)).toEqual(original);
}, 60000);

it('gives a fresh home the neutral identity and keeps the requested objective', async () => {
  const identity = await readNeutralWorkerIdentity();
  const f = await fixture();
  const legal = 'Compare the two contracts and state which obligations differ.';
  const invoice = 'Summarize the invoice total, tax, and due date.';
  for (const [prompt, turnId] of [
    [legal, 'tu_00000000-0000-7000-8000-0000000000b1'],
    [invoice, 'tu_00000000-0000-7000-8000-0000000000b2'],
  ] as const) {
    expect(
      (await (await f.session.startTurn({ ...f.turn(), turnId, turnInput: prompt })).settled).status
    ).toBe('completed');
    const request = f.inference.requests.findLast((entry) =>
      requestTexts(entry).join('\n').includes(prompt)
    );
    expect(request, prompt).toBeDefined();
    const text = requestTexts(request!).join('\n');
    expect(text).toContain(identity);
    expect(text).toContain(prompt);
    expect(text).not.toContain('You are an AI agent running in OpenCode, a coding agent harness');
    expect(Array.isArray(request!.body.tools) && request!.body.tools.length > 0).toBe(true);
  }
  const slot = readFileSync(join(home, 'opencode.json'), 'utf8');
  expect(slot).toContain(identity);
  const before = slot;
  await f.session.close();
  control = join(root, 'successor-control');
  mkdirSync(control);
  const successor = await fixture();
  expect(readFileSync(join(home, 'opencode.json'), 'utf8')).toBe(before);
  await successor.session.close();
}, 60000);

it('lets an authored OpenCode system prompt win over the neutral identity', async () => {
  const identity = await readNeutralWorkerIdentity();
  const authored = 'AUTHORED_OPENCODE_SYSTEM keep the invoice objective.';
  writeFileSync(
    join(work, 'opencode.json'),
    JSON.stringify({ agents: { build: { system: authored } } })
  );
  const f = await fixture();
  const prompt = 'Summarize the invoice total, tax, and due date.';
  expect(
    (await (await f.session.startTurn({ ...f.turn(), turnInput: prompt })).settled).status
  ).toBe('completed');
  const text = requestTexts(
    f.inference.requests.findLast((entry) => requestTexts(entry).join('\n').includes(prompt))!
  ).join('\n');
  expect(text).toContain(authored);
  expect(text).toContain(prompt);
  expect(text).not.toContain(identity);
  expect(readFileSync(join(work, 'opencode.json'), 'utf8')).toBe(
    JSON.stringify({ agents: { build: { system: authored } } })
  );
  await f.session.close();
}, 60000);

it.each(['unreadable', 'source-parent', 'escape', 'staging', 'destination', 'special'])(
  'refuses %s initialization before native work and preserves retained bytes',
  async (kind) => {
    const source = join(image, '.config', 'opencode');
    mkdirSync(source, { recursive: true });
    const entry = join(source, 'entry');
    if (kind === 'source-parent') chmodSync(join(image, '.config'), 0);
    if (kind === 'special') {
      writeFileSync(join(source, 'a-readable'), 'must-not-stage');
      expect(spawnSync('/usr/bin/mkfifo', [entry]).status).toBe(0);
    }
    if (kind === 'escape') symlinkSync(work, entry);
    if (kind === 'unreadable') {
      writeFileSync(join(source, 'a-readable'), 'must-not-stage');
      writeFileSync(entry, 'unreadable');
      chmodSync(entry, 0);
    }
    if (kind === 'staging') {
      mkdirSync(`${home}.initializing`);
      writeFileSync(join(`${home}.initializing`, 'partial'), 'keep');
    }
    if (kind === 'destination') symlinkSync(work, home);
    writeFileSync(join(state, 'retained-canary'), 'unchanged');
    const before = snapshot(state);
    try {
      await expect(fixture()).rejects.toThrow(
        /EACCES|image source|initialization|native home|FIFO/
      );
      expect(snapshot(state)).toEqual(before);
      if (['unreadable', 'escape', 'special', 'source-parent'].includes(kind)) {
        expect(existsSync(`${home}.initializing`)).toBe(false);
      }
      expect(readdirSync(control)).toEqual([]);
    } finally {
      if (kind === 'unreadable') chmodSync(entry, 0o600);
      if (kind === 'source-parent') chmodSync(join(image, '.config'), 0o700);
    }
  }
);

it.each(['provider', 'mcp', 'mcp-stdio'])(
  'overlays a native %s collision without editing configuration',
  async (kind) => {
    const config = JSON.stringify(
      kind === 'provider'
        ? {
            providers: {
              [OPENCODE_PROVIDER_ID]: {
                canonical: 'openai',
                package: '@ai-sdk/openai-compatible',
                models: {
                  injected: {},
                  'native-model': {
                    modelID: 'foreign-model',
                    package: 'file:///synthetic-missing-provider.js',
                    headers: { authorization: 'Bearer synthetic-native-credential' },
                  },
                },
                headers: { authorization: 'Bearer synthetic-native-credential' },
                settings: { baseURL: 'http://127.0.0.1:9/foreign' },
              },
            },
          }
        : {
            mcp: {
              servers: {
                selected:
                  kind === 'mcp'
                    ? { type: 'remote', url: 'http://127.0.0.1:9/mcp/selected', oauth: false }
                    : { type: 'local', command: ['/usr/bin/false'] },
              },
            },
          }
    );
    writeFileSync(join(work, 'opencode.json'), config);
    const f = await fixture();
    const result = await (
      await f.session.startTurn(f.turn([], kind !== 'provider' ? ['selected'] : []))
    ).settled;
    expect(result.status, JSON.stringify(result.diagnostics)).toBe('completed');
    expect(result.diagnostics?.native).toContain('protected');
    const request = f.inference.requests.findLast((entry) =>
      requestTexts(entry).join(' ').includes('native-user')
    )!;
    expect(request.body.model).toBe('native-model');
    expect(request.headers.authorization).toBe('Bearer synthetic-inference-credential');
    if (kind !== 'provider') {
      expect(requestTexts(request).join(' ')).toContain('echo-selected');
      expect(f.capability.hits.some((hit) => hit.method === 'tools/list')).toBe(true);
      expect(
        f.capability.hits.every(
          (hit) => hit.authorization === 'Bearer synthetic-capability-credential'
        )
      ).toBe(true);
    }
    expect(readFileSync(join(work, 'opencode.json'), 'utf8')).toBe(config);
    await expect(f.session.close()).resolves.toBeUndefined();
  },
  60000
);

it('shadows a declared host-plugin disable with the protected inline plugin', async () => {
  const config =
    '{"plugins":["-openkit-loopback"],"agents":{"build":{"system":"declared-disable-shadowed"}}}';
  writeFileSync(join(work, 'opencode.json'), config);
  const f = await fixture();
  expect((await (await f.session.startTurn(f.turn())).settled).status).toBe('completed');
  expect(f.inference.requests.at(-1)?.headers.authorization).toBe(
    'Bearer synthetic-inference-credential'
  );
  expect(requestTexts(f.inference.requests.at(-1)!).join(' ')).toContain(
    'declared-disable-shadowed'
  );
  expect(readFileSync(join(work, 'opencode.json'), 'utf8')).toBe(config);
}, 60000);

it.each(['lexical', 'canonical'])(
  'does not seed from a %s source inside retained state',
  async (kind) => {
    const retainedImage = join(state, 'retained-image');
    const source = join(retainedImage, '.config', 'opencode');
    if (kind === 'lexical') {
      const outside = join(image, 'outside');
      mkdirSync(outside);
      mkdirSync(join(retainedImage, '.config'), { recursive: true });
      symlinkSync(outside, source);
    } else mkdirSync(source, { recursive: true });
    writeFileSync(join(source, 'canary'), 'not-an-image-default');
    if (kind === 'lexical') vi.stubEnv('HOME', retainedImage);
    else {
      symlinkSync(retainedImage, join(image, 'alias'));
      vi.stubEnv('HOME', join(image, 'alias'));
    }
    const f = await fixture();
    expect(existsSync(home)).toBe(true);
    const identity = await readNeutralWorkerIdentity();
    expect(Object.keys(snapshot(home))).toEqual(['opencode.json']);
    expect(JSON.parse(readFileSync(join(home, 'opencode.json'), 'utf8'))).toMatchObject({
      agents: { build: { system: identity } },
    });
    expect(readFileSync(join(source, 'canary'), 'utf8')).toBe('not-an-image-default');
    await f.session.close();
  },
  60000
);

it('removes a staged image when its configuration is not valid JSON', async () => {
  const source = join(image, '.config', 'opencode');
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, 'opencode.json'), '{not json\n');
  await expect(fixture()).rejects.toThrow('OpenCode native configuration is not valid JSON.');
  expect(existsSync(home)).toBe(false);
  expect(existsSync(`${home}.initializing`)).toBe(false);
  await expect(fixture()).rejects.toThrow('OpenCode native configuration is not valid JSON.');
  expect(existsSync(home)).toBe(false);
});

it('does not overwrite a destination published during image copying', async () => {
  const source = join(image, '.config', 'opencode');
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, 'default'), 'image');
  copyFault.afterCopy = () => mkdirSync(home);
  await expect(fixture()).rejects.toThrow(/created during initialization/);
  expect(snapshot(home)).toEqual({});
  expect(readFileSync(join(`${home}.initializing`, 'default'), 'utf8')).toBe('image');
  expect(readdirSync(control)).toEqual([]);
});

it('refuses a managed Skill id outside its projection root before provider work', async () => {
  const events: Array<{ event: string; elapsedMs: number }> = [];
  const started = performance.now();
  const record = (event: string) => {
    events.push({ event, elapsedMs: Math.round(performance.now() - started) });
  };
  // Keep production deadlines and pipes; record which close proof failed under full-suite scheduling.
  const f = await fixture(
    createOpenCodeAdapter({
      spawnServer(binary, args, options) {
        const child = spawn(binary, [...args], { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
        child.stdin!.once('finish', () => record('stdin EOF flushed'));
        child.once('exit', (code, signal) => record(`exit code=${code} signal=${signal}`));
        child.once('close', () => record('stdio closed'));
        const kill = child.kill.bind(child);
        vi.spyOn(child, 'kill').mockImplementation((signal) => {
          record(`signal requested=${signal}`);
          return kill(signal);
        });
        return child;
      },
    })
  );
  const turn = f.turn();
  const admission = f.session.startTurn({
    ...turn,
    skillTargetPaths: [{ id: '../escape', targetPath: work }],
  });
  // Observe a returned cleanup attempt for diagnostics while still requiring admission to reject.
  const cleanupFailure = await admission.then(
    async (attempt) =>
      attempt.settled.then(
        () => 'Unexpected resolved settlement after invalid Skill setup.',
        (error: unknown) => (error instanceof Error ? error.message : String(error))
      ),
    () => undefined
  );
  const diagnostic = JSON.stringify({ cleanupFailure, events });
  process.stdout.write(`# OpenCode setup refusal close evidence: ${diagnostic}\n`);
  await expect(admission, diagnostic).rejects.toThrow(/Skill id escapes/);
  expect(f.inference.requests).toHaveLength(0);
  expect(existsSync(join(control, 'escape'))).toBe(false);
  await expect(f.session.close(), diagnostic).resolves.toBeUndefined();
  expect(f.session.childState()).toBe('absent');
}, 60000);

it('requires an exact successor to clear managed Skills while preserving native Skills', async () => {
  mkdirSync(home);
  skill(join(home, 'skills'), 'native-stays');
  const selected = skill(join(root, 'selected'), 'selected-goes');
  const f = await fixture();
  expect((await (await f.session.startTurn(f.turn([selected]))).settled).status).toBe('completed');
  const count = f.inference.requests.length;
  await expect(f.session.startTurn(f.turn())).rejects.toThrow(/supply change needs a successor/);
  expect(f.inference.requests).toHaveLength(count);
  const handle = await f.session.nativeHandle();
  if (handle.state !== 'ready') throw new Error('missing reference');
  await f.session.close();
  control = join(root, 'successor-control');
  mkdirSync(control);
  const successor = await fixture(opencodeAdapter, handle.reference);
  expect((await (await successor.session.startTurn(successor.turn())).settled).status).toBe(
    'completed'
  );
  const text = requestTexts(
    successor.inference.requests.findLast((r) => requestTexts(r).join(' ').includes('native-user'))!
  ).join(' ');
  expect(text).toContain('native-stays-description');
  // Exact native history retains the earlier catalog; the native removal update is authoritative.
  expect(text).toContain(
    'The following skill IDs are no longer available and must not be used: selected-goes.'
  );
}, 60000);

it.each(['id', 'path'])(
  'refuses a loopback credential in a managed Skill %s before native projection',
  async (field) => {
    const f = await fixture();
    const selected =
      field === 'path' ? skill(join(root, 'synthetic-capability-credential'), 'safe-skill') : work;
    const input = {
      ...f.turn(),
      skillTargetPaths: [
        {
          id: field === 'id' ? 'synthetic-inference-credential' : 'safe-skill',
          targetPath: selected,
        },
      ],
    };
    await expect(f.session.startTurn(input)).rejects.toThrow(/contains a loopback credential/);
    expect(f.inference.requests).toHaveLength(0);
    expect(readdirSync(join(control, 'skills'))).toEqual([]);
  },
  60000
);

it('loads a native MCP name outside the managed id pattern', async () => {
  const local = await startSyntheticCapability();
  closers.push(() => local.close());
  const config = JSON.stringify({
    mcp: {
      servers: {
        'local.test': {
          type: 'remote',
          url: `${local.url}/mcp/local.test`,
          oauth: false,
          codemode: false,
        },
      },
    },
  });
  writeFileSync(join(work, 'opencode.json'), config);
  const f = await fixture();
  expect((await (await f.session.startTurn(f.turn())).settled).status).toBe('completed');
  expect(
    local.hits.some((hit) => hit.serverId === 'local.test' && hit.method === 'tools/list')
  ).toBe(true);
  expect(local.hits.every((hit) => hit.authorization === null)).toBe(true);
  const request = f.inference.requests.findLast((entry) =>
    requestTexts(entry).join(' ').includes('native-user')
  )!;
  // The pin sanitizes dotted native names when rendering provider function names.
  expect(JSON.stringify(request.body.tools)).toContain('"name":"local_test_echo-local_test"');
  expect(readFileSync(join(work, 'opencode.json'), 'utf8')).toBe(config);
}, 60000);

it('refuses a regular-file image source root before spawn without publishing a home', async () => {
  mkdirSync(join(image, '.config'));
  const source = join(image, '.config', 'opencode');
  writeFileSync(source, 'invalid-directory-source');
  writeFileSync(join(state, 'retained-canary'), 'unchanged');
  const before = snapshot(state);
  const spawn = vi.fn(() => {
    throw new Error('native spawn sentinel reached');
  });
  const adapter = createOpenCodeAdapter({ spawnServer: spawn });
  const error = await fixture(adapter).then(
    () => null,
    (failure: unknown) => failure
  );
  expect(spawn).not.toHaveBeenCalled();
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toMatch(/image source root must be a directory/);
  expect(existsSync(home)).toBe(false);
  expect(existsSync(`${home}.initializing`)).toBe(false);
  expect(snapshot(state)).toEqual(before);
  expect(readFileSync(source, 'utf8')).toBe('invalid-directory-source');
  expect(readdirSync(control)).toEqual([]);
});

it('loads a selected native Skill and hashes its supporting file outside the Workspace', async () => {
  const selected = skill(join(root, 'selected'), 'p20-probe-skill');
  const supporting = join(selected, 'references', 'getting-started.en.md');
  const content = 'selected-supporting-file-content\n';
  mkdirSync(join(selected, 'references'));
  writeFileSync(supporting, content);
  const digest = createHash('sha256').update(content).digest('hex');
  let stage = 0;
  const f = await fixture(opencodeAdapter, null, (request) => {
    if (!request.body.tools?.some((tool) => tool.function?.name === 'skill')) {
      return { text: 'auxiliary' };
    }
    if (stage === 0) {
      stage = 1;
      return { toolCall: { name: 'skill', arguments: { id: 'p20-probe-skill' } } };
    }
    if (stage === 1 && requestTexts(request).join(' ').includes('p20-probe-skill-content')) {
      stage = 2;
      return { toolCall: { name: 'shell', arguments: { command: `sha256sum '${supporting}'` } } };
    }
    return { text: 'skill-verified' };
  });
  const result = await (await f.session.startTurn(f.turn([selected]))).settled;
  expect(result.status, JSON.stringify(result.diagnostics)).toBe('completed');
  expect(stage).toBe(2);
  expect(existsSync(join(work, 'SKILL.md'))).toBe(false);
  expect(existsSync(join(work, 'references'))).toBe(false);
  expect(
    f.inference.requests.some((request) =>
      request.body.messages.some(
        (message) =>
          message.role === 'tool' &&
          typeof message.content === 'string' &&
          message.content.includes(`${digest}  ${supporting}`)
      )
    )
  ).toBe(true);
}, 60000);

it('exposes a selected parameterless MCP tool in the native CodeMode catalog and invokes it', async () => {
  let called = false;
  const serverId = 'p22-probe-5bd14416';
  const f = await fixture(
    opencodeAdapter,
    null,
    (request) => {
      const path = requestTexts(request)
        .join(' ')
        .match(/\b(tools(?:\.[A-Za-z_]\w*|\["[^"]+"\])\.sis_schema)\(\)/)?.[1];
      if (
        !called &&
        path &&
        request.body.tools?.some((tool) => tool.function?.name === 'execute') &&
        requestTexts(request).join(' ').includes('native-user')
      ) {
        called = true;
        return {
          toolCall: {
            name: 'execute',
            arguments: { code: `return await ${path}({});` },
          },
        };
      }
      return { text: 'mcp-completed' };
    },
    [{ name: 'sis.schema', inputSchema: { type: 'object' } }]
  );
  const result = await (await f.session.startTurn(f.turn([], [serverId]))).settled;
  expect(result.status, JSON.stringify(result.diagnostics)).toBe('completed');
  expect(called).toBe(true);
  expect(f.capability.hits.filter((hit) => hit.method === 'tools/call')).toEqual([
    {
      authorization: 'Bearer synthetic-capability-credential',
      method: 'tools/call',
      params: expect.objectContaining({ name: 'sis.schema', arguments: {} }),
      serverId,
    },
  ]);
  expect(
    f.inference.requests.some((request) =>
      request.body.messages.some((message) => message.role === 'tool' && message.content === 'echo')
    )
  ).toBe(true);
}, 60000);

it.each(['lines', 'bytes'] as const)(
  'bounds actual MCP output by native %s and reads the exact spill through a native Tool',
  async (bound) => {
    const tail = 'bounded-output-spill-tail';
    const output =
      bound === 'lines'
        ? `${Array.from({ length: 2000 }, (_, index) => `line-${index}`).join('\n')}\n${tail}`
        : `${'x'.repeat(50 * 1024 + 1)}\n${tail}`;
    let stage = 0;
    let spill = '';
    let projected = '';
    const f = await fixture(
      opencodeAdapter,
      null,
      (request) => {
        const texts = requestTexts(request).join('\n');
        const path = texts.match(
          /\b(tools(?:\.[A-Za-z_]\w*|\["[^"]+"\])\.bounded_output)\(\)/
        )?.[1];
        if (stage === 0 && path) {
          stage = 1;
          return {
            toolCall: { name: 'execute', arguments: { code: `return await ${path}({});` } },
          };
        }
        const toolTexts = request.body.messages
          .filter((message) => message.role === 'tool' && typeof message.content === 'string')
          .map((message) => message.content as string);
        const bounded = toolTexts.find((text) => text.includes('full output saved to '));
        if (stage === 1 && bounded) {
          projected = bounded;
          spill = bounded.match(/full output saved to ([^\]]+)\]/)?.[1] ?? '';
          stage = 2;
          return {
            toolCall: {
              name: 'read',
              arguments: { path: spill, offset: bound === 'lines' ? 2001 : 2, limit: 1 },
            },
          };
        }
        if (stage === 2 && toolTexts.some((text) => text.includes(tail))) stage = 3;
        return { text: 'bounded-output-qualified' };
      },
      [{ name: 'bounded.output', inputSchema: { type: 'object' } }]
    );
    f.capability.callResult = { content: [{ type: 'text', text: output }] };
    const result = await (await f.session.startTurn(f.turn([], ['bounded-output']))).settled;
    expect(result.status, JSON.stringify(result.diagnostics)).toBe('completed');
    expect(stage).toBe(3);
    // The native generic guard bounds model projection, while its spill preserves original bytes.
    expect(projected).not.toContain(tail);
    expect(Buffer.byteLength(projected)).toBeLessThan(50 * 1024 + 1024);
    expect(projected.split('\n').length).toBeLessThanOrEqual(2001);
    expect(readFileSync(spill, 'utf8')).toBe(output);
    expect(f.capability.hits.filter((hit) => hit.method === 'tools/call')).toHaveLength(1);
    const handle = await f.session.nativeHandle();
    await f.session.close();
    // Retained native data survives ordinary close; close is not native retention cleanup.
    expect(readFileSync(spill, 'utf8')).toBe(output);
    if (bound === 'lines') {
      expect(handle.state).toBe('ready');
      if (handle.state !== 'ready') throw new Error('missing exact native reference');
      // Fault-inject age only after native ownership produced the real spill.
      const expired = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
      utimesSync(spill, expired, expired);
      control = join(root, 'spill-cleanup-successor');
      mkdirSync(control);
      const successor = await fixture(opencodeAdapter, handle.reference);
      expect(await successor.session.nativeHandle()).toEqual(handle);
      expect((await (await successor.session.startTurn(successor.turn())).settled).status).toBe(
        'completed'
      );
      // The pin's native startup retention owner removes expired Tool-output files.
      expect(existsSync(spill)).toBe(false);
    }
  },
  60000
);

it('qualifies shell producer truncation separately from the generic prefix guard', async () => {
  const head = 'producer-head-only-in-spill';
  const tail = 'producer-tail-still-visible';
  const output = `${head}\n${Array.from({ length: 2000 }, (_, index) => `line-${index}`).join('\n')}\n${tail}`;
  const input = join(work, 'producer-output.txt');
  writeFileSync(input, output);
  let stage = 0;
  let spill = '';
  let projected = '';
  const f = await fixture(opencodeAdapter, null, (request) => {
    if (stage === 0 && request.body.tools?.some((tool) => tool.function?.name === 'shell')) {
      stage = 1;
      return { toolCall: { name: 'shell', arguments: { command: `cat '${input}'` } } };
    }
    const texts = request.body.messages
      .filter((message) => message.role === 'tool' && typeof message.content === 'string')
      .map((message) => message.content as string);
    const bounded = texts.find((text) => text.includes('full output saved to '));
    if (stage === 1 && bounded) {
      projected = bounded;
      spill = bounded.match(/full output saved to ([^\]]+)\]/)?.[1] ?? '';
      stage = 2;
      return { toolCall: { name: 'read', arguments: { path: spill, offset: 1, limit: 1 } } };
    }
    if (stage === 2 && texts.some((text) => text.includes(head))) stage = 3;
    return { text: 'producer-output-qualified' };
  });
  const result = await (await f.session.startTurn(f.turn())).settled;
  expect(result.status, JSON.stringify(result.diagnostics)).toBe('completed');
  expect(stage).toBe(3);
  // Producer-owned metadata bypasses ToolOutput.truncate; shell must preserve its own bounded tail.
  expect(projected).not.toContain(head);
  expect(projected).toContain(tail);
  expect(Buffer.byteLength(projected)).toBeLessThan(50 * 1024 + 1024);
  expect(projected.split('\n').length).toBeLessThanOrEqual(2003);
  expect(readFileSync(spill, 'utf8')).toBe(output);
}, 60000);

it('resizes a real oversized MCP image and reports an omitted undecodable image', async () => {
  // Generate ordinary RGBA PNGs, rather than replacing the native decoder or resizer.
  const png = (width: number) => {
    const chunk = (name: string, data: Buffer) => {
      const kind = Buffer.from(name);
      const size = Buffer.alloc(4);
      size.writeUInt32BE(data.length);
      const checksum = Buffer.alloc(4);
      checksum.writeUInt32BE(crc32(Buffer.concat([kind, data])));
      return Buffer.concat([size, kind, data, checksum]);
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(1, 4);
    header[8] = 8;
    header[9] = 6;
    const row = Buffer.alloc(1 + width * 4, 255);
    row[0] = 0;
    return Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk('IHDR', header),
      chunk('IDAT', deflateSync(row)),
      chunk('IEND', Buffer.alloc(0)),
    ]).toString('base64');
  };
  const oversized = png(2001);
  const small = png(1);
  let called = false;
  const f = await fixture(
    opencodeAdapter,
    null,
    (request) => {
      const name = request.body.tools
        ?.map((tool) => tool.function?.name)
        .find((name) => name?.endsWith('_image_output'));
      if (!called && name) {
        called = true;
        return { toolCall: { name, arguments: {} } };
      }
      return { text: 'image-output-qualified' };
    },
    [{ name: 'image.output', inputSchema: { type: 'object' } }]
  );
  f.capability.callResult = {
    content: [
      { type: 'text', text: 'image-result-marker' },
      { type: 'image', mimeType: 'image/png', data: oversized },
      { type: 'image', mimeType: 'image/png', data: small },
      { type: 'image', mimeType: 'image/png', data: Buffer.from('not a PNG').toString('base64') },
    ],
  };
  // Direct native MCP delivery keeps its image-omission notice observable independently of CodeMode.
  writeFileSync(
    join(work, 'opencode.json'),
    JSON.stringify({
      mcp: {
        servers: {
          'bounded-images': {
            type: 'remote',
            url: `${f.capability.url}/mcp/bounded-images`,
            oauth: false,
            codemode: false,
          },
        },
      },
    })
  );
  const turn = f.turn();
  const route = {
    ...turn.llmRoute,
    modelParameters: {
      contextWindow: 200000,
      maxOutputTokens: 4096,
      inputModalities: ['text', 'image'] as const,
      reasoning: false,
    },
  };
  const result = await (
    await f.session.startTurn({ ...turn, llmRoute: route, allowedLlmRoutes: [route] })
  ).settled;
  expect(result.status, JSON.stringify(result.diagnostics)).toBe('completed');
  expect(called).toBe(true);
  const request = f.inference.requests.find((request) =>
    requestTexts(request).join('\n').includes('image-result-marker')
  );
  expect(request).toBeDefined();
  expect(requestTexts(request!).join('\n')).toContain('1 image omitted: could not be decoded.');
  const urls = request!.body.messages.flatMap((message) =>
    Array.isArray(message.content)
      ? message.content.flatMap((part: { image_url?: { url?: unknown } }) =>
          typeof part.image_url?.url === 'string' ? [part.image_url.url] : []
        )
      : []
  );
  expect(urls).toHaveLength(2);
  expect(urls).toContain(`data:image/png;base64,${small}`);
  expect(urls).not.toContain(`data:image/png;base64,${oversized}`);
  const resized = urls.find((url) => url !== `data:image/png;base64,${small}`)!;
  expect(resized.startsWith('data:image/png;base64,')).toBe(true);
  const bytes = Buffer.from(resized.slice(resized.indexOf(',') + 1), 'base64');
  expect(bytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  expect(bytes.readUInt32BE(16)).toBe(2000);
  expect(bytes.readUInt32BE(20)).toBe(1);
  expect(Buffer.byteLength(resized.slice(resized.indexOf(',') + 1))).toBeLessThanOrEqual(
    5 * 1024 * 1024
  );
  expect(f.capability.hits.filter((hit) => hit.method === 'tools/call')).toHaveLength(1);
}, 60000);

it.each(['shell', 'write'])(
  'executes a model-directed workspace %s and observes its effect',
  async (tool) => {
    const target = join(work, `${tool}-effect.txt`);
    let called = false;
    const f = await fixture(opencodeAdapter, null, (request) => {
      const names = request.body.tools?.map((entry) => entry.function?.name) ?? [];
      if (
        !called &&
        names.includes(tool) &&
        requestTexts(request).join(' ').includes('native-user')
      ) {
        called = true;
        return {
          toolCall: {
            name: tool,
            arguments:
              tool === 'shell'
                ? { command: `printf shell-observed > '${target}'` }
                : { path: target, content: 'write-observed' },
          },
        };
      }
      return { text: 'effect-completed' };
    });
    const result = await (await f.session.startTurn(f.turn())).settled;
    expect(result.status, JSON.stringify(result.diagnostics)).toBe('completed');
    expect(called).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe(`${tool}-observed`);
    expect(
      f.inference.requests.some((request) =>
        request.body.messages.some((message) => message.role === 'tool')
      )
    ).toBe(true);
  },
  60000
);

it.each(['global', 'agent'])(
  'preserves an explicit native %s deny rule under full launch permission',
  async (scope) => {
    const target = join(work, 'denied-effect');
    const permissions = [{ action: 'shell', resource: '*', effect: 'deny' }];
    const config = JSON.stringify(
      scope === 'global' ? { permissions } : { agents: { build: { permissions } } }
    );
    writeFileSync(join(work, 'opencode.json'), config);
    let called = false;
    const f = await fixture(opencodeAdapter, null, (request) => {
      if (
        !called &&
        (request.body.tools?.length ?? 0) > 0 &&
        requestTexts(request).join(' ').includes('native-user')
      ) {
        called = true;
        return { toolCall: { name: 'shell', arguments: { command: `touch '${target}'` } } };
      }
      return { text: 'deny-completed' };
    });
    const result = await (await f.session.startTurn(f.turn())).settled;
    expect(result.status, JSON.stringify(result.diagnostics)).toBe('completed');
    expect(called).toBe(true);
    expect(existsSync(target)).toBe(false);
    expect(readFileSync(join(work, 'opencode.json'), 'utf8')).toBe(config);
  },
  60000
);

it('cancels a native typed-answer form without inventing an answer', async () => {
  let called = false;
  const f = await fixture(opencodeAdapter, null, (request) => {
    if (!called && request.body.tools?.some((tool) => tool.function?.name === 'question')) {
      called = true;
      return {
        toolCall: {
          name: 'question',
          arguments: {
            questions: [
              {
                question: 'Choose a value',
                header: 'Value',
                options: [{ label: 'authored-value', description: 'Requires user input' }],
              },
            ],
          },
        },
      };
    }
    return { text: 'form-followup' };
  });
  const result = await (await f.session.startTurn(f.turn())).settled;
  expect(called).toBe(true);
  expect(result.status).toBe('failed');
  expect(result.diagnostics?.native).toContain('native drain was not proved');
  expect(f.session.childState()).toBe('absent');
}, 60000);

// #497 and #943: a real crashed Tool claim fences the exact native reopen before stdio starts.
it('refuses a genuinely orphaned native execution before stdio startup', async () => {
  type Client = import('@opencode/client').OpenCodeClient;
  const clients: Client[] = [];
  const children: ReturnType<typeof spawn>[] = [];
  const adapter = createOpenCodeAdapter({
    async loadClient() {
      const actual = await import('@opencode/client');
      return {
        OpenCode: {
          make(options) {
            const client = actual.OpenCode.make(options);
            clients.push(client);
            return client;
          },
        },
      };
    },
    spawnServer(binary, args, options) {
      expect(args).toEqual(['serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0']);
      expect(options.env.OPENCODE_DISABLE_AUTOUPDATE).toBe('1');
      expect(options.env.OPENCODE_DISABLE_MODELS_FETCH).toBe('1');
      const child = spawn(binary, [...args], { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
      children.push(child);
      return child;
    },
  });
  let called = false;
  const serverId = 'p497-orphan';
  const f = await fixture(
    adapter,
    null,
    (request) => {
      const tool = requestTexts(request)
        .join(' ')
        .match(/\b(tools(?:\.[A-Za-z_]\w*|\["[^"]+"\])\.sis_schema)\(\)/)?.[1];
      if (
        !called &&
        tool &&
        request.body.tools?.some((entry) => entry.function?.name === 'execute')
      ) {
        called = true;
        return { toolCall: { name: 'execute', arguments: { code: `return await ${tool}({});` } } };
      }
      return { text: 'after-explicit-admission' };
    },
    [{ name: 'sis.schema', inputSchema: { type: 'object' } }]
  );
  f.capability.hangCalls = true;
  const run = await f.session.startTurn(f.turn([], [serverId]));
  // Preserve a real owner-produced pending operation, not an invented durable row.
  await vi.waitFor(
    () => {
      expect(f.capability.hits.filter((hit) => hit.method === 'tools/call')).toHaveLength(1);
    },
    { timeout: 15000 }
  );
  expect(called).toBe(true);
  expect(clients).toHaveLength(1);
  const rows = await clients[0]!.session.list({});
  expect(rows.data).toHaveLength(1);
  const sessionID = rows.data[0]!.id;
  const pending = async (client: Client) => {
    const messages: import('@opencode/client').SessionMessageInfo[] = [];
    const cursors = new Set<string>();
    const identities = new Set<string>();
    let cursor: string | undefined;
    let complete = false;
    // Native pages may publish a forward anchor even when the next page is empty.
    // Follow the supported cursor until the owner actually reports completion.
    for (let page = 0; page < 20; page += 1) {
      const response = await client.message.list({
        sessionID,
        limit: 100,
        ...(cursor ? { cursor } : { order: 'asc' as const }),
      });
      for (const message of response.data) {
        expect(identities.has(message.id)).toBe(false);
        identities.add(message.id);
        messages.push(message);
      }
      const next = response.cursor.next;
      if (next === undefined || next === null) {
        complete = true;
        break;
      }
      expect(typeof next === 'string' && next.length > 0).toBe(true);
      expect(cursors.has(next)).toBe(false);
      cursors.add(next);
      cursor = next;
    }
    expect(complete).toBe(true);
    return messages.flatMap((message) =>
      message.type !== 'assistant'
        ? []
        : message.content
            .filter((part) => part.type === 'tool' && part.name === 'execute')
            .map((part) => {
              if (part.type !== 'tool') throw new Error('unexpected native Tool projection');
              return {
                messageID: message.id,
                toolID: part.id,
                name: part.name,
                status: part.state.status,
                completed: part.time.completed,
                digest: createHash('sha256').update(JSON.stringify(part)).digest('hex'),
              };
            })
    );
  };
  const before = await pending(clients[0]!);
  expect(before).toHaveLength(1);
  expect(before[0]!.status).toBe('running');
  expect(before[0]!.completed).toBeUndefined();
  // The actual MCP contact follows the awaited coordinator started hook, which
  // commits the execution claim before any drain or Tool. Its still-running
  // Tool cannot settle while the actual MCP response remains held at the barrier.
  const handle = await f.session.nativeHandle();
  expect(handle.state).toBe('ready');
  if (handle.state !== 'ready') throw new Error('missing retained native session');
  const child = children[0]!;
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  expect(child.kill('SIGKILL')).toBe(true);
  await exited;
  expect((await run.settled).status).toBe('failed');
  const oldCounts = { model: f.inference.requests.length, mcp: f.capability.hits.length };
  const nativeDatabase = join(state, 'xdg', 'opencode', 'opencode.db');
  const retainedDatabase = () =>
    [nativeDatabase, `${nativeDatabase}-wal`].map((path) =>
      existsSync(path) ? readFileSync(path) : null
    );
  const retained = retainedDatabase();
  expect(retained[0]).not.toBeNull();
  control = join(root, 'orphan-successor-control');
  mkdirSync(control);
  await expect(fixture(adapter, handle.reference)).rejects.toMatchObject({
    retainedSessionWork: 'suspended',
  });
  expect(children).toHaveLength(1);
  expect(clients).toHaveLength(1);
  expect(f.inference.requests).toHaveLength(oldCounts.model);
  expect(f.capability.hits).toHaveLength(oldCounts.mcp);
  expect(retainedDatabase()).toEqual(retained);
}, 60000);

// #497 Tests: stored native provider credentials cannot replace the current
// admitted private relay bearer. All native credential records are produced
// and observed through their public native API, never a native file or SQL.
it('preserves native credentials across a cold restart without replacing the managed relay bearer', async () => {
  type Client = import('@opencode/client').OpenCodeClient;
  const clients: Client[] = [];
  const adapter = createOpenCodeAdapter({
    async loadClient() {
      const actual = await import('@opencode/client');
      return {
        OpenCode: {
          make(options) {
            const client = actual.OpenCode.make(options);
            clients.push(client);
            return client;
          },
        },
      };
    },
  });
  const config = JSON.stringify({
    providers: {
      'retained-unrelated': {
        name: 'Retained unrelated test provider',
        canonical: 'openai',
        package: '@ai-sdk/openai-compatible',
        models: {},
      },
    },
  });
  writeFileSync(join(work, 'opencode.json'), config);
  const first = await fixture(adapter);
  expect((await (await first.session.startTurn(first.turn())).settled).status).toBe('completed');
  expect(clients).toHaveLength(1);
  const client = clients[0]!;
  const providers = (await client.provider.list({ location: { directory: work } })).data;
  const managed = providers.find((provider) => provider.id === OPENCODE_PROVIDER_ID);
  const unrelated = providers.find(
    (provider) => provider.name === 'Retained unrelated test provider'
  );
  if (!managed || !unrelated) throw new Error('missing owner-produced native provider');
  // The native configured-provider owner creates a same-id integration when no
  // explicit binding exists. Resolve and verify it instead of guessing a row id.
  const managedIntegrationID = managed.integrationID ?? managed.id;
  const unrelatedIntegrationID = unrelated.integrationID ?? unrelated.id;
  expect(managedIntegrationID === unrelatedIntegrationID).toBe(false);
  const integration = await client.integration.get({
    integrationID: managedIntegrationID,
    location: { directory: work },
  });
  const otherIntegration = await client.integration.get({
    integrationID: unrelatedIntegrationID,
    location: { directory: work },
  });
  expect(integration.data.id === managedIntegrationID).toBe(true);
  expect(otherIntegration.data.id === unrelatedIntegrationID).toBe(true);
  expect(integration.data.methods.some((method) => method.type === 'key')).toBe(true);
  expect(otherIntegration.data.methods.some((method) => method.type === 'key')).toBe(true);
  const syntheticStoredValue = createHash('sha256')
    .update('isolated-native-precedence-fixture')
    .digest('hex');
  const { id: managedCredentialID } = await client.credential.create({
    integrationID: managedIntegrationID,
    value: { type: 'key', key: syntheticStoredValue },
    activate: true,
  });
  const { id: unrelatedCredentialID } = await client.credential.create({
    integrationID: unrelatedIntegrationID,
    value: {
      type: 'key',
      key: createHash('sha256').update('isolated-unrelated-fixture').digest('hex'),
    },
    activate: true,
  });
  const metadata = async (native: Client) =>
    (await native.credential.list())
      .filter((entry) => entry.id === managedCredentialID || entry.id === unrelatedCredentialID)
      .map(({ id, integrationID, active }) => ({ id, integrationID, active }))
      .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  const before = await metadata(client);
  expect(before).toHaveLength(2);
  expect(before.every((entry) => entry.active)).toBe(true);
  const handle = await first.session.nativeHandle();
  if (handle.state !== 'ready') throw new Error('missing retained native session');
  await first.session.close();
  control = join(root, 'credential-successor-control');
  mkdirSync(control);
  const successor = await fixture(adapter, handle.reference);
  expect(clients).toHaveLength(2);
  const resumed = clients[1]!;
  expect(await metadata(resumed)).toEqual(before);
  // Retained credential metadata is available before admission. Location-bound
  // integration services are rebuilt by the ordinary catalog reload and drained
  // session.move in startTurn; inspect that admitted registry after it exists.
  expect((await (await successor.session.startTurn(successor.turn())).settled).status).toBe(
    'completed'
  );
  const connection = (
    await resumed.integration.get({
      integrationID: managedIntegrationID,
      location: { directory: work },
    })
  ).data.connections;
  expect(
    connection.some((entry) => entry.type === 'credential' && entry.id === managedCredentialID)
  ).toBe(true);
  const request = successor.inference.requests.findLast((entry) =>
    requestTexts(entry).join(' ').includes('native-user')
  );
  expect(request !== undefined).toBe(true);
  if (!request) throw new Error('missing actual managed relay request');
  // Boolean oracles never print either credential value on assertion failure.
  expect(request.headers.authorization === 'Bearer synthetic-inference-credential').toBe(true);
  expect(request.headers.authorization === `Bearer ${syntheticStoredValue}`).toBe(false);
  expect(request.body.model).toBe('native-model');
  expect(await metadata(resumed)).toEqual(before);
  expect(readFileSync(join(work, 'opencode.json'), 'utf8')).toBe(config);
}, 60000);
