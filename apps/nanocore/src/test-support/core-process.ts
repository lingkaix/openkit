// openkit-test-platform: posix
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  cp,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Vitest is present for NanoCore cases. Browser e2e loads this helper without the Vitest runner. */
const vitest = await import('vitest')
  .then((module) => {
    module.vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });
    return module;
  })
  .catch(() => null);

/** The parsed reply of one public operation. */
export interface Reply {
  readonly status: number;
  // biome-ignore lint/suspicious/noExplicitAny: Each case asserts the fields that its promise names.
  readonly body: any;
  /** The exact bytes that the caller received, with the response headers in front. */
  readonly raw: string;
}

/** The credential headers of one caller; Local mode needs none. */
export type Caller = Readonly<Record<string, string>>;

export type Core = Awaited<ReturnType<typeof startCore>>;

/** One signed-in person of a seeded deployment. */
export interface Person {
  readonly userId: string;
  readonly email: string;
  /** The Web session of this person. */
  readonly session: Caller;
}

export const WEB_ORIGIN = 'https://web.example.invalid';
/** The sign-in password of every seeded person; a case can search for it where no secret may appear. */
export const PASSWORD = 'correct-horse-battery-staple-7';

const running = new Set<Core>();
const roots = new Set<string>();
/** What each reply answered, for the message about an unexpected refusal. */
const requested = new WeakMap<Reply, string>();
/** A Core started while no case is running belongs to the file, until that file ends. */
const fileScope: object = {};
const caseOf = new WeakMap<Core, object>();
const startedWith = new WeakMap<Core, CoreStart>();

interface CaseHelper {
  readonly label: string;
  readonly scope: object;
  alive(): boolean;
  stop(): Promise<void>;
}

const helpers: CaseHelper[] = [];

function scopeNow(): object {
  // `getCurrentTest` is the runner's current case. The package type exposes it on `TestRunner`.
  return vitest?.TestRunner.getCurrentTest() ?? fileScope;
}

function parentSuite(value: object): object | undefined {
  if (!('suite' in value)) return undefined;
  const suite = value.suite;
  return typeof suite === 'object' && suite !== null ? suite : undefined;
}

function caseLabel(task: object): string {
  if (
    'fullTestName' in task &&
    typeof task.fullTestName === 'string' &&
    task.fullTestName.length > 0
  )
    return task.fullTestName;
  const names: string[] = [];
  let current: object | undefined = task;
  for (let depth = 0; current && depth < 20; depth += 1) {
    if ('name' in current && typeof current.name === 'string' && current.name.length > 0)
      names.push(current.name);
    current = parentSuite(current);
  }
  return names.reverse().join(' > ');
}

function coresOf(scope: object): Core[] {
  return [...running].filter((core) => caseOf.get(core) === scope);
}

async function releaseHelpers(scope: object): Promise<string[]> {
  const owned = helpers.filter((helper) => helper.scope === scope);
  for (let index = helpers.length - 1; index >= 0; index -= 1)
    if (helpers[index]?.scope === scope) helpers.splice(index, 1);
  const stuck: string[] = [];
  for (const helper of owned) {
    if (!helper.alive()) continue;
    try {
      await helper.stop();
    } catch {
      // A second close can reject. The next check reports a helper that stayed up.
    }
    if (helper.alive()) stuck.push(helper.label);
  }
  return stuck;
}

/** True once the process has closed. `stop` resolves only after that close. */
async function processEnded(core: Core): Promise<boolean> {
  let ended = false;
  void core.exited.then(() => {
    ended = true;
  });
  await Promise.resolve();
  return ended;
}

/**
 * The helper that started these Cores ends them here.
 * A case stays green when its Core was still up: this stop is the whole rule.
 * The case fails only when the process is still up after that stop.
 */
