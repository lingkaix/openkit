// openkit-test-platform: posix
import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  type Dirent,
  existsSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
} from 'node:fs';
import {
  cp,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  type ConfigReadSet,
  type OperationOutput,
  selectReviewedWriteReadSet,
} from '@openkit/app-api-schemas';
import { parse as parseJsonc } from 'jsonc-parser';
import { reportEnvironment, reportOfProcess, testBuildDirectory } from './coverage-reports.js';
import { releaseHostPorts } from './host-port.js';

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
const liveChildren = new WeakMap<Core, ChildProcess>();
/** The Cores that did not end in time after they were asked to stop. */
const hung = new Set<Core>();
const roots = new Set<string>();
/** What each reply answered, for the message about an unexpected refusal. */
const requested = new WeakMap<Reply, string>();
/** A Core started while no case is running belongs to the file, until that file ends. */
const fileScope: object = {};
const caseOf = new WeakMap<Core, object>();
const startedWith = new WeakMap<Core, CoreStart>();

/** What one process wrote, and how much of it the cases have looked at for an answer 500. */
interface Written {
  output: string;
  errors: string;
  seen: { output: number; errors: number };
  isComplete: boolean;
}
const written = new Set<Written>();
const writtenBy = new WeakMap<Core, Written>();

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

const HELPER_STOP_LIMIT_MS = 5_000;

async function stopHelper(helper: CaseHelper): Promise<boolean> {
  if (!helper.alive()) return false;
  const timer = new AbortController();
  let timedOut = false;
  try {
    const stop = Promise.resolve().then(() => helper.stop());
    void stop.catch(() => {});
    await Promise.race([
      stop,
      delay(HELPER_STOP_LIMIT_MS, undefined, { signal: timer.signal }).then(() => {
        timedOut = true;
      }),
    ]);
  } catch {
    // A second close can reject. The next check reports a helper that stayed up.
  } finally {
    timer.abort();
  }
  return timedOut || helper.alive();
}

async function releaseHelpers(scope: object): Promise<string[]> {
  const owned = helpers.filter((helper) => helper.scope === scope);
  for (let index = helpers.length - 1; index >= 0; index -= 1)
    if (helpers[index]?.scope === scope) helpers.splice(index, 1);
  const results = await Promise.all(
    owned.map(async (helper) => ((await stopHelper(helper)) ? helper.label : null))
  );
  return results.filter((label): label is string => label !== null);
}

/**
 * The helper that started these Cores ends them here.
 * A case stays green when its Core was still up, and fails when a Core did not end in time after it was asked to stop.
 * It also fails when Core answered a request with 500, see `unknownErrors`.
 */
async function endStartedBy(scope: object): Promise<void> {
  const cores = coresOf(scope);
  let stuck: string[] = [];
  try {
    stuck = await releaseHelpers(scope);
  } finally {
    await Promise.all(cores.map((core) => core.stop()));
  }
  const overdue = [...hung].filter((core) => caseOf.get(core) === scope);
  for (const core of overdue) hung.delete(core);
  const survived = overdue.length;
  const lines = unknownErrors();
  if (survived > 0) {
    const count = survived > 1 ? ` (${survived})` : '';
    lines.push(
      scope === fileScope
        ? `A Core started outside a case did not end in time after it was asked to stop${count}.`
        : `A Core started by "${caseLabel(scope)}" did not end in time after it was asked to stop${count}.`
    );
  }
  for (const label of stuck)
    lines.push(
      scope === fileScope
        ? `A ${label} started outside a case did not end after it was stopped.`
        : `A ${label} started by "${caseLabel(scope)}" did not end after it was stopped.`
    );
  if (lines.length > 0) throw new Error(lines.join('\n'));
}

/**
 * Tells of each request that Core answered with 500 since the last look, and what Core wrote about it.
 *
 * Core answers 500 only for an error that it does not know. So it is a fault also when a case asked
 * again and went on, and that case fails. The request log of Core names it, whoever sent the request.
 */
function unknownErrors(): string[] {
  const found: string[] = [];
  for (const process of written) {
    const { output, errors, seen, isComplete } = process;
    const lines = output.slice(seen.output, output.lastIndexOf('\n') + 1);
    const routes = [...lines.matchAll(/ route=(\S+) status=500 /g)].map(([, route]) => route);
    if (routes.length > 0) {
      // A notice that a library repeats for each call would push the cause out of the report.
      let told = [...new Set(errors.slice(seen.errors).split('\n'))].join('\n');
      for (const [value, what] of internal) told = told.replaceAll(value, `[${what}]`);
      const when = isComplete ? '' : ' (maybe in an earlier case of the same Core)';
      found.push(
        `Core answered 500 to ${routes.join(', ')}${when}. It wrote:\n${told.slice(-6000)}`
      );
      seen.errors = errors.length;
    }
    // The cause can arrive before the line of the request log, so it stays unread until that line came.
    seen.output += lines.length;
    if (isComplete) written.delete(process);
  }
  return found;
}

/**
 * Sends one request that has to end in an error that Core does not know, because the case broke
 * something on purpose. Only this answer 500 does not fail the case.
 */
export async function unknownErrorOf(core: Core, request: () => Promise<Reply>): Promise<Reply> {
  const reply = await request();
  if (reply.status !== 500) throw new Error(`Core answered ${reply.status}, not 500: ${reply.raw}`);
  const wrote = writtenBy.get(core);
  // The answer can be here before the line of the request log.
  for (let left = 100; wrote && left > 0; left -= 1) {
    const line = / status=500 .*\n/.exec(wrote.output.slice(wrote.seen.output));
    if (line) {
      wrote.seen = {
        output: wrote.seen.output + line.index + line[0].length,
        errors: wrote.errors.length,
      };
      return reply;
    }
    await delay(50);
  }
  throw new Error('The request log of Core does not show the answer 500.');
}

// Registered while the file is collected, so the file's own hooks run first and this one sees what they left.
if (vitest) {
  vitest.afterEach(async (context) => {
    await endStartedBy(context.task);
  }, 60_000);
  vitest.afterAll(async () => {
    await endStartedBy(fileScope);
  }, 60_000);
}

/**
 * Remembers one stand-in until the case that started it ends.
 * One that a hook such as `beforeAll` starts stays until the file ends;
 * reconnecting it inside a case does not move or duplicate its owner.
 * A stand-in that is still up after its own close fails that case.
 */
export function endsWhenItsCaseEnds(
  label: string,
  alive: () => boolean,
  stop: () => Promise<void>
): void {
  if (helpers.some((helper) => helper.stop === stop)) return;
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

/** Creates one private directory inside an owned parent that `disposeCores` removes together with siblings. */
export async function fixtureRoot(): Promise<string> {
  const parent = await mkdtemp(join(tmpdir(), 'openkit-core-process-'));
  roots.add(parent);
  const root = join(parent, 'data');
  await mkdir(root, { mode: 0o700 });
  return root;
}

/**
 * Ends every process that this file started through its ordinary shutdown, and keeps the directories.
 * A case calls it so that no Core of an earlier case takes memory. A Core that does not end is killed
 * after ten seconds, and then this fails.
 */
export async function stopCores(): Promise<void> {
  const cores = [...running];
  await Promise.all(cores.map((core) => core.stop()));
  const overdue = cores.filter((core) => hung.has(core));
  for (const core of overdue) hung.delete(core);
  if (overdue.length > 0)
    throw new Error(`${overdue.length} Core did not end in time after it was asked to stop.`);
}

/** Ends every process and removes every directory that this file started or created. */
export async function disposeCores(): Promise<void> {
  try {
    await stopCores();
  } finally {
    releaseHostPorts();
    await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })));
    roots.clear();
  }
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

const layouts = new Map<string, Promise<string>>();

/**
 * Places the shipped build from Vitest setup into the layout of a repository checkout.
 *
 * Core finds its packages, assets and native Retrieval Kernel relative to its own location, so the compiled entry must stand where the shipped entry stands.
 *
 * Cache one layout per complete identity, including the platform pair used by Worker upkeep.
 */
function compiledCore(
  identified: boolean,
  {
    releaseTag,
    workerImageRef,
    releaseIdentity,
  }: Pick<CoreStart, 'releaseTag' | 'workerImageRef' | 'releaseIdentity'> = {}
): Promise<string> {
  const identity =
    releaseIdentity ??
    (identified
      ? {
          releaseTag: releaseTag ?? null,
          sourceCommit: '0'.repeat(40),
          ...(workerImageRef === undefined
            ? {}
            : {
                workerImage: {
                  reference: workerImageRef,
                  platforms: [
                    { platform: 'linux/amd64', digest: `sha256:${'c'.repeat(64)}` },
                    { platform: 'linux/arm64', digest: `sha256:${'d'.repeat(64)}` },
                  ],
                },
              }),
        }
      : null);
  const key = JSON.stringify(identity);
  const known = layouts.get(key);
  if (known) return known;
  const layout = (async () => {
    const repository = fileURLToPath(new URL('../../../..', import.meta.url));
    const root = await mkdtemp(join(tmpdir(), 'openkit-core-layout-'));
    const app = join(root, 'apps', 'nanocore');
    const build = testBuildDirectory();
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
    if (identity) await writeFile(join(app, 'dist', 'source-build-identity.json'), key);
    return app;
  })();
  layouts.set(key, layout);
  return layout;
}

/**
 * Returns the compiled Core layout directory, optionally pointing `drizzle/` at a caller-owned
 * directory (for testing upgrades across additive migrations without modifying shipped journals).
 */