async function endStartedBy(scope: object): Promise<void> {
  const cores = coresOf(scope);
  const stopped = await Promise.all(
    cores.map(async (core) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finished = await Promise.race([
        core.stop().then(
          () => true,
          () => false
        ),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), 20_000);
        }),
      ]);
      if (timer) clearTimeout(timer);
      return finished && (await processEnded(core));
    })
  );
  const survived = stopped.filter((ended) => !ended).length;
  const stuck = await releaseHelpers(scope);
  if (survived === 0 && stuck.length === 0) return;
  const lines: string[] = [];
  if (survived > 0) {
    const count = survived > 1 ? ` (${survived})` : '';
    lines.push(
      scope === fileScope
        ? `A Core started outside a case did not end after it was stopped${count}.`
        : `A Core started by "${caseLabel(scope)}" did not end after it was stopped${count}.`
    );
  }
  for (const label of stuck)
    lines.push(
      scope === fileScope
        ? `A ${label} started outside a case did not end after it was stopped.`
        : `A ${label} started by "${caseLabel(scope)}" did not end after it was stopped.`
    );
  throw new Error(lines.join('\n'));
}

// Registered while the file is collected, so the file's own hooks run first and this one sees what they left.
if (vitest) {
  vitest.afterEach(async (context) => {
    await endStartedBy(context.task);
  });
  vitest.afterAll(async () => {
    await endStartedBy(fileScope);
  });
}

/**
 * Remembers one stand-in until the case that started it ends.
 * One that a hook such as `beforeAll` starts stays until the file ends.
 * A stand-in that is still up after its own close fails that case.
 */
export function endsWhenItsCaseEnds(
  label: string,
  alive: () => boolean,
  stop: () => Promise<void>
): void {
  helpers.push({ label, scope: scopeNow(), alive, stop });
}

/**
 * The Core a case still has, or a new one with the same Data Root when the case before this one ended it.
 * A later case does not keep the process of the case before it.
 */
export async function runningCore(current: Core): Promise<Core> {
  let ended = false;
  void current.exited.then(() => {
    ended = true;
  });
  await Promise.resolve();
  if (!ended) return current;
  const options = startedWith.get(current);
  if (!options) throw new Error('This Core has no recorded start.');
  return startCore(options);
}

/** Creates one private directory that `disposeCores` removes. */
export async function fixtureRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'openkit-core-process-'));
  roots.add(root);
  return root;
}

/** Ends every process that this file started, and keeps the directories. A case calls it so that no Core of an earlier case takes memory. */
export async function stopCores(): Promise<void> {
  await Promise.all([...running].map((core) => core.kill()));
}

/** Ends every process and removes every directory that this file started or created. */
export async function disposeCores(): Promise<void> {
  await stopCores();
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })));
  roots.clear();
}

/** Copies one stopped Data Root, so that each case starts from the same retained state. */
export async function copyRoot(dataRoot: string): Promise<string> {
  const copy = join(await fixtureRoot(), 'data');
  await cp(dataRoot, copy, {
    recursive: true,
    preserveTimestamps: true,
    verbatimSymlinks: true,
  });
  return copy;
}

const layouts = new Map<boolean, Promise<string>>();

/**
 * Places the build that the Vitest setup compiled into the layout of a repository checkout.
 *
 * Core finds its packages, assets and native Retrieval Kernel relative to its own location, so the compiled entry must stand where the shipped entry stands.
 *
 * @param identified Whether the build names its source commit, as a released build does. Backup, restore and deletion need that, and such a build also captures Workspaces by itself.
 */