async function compiledCoreWithDrizzle(
  identified: boolean,
  drizzleDir?: string,
  release?: Pick<CoreStart, 'releaseTag' | 'workerImageRef' | 'releaseIdentity'>
): Promise<string> {
  const baseApp = await compiledCore(identified, release);
  if (!drizzleDir) return baseApp;
  const root = await fixtureRoot();
  const app = join(root, 'apps', 'nanocore');
  await mkdir(app, { recursive: true });
  for (const name of ['dist', 'node_modules', 'data-templates'])
    await symlink(join(baseApp, name), join(app, name), 'dir');
  await symlink(join(baseApp, 'package.json'), join(app, 'package.json'));
  await symlink(drizzleDir, join(app, 'drizzle'), 'dir');
  await symlink(join(dirname(dirname(baseApp)), 'target'), join(root, 'target'), 'dir');
  return app;
}

interface PortReservation {
  readonly port: number;
  close(): Promise<void>;
}

async function reserveLoopbackPort(): Promise<PortReservation> {
  const reservation: Server = createServer();
  await new Promise<void>((resolve, reject) => {
    reservation.once('error', reject);
    reservation.listen(0, '127.0.0.1', resolve);
  });
  const address = reservation.address();
  const close = () => new Promise<void>((resolve) => reservation.close(() => resolve()));
  if (!address || typeof address === 'string') {
    await close();
    throw new Error('No loopback port is available.');
  }
  return { port: address.port, close };
}

/**
 * Reserves one unused loopback TCP port, skipping any port in `exclude`.
 *
 * Excluded collisions are held open until a distinct port is obtained so the OS cannot hand out
 * the same port on consecutive probes.
 */
export async function freePort(
  exclude: ReadonlySet<number> = new Set(),
  reserve: () => Promise<PortReservation> = reserveLoopbackPort
): Promise<number> {
  const held: PortReservation[] = [];
  try {
    for (let attempt = 0; attempt < 64; attempt += 1) {
      const reservation = await reserve();
      if (!exclude.has(reservation.port)) {
        await reservation.close();
        return reservation.port;
      }
      held.push(reservation);
    }
    throw new Error('Could not find a loopback port outside the excluded set.');
  } finally {
    await Promise.all(held.map((reservation) => reservation.close()));
  }
}

/** Public standing configuration key used with `config.read` and `config.apply`. */
export interface StandingConfigKey {
  readonly scopeKind: 'server' | 'workspace' | 'user';
  readonly ownerId: string;
  readonly kind: string;
  readonly instanceId: string;
}

/** The Server runtime configuration: public address, browser origins, sign-up and the agent work pause. */
export const SERVER_RUNTIME_KEY: StandingConfigKey = {
  scopeKind: 'server',
  ownerId: 'server',
  kind: 'server.runtime',
  instanceId: 'default',
};

/** Public standing configuration head returned by `config.read`. */
export interface StandingConfigHead {
  readonly readSet: ConfigReadSet;
  readonly targetGeneration: string;
  readonly currentRevisionId: string | null;
  // biome-ignore lint/suspicious/noExplicitAny: Standing configuration bodies vary by kind.
  readonly document: any;
  readonly selectedRevision?: { readonly origin?: string } | null;
}

/** Returns the ports specified in Boot for this root. */
export async function configuredCorePorts(dataRoot: string): Promise<Set<number>> {
  const ports = new Set<number>();
  let text: string;
  try {
    text = await readFile(join(dataRoot, 'config', 'boot.jsonc'), 'utf8');
  } catch {
    return ports;
  }
  const parsed = parseJsonc(text) as {
    server?: { bind?: { port?: unknown } };
    nanohost?: { bind?: { port?: unknown }; rendezvousUrl?: unknown };
  } | null;
  for (const candidate of [parsed?.server?.bind?.port, parsed?.nanohost?.bind?.port]) {
    if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate > 0) {
      ports.add(candidate);
    }
  }
  if (typeof parsed?.nanohost?.rendezvousUrl === 'string') {
    try {
      const urlPort = Number(new URL(parsed.nanohost.rendezvousUrl).port);
      if (Number.isInteger(urlPort) && urlPort > 0) ports.add(urlPort);
    } catch {
      // Malformed rendezvousUrl is left for Core's own boot validation.
    }
  }
  return ports;
}

/**
 * Merges read-only `BootV1` fields into `config/boot.jsonc` on a stopped current-shape root.
 * Fails closed before any write if retired `config/server.jsonc` is present, if an existing
 * `config/boot.jsonc` is a symlink/directory, malformed, duplicate-keyed, or fails `BootV1Schema`,
 * or if the merged document fails `BootV1Schema`.
 */
export async function mergeBootConfig(
  dataRoot: string,
  patch: Readonly<Record<string, unknown>>
): Promise<string> {
  const [{ BootV1Schema }, { bootConfigPath, legacyMixedServerConfigPath, parseStrictBootJsonc }] =
    await Promise.all([import('@openkit/config-schema'), import('../config/boot-config.js')]);
  const legacyPath = legacyMixedServerConfigPath(dataRoot);
  if (existsSync(legacyPath)) {
    throw new Error(
      'Refusing to write config/boot.jsonc beside existing retired config/server.jsonc.'
    );
  }
  const path = bootConfigPath(dataRoot);
  let existing: Record<string, unknown> = {};
  let stat: Awaited<ReturnType<typeof lstat>> | null = null;
  try {
    stat = await lstat(path);
  } catch (error) {
    if (!isMissingEntry(error)) throw error;
  }
  if (stat !== null) {
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error('config/boot.jsonc must be a regular file, not a symlink or directory.');
    }
    const raw = await readFile(path, 'utf8');
    const parsedExisting = BootV1Schema.safeParse(parseStrictBootJsonc(raw, 'config/boot.jsonc'));
    if (!parsedExisting.success) {
      const first = parsedExisting.error.issues[0];
      throw new Error(
        `Refusing to overwrite invalid config/boot.jsonc: ${first ? `${first.path.join('.') || 'root'}: ${first.message}` : 'validation failed'}.`
      );
    }
    existing = parsedExisting.data;
  }
  const candidate = { schemaVersion: 1, ...existing, ...patch };
  const parsedMerged = BootV1Schema.safeParse(candidate);
  if (!parsedMerged.success) {
    const first = parsedMerged.error.issues[0];
    throw new Error(
      `Refusing to write invalid merged config/boot.jsonc: ${first ? `${first.path.join('.') || 'root'}: ${first.message}` : 'validation failed'}.`
    );
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, JSON.stringify(parsedMerged.data), { mode: 0o600 });
  return path;
}

/** Reads one standing configuration head through public `config.read` and requires a live `targetGeneration`. */
export async function readStandingConfig(
  core: Core,
  caller: Caller,
  key: StandingConfigKey
): Promise<StandingConfigHead> {
  const current = ok(await core.call('config.read', { key }, caller)) as StandingConfigHead;
  if (typeof current.targetGeneration !== 'string' || current.targetGeneration.length === 0) {
    throw new Error(
      `Expected targetGeneration from config.read for ${key.scopeKind}/${key.kind}/${key.instanceId}.`
    );
  }
  return current;
}

export async function reviewBundle(
  core: Core,
  caller: Caller,
  input: Readonly<Record<string, unknown>>
) {
  const requestId = randomUUID();
  const preview = ok(
    await core.call('config.bundle-apply', { ...input, requestId, dryRun: true }, caller, requestId)
  ) as OperationOutput<'config.bundle-apply'>;
  return {
    preview,
    command: {
      ...input,
      dryRun: false,
      reviewDigest: preview.reviewDigest,
      expectedReadSets: Object.fromEntries(
        preview.results.map(({ key, readSet }) => [`${key.kind}/${key.instanceId}`, readSet])
      ),
    },
  };
}

export async function reviewStandingRemoval(
  core: Core,
  caller: Caller,
  key: StandingConfigKey,
  prior: StandingConfigHead
): Promise<ConfigReadSet> {
  const checked = ok(
    await core.call(
      'config.validate',
      { key, expectedRevisionId: prior.currentRevisionId, text: null, remove: true },
      caller
    )
  );
  return selectReviewedWriteReadSet(prior.readSet, checked);
}

/** Publishes one standing configuration document through public `config.validate` and `config.apply` bound to the reviewed generation, revision, and readSet. */
export async function applyStandingConfig(
  core: Core,
  caller: Caller,
  key: StandingConfigKey,
  document: Readonly<Record<string, unknown>>,
  prior: Pick<StandingConfigHead, 'currentRevisionId' | 'readSet'>,
  reason: string
): Promise<StandingConfigHead> {
  const text = JSON.stringify(document);
  const validated = await core.call(
    'config.validate',
    {
      key,
      expectedRevisionId: prior.currentRevisionId,
      text,
      remove: false,
    },
    caller
  );
  const validatedBody = validated.body as
    | {
        readonly valid?: boolean;
        readonly currentReadSet?: ConfigReadSet;
        readonly readSet?: ConfigReadSet;
      }
    | undefined;
  if (validated.status < 200 || validated.status >= 300 || validatedBody?.valid !== true) {
    throw new Error(
      `Expected valid config.validate (2xx, valid: true) for ${key.scopeKind}/${key.kind}/${key.instanceId}, got HTTP ${validated.status}: ${validated.raw}`
    );
  }
  const requestId = randomUUID();
  const applyReply = await core.call(
    'config.apply',
    {
      requestId,
      key,
      expectedReadSet: selectReviewedWriteReadSet(prior.readSet, validatedBody),
      text,
      remove: false,
      reason,
    },
    caller,
    requestId
  );
  if (applyReply.status !== 200) {
    throw new Error(
      `Expected HTTP 200 from config.apply for ${key.scopeKind}/${key.kind}/${key.instanceId}, got HTTP ${applyReply.status}: ${applyReply.raw}`
    );
  }
  const applied = applyReply.body as { readonly outcome?: string; readonly revisionId?: string };
  const selected = await readStandingConfig(core, caller, key);
  if (applied.outcome !== 'active' || selected.currentRevisionId !== applied.revisionId) {
    throw new Error(
      `Expected active config.apply selection for ${key.scopeKind}/${key.kind}/${key.instanceId}.`
    );
  }
  return selected;
}