function compiledCore(identified: boolean): Promise<string> {
  const known = layouts.get(identified);
  if (known) return known;
  const layout = (async () => {
    const repository = fileURLToPath(new URL('../../../..', import.meta.url));
    const root = await mkdtemp(join(tmpdir(), 'openkit-core-layout-'));
    const app = join(root, 'apps', 'nanocore');
    const build = join(tmpdir(), 'nanocore-worker', 'dist');
    for (const entry of await readdir(build, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const source = join(entry.parentPath, entry.name);
      const target = join(app, 'dist', source.slice(build.length));
      await mkdir(dirname(target), { recursive: true });
      await link(source, target);
    }
    await writeFile(join(app, 'package.json'), '{"type":"module"}\n');
    for (const name of ['node_modules', 'drizzle', 'data-templates'])
      await symlink(join(repository, 'apps', 'nanocore', name), join(app, name), 'dir');
    await symlink(join(repository, 'target'), join(root, 'target'), 'dir');
    if (identified)
      await writeFile(
        join(app, 'dist', 'source-build-identity.json'),
        JSON.stringify({ releaseTag: null, sourceCommit: '0'.repeat(40) })
      );
    return app;
  })();
  layouts.set(identified, layout);
  return layout;
}

async function freePort(): Promise<number> {
  const reservation = createServer();
  await new Promise<void>((resolve, reject) => {
    reservation.once('error', reject);
    reservation.listen(0, '127.0.0.1', resolve);
  });
  const address = reservation.address();
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  if (!address || typeof address === 'string') throw new Error('No loopback port is available.');
  return address.port;
}

/** Reads one response completely, including its headers, because either can disclose something. */
async function readReply(response: Response): Promise<Reply> {
  const text = Buffer.from(await response.arrayBuffer()).toString('latin1');
  const headers = [...response.headers].map(([name, value]) => `${name}: ${value}`).join('\n');
  let body: unknown = text;
  try {
    body = JSON.parse(Buffer.from(text, 'latin1').toString('utf8'));
  } catch {
    // A reply that is not JSON stays text.
  }
  return { status: response.status, body, raw: `${headers}\n\n${text}` };
}

/** A module that runs before the program in each of its threads and moves `Date` ahead. */
function laterClock(days: number): string {
  const module = `const now = Date.now, ahead = ${days * 86_400_000};
globalThis.Date = new Proxy(Date, {
  construct: (target, input) => input.length ? new target(...input) : new target(now() + ahead),
  apply: () => new Date().toString(),
  get: (target, key) => key === 'now' ? () => now() + ahead : target[key],
});`;
  return `data:text/javascript,${encodeURIComponent(module)}`;
}

/** A module that runs before the program in each of its threads and shortens only its long timers. */
function shorterWaits({ overMs, by }: NonNullable<CoreStart['shorterWaits']>): string {
  const module = `const wait = globalThis.setTimeout;
const shorter = (run, ms, ...rest) => wait(run, ms > ${overMs} ? ms / ${by} : ms, ...rest);
globalThis.setTimeout = Object.defineProperties(shorter, Object.getOwnPropertyDescriptors(wait));`;
  return `data:text/javascript,${encodeURIComponent(module)}`;
}

/** How one Core process starts. */
export interface CoreStart {
  readonly dataRoot: string;
  readonly mode?: 'local' | 'server';
  /** Runs a build that names its source commit, which backup, restore and deletion need. */
  readonly identified?: boolean;
  readonly env?: Readonly<Record<string, string>>;
  /** Moves the clock of the process this many days ahead, as when the deployment starts again after that time. */
  readonly daysLater?: number;
  /** Divides every timer over this length, so that a case sees the end of a wait that takes hours. Clocks stay. */
  readonly shorterWaits?: { readonly overMs: number; readonly by: number };
}

const coverageFlush = fileURLToPath(new URL('./coverage-flush.mjs', import.meta.url));

/**
 * Environment of one Core process.
 *
 * When this run is counting coverage, the child receives that directory and a test-only import that
 * flushes the main isolate. The import is appended so a clock or a shortened timer stays in front of it.
 */
export function coreProcessEnv(options: CoreStart, port: number): NodeJS.ProcessEnv {
  const before = [
    ...(options.daysLater ? [laterClock(options.daysLater)] : []),
    ...(options.shorterWaits ? [shorterWaits(options.shorterWaits)] : []),
  ];
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    TMPDIR: tmpdir(),
    HOME: options.dataRoot,
    OPENKIT_DATA_ROOT: options.dataRoot,
    OPENKIT_CORE_MODE: options.mode ?? 'local',
    OPENKIT_BIND_HOST: '127.0.0.1',
    PORT: String(port),
    ...(options.mode === 'server'
      ? { BETTER_AUTH_SECRET: 'core-process-fixture-only-secret-at-least-32-characters' }
      : {}),
    ...(before.length > 0
      ? { NODE_OPTIONS: before.map((module) => `--import=${module}`).join(' ') }
      : {}),
    ...options.env,
  };
  if (process.env.NODE_V8_COVERAGE) env.NODE_V8_COVERAGE = process.env.NODE_V8_COVERAGE;
  if (env.NODE_V8_COVERAGE) {
    const flag = `--import=${coverageFlush}`;
    env.NODE_OPTIONS = env.NODE_OPTIONS ? `${env.NODE_OPTIONS} ${flag}` : flag;
  }
  return env;
}