/**
 * Publishes `server.cors.origins` (and optional `auth.signup.enabled`) for `WEB_ORIGIN` on
 * `server.runtime/default` through public `config.read` and `config.apply`.
 */
export async function enableTestWebOrigin(
  core: Core,
  caller: Caller,
  options?: { readonly signup?: boolean; readonly requireShippedDefaults?: boolean }
): Promise<StandingConfigHead> {
  const key = SERVER_RUNTIME_KEY;
  const current = await readStandingConfig(core, caller, key);
  if (
    !current.currentRevisionId ||
    !current.document ||
    (options?.requireShippedDefaults && current.selectedRevision?.origin !== 'shipped-defaults')
  ) {
    throw new Error('Expected the shipped Server runtime configuration before sign-up.');
  }
  const { auth, server } = current.document;
  const selected = await applyStandingConfig(
    core,
    caller,
    key,
    {
      ...current.document,
      ...(options?.signup ? { auth: { ...auth, signup: { enabled: true } } } : {}),
      server: {
        ...server,
        cors: { origins: [...new Set([...(server?.cors?.origins ?? []), WEB_ORIGIN])] },
      },
    },
    current,
    options?.signup
      ? 'Enable sign-up from the test Web origin for the Workspace members.'
      : 'Allow the test Web origin on the Server runtime configuration.'
  );
  if (
    (options?.signup && selected.document?.auth?.signup?.enabled !== true) ||
    !selected.document?.server?.cors?.origins?.includes(WEB_ORIGIN)
  ) {
    throw new Error('The selected Server configuration does not admit the test Web origin.');
  }
  return selected;
}

/** What no answer may show, with a name for the message (A-SBX-73, A-PRT-122). */
const internal = new Map<string, string>();

/** Lets every later answer fail its case when it shows this value. */
export function neverInReplies(value: string, what: string): void {
  internal.set(value, what);
}

/** Refuses an answer that describes the inside of the server. Every case checks this on every answer. */
export function requireNothingInternal(answer: string, source: string, dataRoot: string): void {
  // This report tells an administrator where the data is.
  if (source === 'storage.layout-report') return;
  for (const [value, what] of [[dataRoot, 'the path of the Data Root'] as const, ...internal])
    if (answer.includes(value)) throw new Error(`An answer of ${source} shows ${what}.`);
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
  /** A paired App and Worker release in a private build layout for this process. */
  readonly releaseIdentity?: {
    releaseTag: string;
    sourceCommit: string;
    workerImage: { reference: string; platforms: { platform: string; digest: string }[] };
  };
  /** Optional v-prefixed release tag written beside the source commit when `identified` is true. */
  readonly releaseTag?: string;
  /** Optional `workerImage.reference` written beside the source commit when `identified` is true. */
  readonly workerImageRef?: string;
  readonly env?: Readonly<Record<string, string>>;
  /** Moves the clock of the process this many days ahead, as when the deployment starts again after that time. */
  readonly daysLater?: number;
  /** Divides every timer over this length, so that a case sees the end of a wait that takes hours. Clocks stay. */
  readonly shorterWaits?: { readonly overMs: number; readonly by: number };
  /** Lets the case move the time of this process ahead with `passTime`. */
  readonly movableClock?: boolean;
  /** Resolves once the HTTP listener is open instead of waiting for `/api/health` to answer ok. */
  readonly waitFor?: 'healthy' | 'listening';
  /** Optional replacement `drizzle/` directory (e.g. shipped journals plus an additive test migration). */
  readonly drizzleDir?: string;
}

/**
 * What a case that expects a certain UTC day adds to `daysLater` of each Core that it starts. In the last
 * quarter of an hour of a day this moves Core past midnight, so the day cannot change while the case runs.
 * Read it once for all Cores of the case, and take the day from `now()` of a Core.
 */
export function daysPastMidnight(): number {
  const leftMs = 86_400_000 - (Date.now() % 86_400_000);
  return leftMs > 900_000 ? 0 : (leftMs + 60_000) / 86_400_000;
}

/** For the helpers that start a Core for a case. */
export const MOVABLE_CLOCK: Pick<CoreStart, 'movableClock' | 'shorterWaits'> = {
  movableClock: true,
};

/**
 * Environment of one Core process. When this run counts coverage, Node also counts this process.
 */