/** The script this process was started with, in the form Node writes as a coverage `url`. */
function startedScriptUrl(child: ReturnType<typeof spawn>): string | undefined {
  const script = child.spawnargs.find((arg, index) => index > 0 && !arg.startsWith('-'));
  return script === undefined ? undefined : pathToFileURL(script).href;
}

/**
 * True when this file is the main isolate's finished report.
 * False when the file is complete and belongs to another isolate. Null while the write is still open.
 */
async function mainIsolateReport(
  directory: string,
  name: string,
  entry: string | undefined
): Promise<boolean | null> {
  let text: string;
  try {
    text = await readFile(join(directory, name), 'utf8');
  } catch {
    return null;
  }
  let json: { result?: { url?: string }[] };
  try {
    json = JSON.parse(text) as { result?: { url?: string }[] };
  } catch {
    return null;
  }
  if (!entry) return false;
  return (json.result ?? []).some((script) => script.url === entry);
}

/**
 * Asks this Core to write the main isolate's coverage, then returns once that report is visible.
 *
 * Node names every isolate's file `coverage-<pid>-<time>-<n>.json`. A worker shares the process id
 * and writes that prefix when it exits. The main report lists the script this process was started with.
 * Another Core's file does not count: `stopCores` kills every Core at once. A hard kill follows.
 * Two seconds with no main report means this process contributes nothing.
 */