export function coreProcessEnv(
  options: CoreStart,
  port: number,
  report?: ReturnType<typeof reportOfProcess>
): NodeJS.ProcessEnv {
  const before = [
    ...(options.daysLater ? [laterClock(options.daysLater)] : []),
    ...(options.shorterWaits ? [shorterWaits(options.shorterWaits)] : []),
    ...(options.movableClock ? [new URL('./core-clock.mjs', import.meta.url).href] : []),
  ];
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    TMPDIR: tmpdir(),
    HOME: options.dataRoot,
    OPENKIT_DATA_ROOT: options.dataRoot,
    OPENKIT_CORE_MODE: options.mode ?? 'local',
    OPENKIT_BIND_HOST: '127.0.0.1',
    PORT: String(port),
    // Code from this cache is counted less exactly, so a process that counts coverage compiles its own.
    ...(report ? {} : { NODE_COMPILE_CACHE: join(tmpdir(), 'core-compile-cache') }),
    ...(options.mode === 'server'
      ? { BETTER_AUTH_SECRET: 'core-process-fixture-only-secret-at-least-32-characters' }
      : {}),
    ...options.env,
    ...(before.length > 0
      ? {
          NODE_OPTIONS: [options.env?.NODE_OPTIONS, ...before.map((module) => `--import=${module}`)]
            .filter(Boolean)
            .join(' '),
        }
      : {}),
  };
  return { ...env, ...reportEnvironment(report, env.NODE_OPTIONS) };
}

/**
 * Starts the real compiled Core entry on one Data Root and drives it only through its public HTTP surface.
 *
 * A start that does not become healthy rejects with the process output.
 */
export async function startCore(options: CoreStart) {
  const port = await freePort(await configuredCorePorts(options.dataRoot));
  const baseUrl = `http://127.0.0.1:${port}`;
  const app = await compiledCoreWithDrizzle(
    options.identified ?? false,
    options.drizzleDir,
    options
  );
  const entry = join(app, 'dist', 'index.js');
  const report = reportOfProcess(entry);
  const child = spawn(process.execPath, [entry], {
    cwd: app,
    env: coreProcessEnv(options, port, report),
    stdio: ['ignore', 'pipe', 'pipe', options.movableClock ? 'ipc' : 'ignore'],
  });
  const wrote: Written = {
    output: '',
    errors: '',
    seen: { output: 0, errors: 0 },
    isComplete: false,
  };
  written.add(wrote);
  for (const stream of [child.stdout, child.stderr])
    stream?.on('data', (chunk) => {
      wrote.output += String(chunk);
      if (stream === child.stderr) wrote.errors += String(chunk);
    });
  try {
    vitest?.onTestFailed(() => {
      // Only the causes whose text `logRedactedErrorCause` chose, and how each Turn of a Worker ended.
      // A case can look for secrets in the rest.
      const records =
        wrote.output.match(
          /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)* \{(?: .*\}|\n[\s\S]*?\n\})$/gm
        ) ?? [];
      const causes = records
        .filter((record) => /^worker_turn_ended |\bcauses: /.test(record))
        .slice(-10);
      // The TAP reporter omits intercepted console output on failure.
      if (causes.length > 0)
        process.stderr.write(`Causes that Core recorded:\n${causes.join('\n')}\n`);
    });
  } catch {
    // A Core that a hook starts belongs to no single case.
  }
  let passedMs = 0;
  let ended = false;
  const exited = new Promise<number | null>((resolve) => {
    child.once('close', (code, signal) => {
      ended = true;
      wrote.isComplete = true;
      if (report?.state === 'runs') report.state = signal === null ? 'ended' : 'cut';
      resolve(code);
    });
    child.once('error', (error) => {
      ended = true;
      wrote.output += error.message;
      resolve(null);
    });
  });
  // Core ends its own shutdown within nine seconds. After that Node writes the coverage reports.
  const limitMs = report ? 30_000 : 10_000;
  const end = async (signal: NodeJS.Signals): Promise<number | null> => {
    liveChildren.delete(core);
    if (!ended) child.kill(signal);
    const overdue = setTimeout(() => {
      if (signal === 'SIGTERM') hung.add(core);
      child.kill('SIGKILL');
    }, limitMs);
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
      // Longer than Core may take to answer: a caller of the storage waits for up to 30 s.
      signal: AbortSignal.timeout(60_000),
      ...init,
      headers,
    });
  };
  const request = async (path: string, init?: RequestInit, caller?: Caller): Promise<Reply> => {
    const reply = await readReply(await send(path, init, caller));
    const operation = path.replace('/api/app/operations/', '').replace(/\?.*/s, '');
    requested.set(reply, operation);
    requireNothingInternal(reply.raw, operation, options.dataRoot);
    return reply;
  };
  const core = {
    baseUrl,
    dataRoot: options.dataRoot,
    exited,
    /** Everything that the process wrote to its standard output and error so far. */
    output: () => wrote.output,
    /** Sends one raw request; the caller reads the response. */
    send,
    /** Sends one raw request and reads the complete reply. */
    request,
    /** Ends the process without any shutdown work, as a power loss or a crash does. */
    kill: () => {
      if (!ended && report) report.state = 'killed';
      return end('SIGKILL');
    },
    /** Ends the process through its ordinary shutdown. */
    stop: () => end('SIGTERM'),
    /**
     * Moves the time of a Core with `movableClock` ahead, as when nothing happened for that long.
     *
     * The clock of the test does not move. After this call, compare no time of Core with `Date.now()`
     * or with a deadline that the test computed from it; use `now()` of this Core.
     */
    passTime: async (ms: number): Promise<void> => {
      if (!options.movableClock) throw new Error('This Core was started without movableClock.');
      const passed = once(child, 'message');
      child.send({ passTime: ms });
      await passed;
      passedMs += ms;
    },
    /** The time that this process has now. */
    now: () => Date.now() + (options.daysLater ?? 0) * 86_400_000 + passedMs,
    /** Calls one public JSON operation; every call is a new request unless the case names one. */
    call: async (
      operation: string,
      input: Readonly<Record<string, unknown>> = {},
      caller?: Caller,
      requestId: string = randomUUID()
    ): Promise<Reply> => {
      // A person gives a secret to the Vault under this name, and no answer shows it again (A-VLT-6).
      if (typeof input.material === 'string') neverInReplies(input.material, 'a stored secret');
      return request(
        `/api/app/operations/${operation}`,
        {
          headers: { 'content-type': 'application/json', 'x-openkit-request-id': requestId },
          body: JSON.stringify(input),
        },
        caller
      );
    },
  };
  running.add(core);
  caseOf.set(core, scopeNow());
  writtenBy.set(core, wrote);
  startedWith.set(core, options);
  const deadline = Date.now() + 60_000;
  for (;;) {
    // Another case can have taken the port meanwhile. Its Core answers too, and knows nobody of this one.
    const listening = !ended && wrote.output.includes(`://127.0.0.1:${port}`);
    const ready =
      listening &&
      (options.waitFor === 'listening' ||
        (await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(2000) }).then(
          (response) => response.ok,
          () => false
        )));
    if (ready) {
      liveChildren.set(core, child);
      return core;
    }
    if (ended && wrote.output.includes(`EADDRINUSE: address already in use 127.0.0.1:${port}`)) {
      running.delete(core);
      return startCore(options);
    }
    if (ended || Date.now() > deadline) {
      const how = ended ? `It ended with exit code ${await exited}.` : 'It was still running.';
      await core.kill();
      throw new Error(`Core did not become healthy. ${how} ${wrote.output.slice(-4000)}`);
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
  return runRestoreCommandWith(args);
}