export async function flushChildCoverage(
  child: ReturnType<typeof spawn>,
  directory: string | undefined
): Promise<void> {
  const pid = child.pid;
  if (!directory || pid === undefined || child.exitCode !== null || child.signalCode !== null)
    return;
  const own = `coverage-${pid}-`;
  const entry = startedScriptUrl(child);
  let before: Set<string>;
  try {
    before = new Set(await readdir(directory));
  } catch {
    before = new Set();
  }
  const other = new Set<string>();
  child.kill('SIGUSR2');
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    let names: string[] = [];
    try {
      names = await readdir(directory);
    } catch {
      names = [];
    }
    for (const name of names) {
      if (!name.startsWith(own) || !name.endsWith('.json') || before.has(name) || other.has(name))
        continue;
      const report = await mainIsolateReport(directory, name, entry);
      if (report === true) return;
      if (report === false) other.add(name);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * Starts the real compiled Core entry on one Data Root and drives it only through its public HTTP surface.
 *
 * The build is the one that the Vitest setup compiles once for each run. A start that does not become healthy rejects with the process output.
 */
export async function startCore(options: CoreStart) {
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const app = await compiledCore(options.identified ?? false);
  const childEnv = coreProcessEnv(options, port);
  const child = spawn(process.execPath, [join(app, 'dist', 'index.js')], {
    cwd: app,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk) => {
      output += String(chunk);
    });
  try {
    vitest?.onTestFailed(() => {
      // Only the causes whose text `logRedactedErrorCause` chose, and how each Turn of a Worker ended.
      // A case can look for secrets in the rest.
      const records = output.match(/^[a-z][a-z0-9_]* \{(?: .*\}|\n[\s\S]*?\n\})$/gm) ?? [];
      const causes = records
        .filter((record) => /^worker_turn_ended |\bcauses: /.test(record))
        .slice(-10);
      if (causes.length > 0) console.error(`Causes that Core recorded:\n${causes.join('\n')}`);
    });
  } catch {
    // A Core that a hook starts belongs to no single case.
  }
  let ended = false;
  const exited = new Promise<number | null>((resolve) => {
    child.once('close', (code) => {
      ended = true;
      resolve(code);
    });
    child.once('error', (error) => {
      ended = true;
      output += error.message;
      resolve(null);
    });
  });
  const end = async (signal: NodeJS.Signals): Promise<number | null> => {
    if (!ended) child.kill(signal);
    const overdue = setTimeout(() => child.kill('SIGKILL'), 10_000);
    try {
      return await exited;
    } finally {
      clearTimeout(overdue);
      running.delete(core);
    }
  };
  const send = (path: string, init: RequestInit = {}, caller: Caller = {}): Promise<Response> => {
    const headers = new Headers(init.headers);
    for (const [name, value] of Object.entries(caller)) headers.set(name, value);
    return fetch(`${baseUrl}${path}`, {
      method: 'POST',
      signal: AbortSignal.timeout(30_000),
      ...init,
      headers,
    });
  };
  const request = async (path: string, init?: RequestInit, caller?: Caller): Promise<Reply> => {
    const reply = await readReply(await send(path, init, caller));
    requested.set(reply, path.replace('/api/app/operations/', '').replace(/\?.*/s, ''));
    return reply;
  };
  const core = {
    baseUrl,
    dataRoot: options.dataRoot,
    exited,
    /** Everything that the process wrote to its standard output and error so far. */
    output: () => output,
    /** Sends one raw request; the caller reads the response. */
    send,
    /** Sends one raw request and reads the complete reply. */
    request,
    /** Ends the process without any shutdown work, as a power loss or a crash does. */
    kill: async () => {
      await flushChildCoverage(child, childEnv.NODE_V8_COVERAGE);
      return end('SIGKILL');
    },
    /** Ends the process through its ordinary shutdown. */
    stop: () => end('SIGTERM'),
    /** Calls one public JSON operation; every call is a new request unless the case names one. */
    call: async (
      operation: string,
      input: Readonly<Record<string, unknown>> = {},
      caller?: Caller,
      requestId: string = randomUUID()
    ): Promise<Reply> =>
      request(
        `/api/app/operations/${operation}`,
        {
          headers: { 'content-type': 'application/json', 'x-openkit-request-id': requestId },
          body: JSON.stringify(input),
        },
        caller
      ),
  };
  running.add(core);
  caseOf.set(core, scopeNow());
  startedWith.set(core, options);
  const deadline = Date.now() + 60_000;
  for (;;) {
    // Another case can have taken the port meanwhile. Its Core answers too, and knows nobody of this one.
    const healthy =
      !ended &&
      output.includes(`://127.0.0.1:${port}`) &&
      (await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(2000) }).then(
        (response) => response.ok,
        () => false
      ));
    if (healthy) return core;
    if (ended && output.includes(`EADDRINUSE: address already in use 127.0.0.1:${port}`)) {
      running.delete(core);
      return startCore(options);
    }
    if (ended || Date.now() > deadline) {
      await core.kill();
      throw new Error(`Core did not become healthy. ${output.slice(-4000)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * Runs the `openkit-restore` command of the same compiled build, as an operator does while Core is stopped.
 *
 * @returns The exit code and everything that the command wrote.
 */
export async function runRestoreCommand(...args: readonly string[]) {
  const app = await compiledCore(true);
  const child = spawn(process.execPath, [join(app, 'dist', 'openkit-restore.js'), ...args], {
    cwd: app,
    env: { PATH: process.env.PATH, TMPDIR: tmpdir(), HOME: tmpdir() },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk) => {
      output += String(chunk);
    });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  return { code, output };
}

/** Requires one successful reply and returns its body. */
export function ok(reply: Reply) {
  if (reply.status < 200 || reply.status > 299)
    throw new Error(
      `Unexpected refusal ${reply.status} of ${requested.get(reply) ?? 'a request'}: ${JSON.stringify(reply.body)}`
    );
  return reply.body;
}

/** Does one part of a shared setup. A failure is thrown where a case needs the part, so that it stops no other case. */
export async function partOfSetup<T>(work: () => Promise<T>): Promise<() => T> {
  try {
    const result = await work();
    return () => result;
  } catch (error) {
    return () => {
      throw error;
    };
  }
}

/** Signs in through the Web entry; a new person first signs up with the same credentials. */
export async function openSession(
  core: Core,
  name: string,
  entry: 'sign-up' | 'sign-in' = 'sign-in'
): Promise<Person> {
  const email = `${name}@example.invalid`;
  const response = await core.send(`/api/auth/${entry}/email`, {
    headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
    body: JSON.stringify({ email, password: PASSWORD, ...(entry === 'sign-up' ? { name } : {}) }),
  });
  if (!response.ok) throw new Error(`${entry} ${response.status}: ${await response.text()}`);
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const { user } = (await response.json()) as { user: { id: string } };
  return { userId: user.id, email, session: { cookie } };
}

/** Invites one signed-in person to a Workspace and accepts the invitation as that person. */
export async function joinWorkspace(
  core: Core,
  workspaceId: string,
  owner: Person,
  invitee: Person
): Promise<void> {
  ok(
    await core.call(
      'workspace.invitation-create',
      { workspaceId, inviteeEmail: invitee.email },
      owner.session
    )
  );
  const pending = ok(await core.call('workspace.my-invitation-list', {}, invitee.session));
  const [invitation] = pending.items ?? pending.invitations;
  ok(
    await core.call(
      'workspace.my-invitation-accept',
      {
        invitationId: invitation.id ?? invitation.invitationId,
        expectedRevision: invitation.revision,
      },
      invitee.session
    )
  );
}

/** The owner of a Workspace removes one member from it. */
export async function removeMember(
  core: Core,
  workspaceId: string,
  owner: Person,
  member: Person
): Promise<void> {
  const { items } = ok(await core.call('workspace.member-list', { workspaceId }, owner.session));
  const { revision } = items.find((item: { userId: string }) => item.userId === member.userId);
  const input = { workspaceId, targetUserId: member.userId, expectedRevision: revision };
  ok(await core.call('workspace.member-remove', input, owner.session));
}

/** Starts a server deployment on an empty Data Root, and reads the setup Token that Core wrote for its operator. */
export async function startEmptyDeployment(signup: boolean) {
  const dataRoot = join(await fixtureRoot(), 'data');
  await mkdir(join(dataRoot, 'config'), { recursive: true, mode: 0o700 });
  await writeFile(
    join(dataRoot, 'config', 'server.jsonc'),
    JSON.stringify({
      schemaVersion: 1,
      server: { cors: { origins: [WEB_ORIGIN] } },
      ...(signup ? { auth: { signup: { enabled: true } } } : {}),
    })
  );
  const core = await startCore({ dataRoot, mode: 'server' });
  const emission = await readFile(
    join(dataRoot, 'server', 'files', 'auth', 'bootstrap-token.txt'),
    'utf8'
  );
  const setupToken = /^Token: (\S+)$/m.exec(emission)?.[1];
  if (!setupToken) throw new Error('Core wrote no setup Token.');
  return { core, setupToken };
}

/** Uses the setup Token to create the first administrator. */
export function setUpAdministrator(
  core: Core,
  setupToken: string,
  name = 'administrator'
): Promise<Reply> {
  return core.call('bootstrap.consume', {
    displayName: name,
    email: `${name}@example.invalid`,
    ownerUserId: `usr_00000000-0000-7011-88df-${randomBytes(6).toString('hex')}`,
    password: PASSWORD,
    token: setupToken,
    tokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
}

/**
 * Prepares one stopped Server-mode deployment with an administrator, a Workspace owner, one member and one outsider.
 *
 * Everything goes through the public Web entry and public operations.
 */
export async function seedTeam() {
  const { core, setupToken } = await startEmptyDeployment(true);
  const setup = ok(await setUpAdministrator(core, setupToken));
  const administrator = await openSession(core, 'administrator');
  const owner = await openSession(core, 'owner', 'sign-up');
  const member = await openSession(core, 'member', 'sign-up');
  const outsider = await openSession(core, 'outsider', 'sign-up');
  const workspaceId = ok(await core.call('workspace.create', { name: 'Shared' }, owner.session))
    .id as string;
  await joinWorkspace(core, workspaceId, owner, member);
  await core.stop();
  return { dataRoot: core.dataRoot, workspaceId, setup, administrator, owner, member, outsider };
}