/**
 * Runs the `openkit-restore` command of the same compiled build, optionally with an alternate
 * `drizzle/` directory to test restoring backups from an earlier point of the same journals.
 */
export async function runRestoreCommandWith(
  args: readonly string[],
  options?: { readonly drizzleDir?: string }
) {
  const app = await compiledCoreWithDrizzle(true, options?.drizzleDir);
  const entry = join(app, 'dist', 'openkit-restore.js');
  const report = reportOfProcess(entry);
  const child = spawn(process.execPath, [entry, ...args], {
    cwd: app,
    env: {
      PATH: process.env.PATH,
      TMPDIR: tmpdir(),
      HOME: tmpdir(),
      ...reportEnvironment(report, undefined),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk) => {
      output += String(chunk);
    });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (report) report.state = signal === null ? 'ended' : 'cut';
      resolve(code);
    });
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

/**
 * Starts a current-shape server deployment (`config/boot.jsonc` + shipped SQLite defaults) on an
 * empty Data Root, and reads the setup Token that Core wrote for its operator.
 */
export async function startEmptyDeployment(_signup = false) {
  const dataRoot = join(await fixtureRoot(), 'data');
  await mergeBootConfig(dataRoot, { mode: 'server' });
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
 * Prepares one stopped current-shape Server-mode deployment with an administrator, a Workspace
 * owner, one member and one outsider.
 *
 * Everything goes through Boot (`config/boot.jsonc`), shipped SQLite defaults, public bootstrap,
 * public standing configuration (`config.read` / `config.apply`), and public Web entry operations.
 */
export async function seedTeam() {
  const { core, setupToken } = await startEmptyDeployment();
  const setup = ok(await setUpAdministrator(core, setupToken));
  await enableTestWebOrigin(
    core,
    { authorization: `Bearer ${setup.token}` },
    { signup: true, requireShippedDefaults: true }
  );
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

const isMissingEntry = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';

/** Read a process leader's parent and start time, not its executable name. */
function ownedStart(pid: number, parent: number): string {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid)
    throw new Error('Invalid Core process ID.');
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  // After the final ')' of comm, field 3 is state, field 4 is ppid and field 22 is starttime.
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const start = fields[19];
  if (Number(fields[1]) !== parent || !start || !/^\d+$/.test(start))
    throw new Error('Lost ownership of a Core process.');
  return start;
}

/** Only a fully stopped parent supplies the next level of subprocesses. */
function confirmStopped(pid: number, deadline: number): number[] {
  const tasks = `/proc/${pid}/task`;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  while (performance.now() < deadline) {
    const ids = readdirSync(tasks).sort();
    try {
      if (
        ids.length &&
        ids.every((id) => {
          const status = readFileSync(join(tasks, id, 'status'), 'utf8');
          return (
            /^State:\s+T\b/m.test(status) && Number(/^Tgid:\s+(\d+)/m.exec(status)?.[1]) === pid
          );
        }) &&
        ids.join() === readdirSync(tasks).sort().join()
      ) {
        return ids.flatMap((id) => {
          const children = readFileSync(join(tasks, id, 'children'), 'utf8').trim();
          return children ? children.split(/\s+/).map(Number) : [];
        });
      }
    } catch (error) {
      // A thread may have exited during acknowledgement. Recheck membership before any file read.
      if (!isMissingEntry(error)) throw error;
    }
    Atomics.wait(pause, 0, 0, 1);
  }
  throw new Error('Core did not stop all threads within two seconds.');
}

function resumeAll(resumes: (() => void)[]) {
  const errors: unknown[] = [];
  for (const resume of resumes.reverse()) {
    try {
      resume();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length)
    throw new AggregateError(errors, 'Could not resume the entire Core process tree.');
}

/**
 * Take one strict view of a private fixture whose only writer is this Core. The synchronous section
 * cannot interleave with another capture, fixture writes or teardown. Resume before any assertion.
 */
export function snapshotDataRoot(core: Core) {
  const child = liveChildren.get(core);
  if (
    process.platform !== 'linux' ||
    !child?.pid ||
    child.exitCode !== null ||
    child.signalCode !== null
  )
    throw new Error('A Data Root snapshot requires its live Linux Core child.');
  if (
    startedWith.get(core)?.dataRoot !== core.dataRoot ||
    realpathSync(core.dataRoot) !== core.dataRoot ||
    [...running].some((other) => other !== core && other.dataRoot === core.dataRoot)
  )
    throw new Error('A Data Root snapshot requires one private physical root.');
  const directories = [core.dataRoot];
  const files: { path: string; bytes: Buffer }[] = [];
  if (
    readlinkSync('/proc/self') !== String(process.pid) ||
    !['catatonit', 'docker-init', 'tini'].includes(readFileSync('/proc/1/comm', 'utf8').trim())
  )
    throw new Error('A Data Root snapshot requires the isolated test PID namespace.');
  const deadline = performance.now() + 2_000;
  const pending = [{ pid: child.pid, parent: process.pid }];
  const resumes: (() => void)[] = [];
  try {
    // Keep each parent stopped until its descendants resume. It cannot fork or reap them in between.
    for (const { pid, parent } of pending) {
      const start = ownedStart(pid, parent);
      const signal = (name: 'SIGSTOP' | 'SIGCONT') => {
        if (ownedStart(pid, parent) !== start) throw new Error('Core process identity changed.');
        if (pid === child.pid) {
          if (!child.kill(name)) throw new Error(`Core did not receive ${name}.`);
        } else process.kill(pid, name);
      };
      signal('SIGSTOP');
      resumes.push(() => signal('SIGCONT'));
      const children = confirmStopped(pid, deadline);
      if (ownedStart(pid, parent) !== start)
        throw new Error('Stopped Core process identity changed.');
      for (const next of children) pending.push({ pid: next, parent: pid });
    }
    for (const dir of directories) {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) directories.push(path);
        else if (entry.isFile()) files.push({ path, bytes: readFileSync(path) });
        else throw new Error(`Unexpected Data Root entry: ${path}`);
      }
    }
    return { directories, files };
  } finally {
    resumeAll(resumes);
  }
}

/** One entry observed while walking a Data Root that a running Core may still change. */
export interface LiveTreeEntry {
  readonly path: string;
  readonly name: string;
  readonly kind: 'file' | 'directory';
}

/**
 * Walks a directory tree while Core is running. Subdirectories that disappear mid-walk (for example
 * backup or export staging folders) count as empty; a missing root or any non-ENOENT error fails.
 * A file that Core moves during the walk can be missed, so a case that proves "no copy is left"
 * must walk when Core has finished the operation.
 */
export async function walkLiveTree(
  root: string,
  listDir: (directory: string) => Promise<Dirent[]> = (directory) =>
    readdir(directory, { withFileTypes: true })
): Promise<LiveTreeEntry[]> {
  const found: LiveTreeEntry[] = [];
  const pending = [root];
  while (pending.length > 0) {
    const directory = pending.shift()!;
    let entries: Dirent[];
    try {
      entries = await listDir(directory);
    } catch (error) {
      if (directory !== root && isMissingEntry(error)) continue;
      throw error;
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        found.push({ path, name: entry.name, kind: 'directory' });
        pending.push(path);
      } else if (entry.isFile()) {
        found.push({ path, name: entry.name, kind: 'file' });
      }
    }
  }
  return found;
}

/** Reads a file observed during a live-tree walk, returning null only when it vanished (ENOENT). */
export async function readLiveFile(path: string): Promise<Buffer | null>;
export async function readLiveFile(path: string, encoding: BufferEncoding): Promise<string | null>;
export async function readLiveFile(
  path: string,
  encoding?: BufferEncoding
): Promise<Buffer | string | null> {
  try {
    return encoding === undefined ? await readFile(path) : await readFile(path, encoding);
  } catch (error) {
    if (isMissingEntry(error)) return null;
    throw error;
  }
}
