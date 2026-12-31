import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { type ClientHttp2Session, connect } from 'node:http2';
import { createConnection, createServer } from 'node:net';
import { dirname, join } from 'node:path';
import {
  type WorkerEnvironmentConfiguration,
  WorkerEnvironmentConfigurationSchema,
} from '@openkit/app-api-schemas';
import { WorkerCredentialBindingsSchema } from '@openkit/config-schema/worker-credentials';
import { allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import {
  canonicalNativeEnvironment,
  encodeHostTransferPath,
  HARNESS_DEFAULT_MAX_ACTIVE_TURNS,
  HarnessCommandBodySchemas,
  HarnessCommandEnvelopeReaderSchema,
  type HostDesiredObject,
  HostDesiredSetSchema,
  type HostObjectStatus,
  isHarnessResultBodyValid,
  NANOHOST_OBJECT_BYTE_PATHS,
  NANOHOST_OBJECT_EXCHANGE_PATH,
} from '@openkit/worker-protocol';
import { z } from 'zod';
import transportRevision from '../hosts/nanohost-transport-revision.json' with { type: 'json' };
import {
  applyStandingConfig,
  type Core,
  type CoreStart,
  copyRoot,
  endsWhenItsCaseEnds,
  mergeBootConfig,
  neverInReplies,
  ok,
  type Person,
  partOfSetup,
  readStandingConfig,
  seedTeam,
  startCore,
} from './core-process.js';
import { reserveHostPort } from './host-port.js';
import { configureModelProvider, type ModelProvider } from './model-provider-stub.js';
import { placeVaultKey } from './stored-credentials.js';

/** The shipped agent whose Workers the stand-in Host runs. */
export const WORKER_AGENT = 'agent_codex_host';
const TRANSPORT_REVISION = String(transportRevision);
const IMAGE_DIGEST = `sha256:${'d'.repeat(64)}`;
/** The identity of the build that Core names when it starts as an identified build. */
const RELEASE = { sourceCommit: '0'.repeat(40), releaseTag: null };
/** What the Worker software in the image can do. */
const LIVE_REPORT = {
  contract: 'openkit-worker-v2',
  adapters: [
    { kind: 'codex', nativeVersion: '0.180.0', features: ['turn.steer'] },
    { kind: 'pi', nativeVersion: '1.11.0', features: ['turn.steer'] },
  ],
};

/** The path under which the Host names the changed files of a Worker. */
export const CHANGED_FILE = 'settings/deploy.env';

const hex = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const sha256 = (bytes: string | Buffer) => `sha256:${hex(bytes)}`;

type Json = Readonly<Record<string, unknown>>;

/** One reply of Core to the Host or to the Worker. */
export interface HostReply {
  readonly status: number;
  readonly text: string;
}

/** How a Worker says that its Turn ended. */
export const COMPLETED = { status: 'completed', stopReason: 'completed' };
export const CANCELLED = { status: 'cancelled', stopReason: 'aborted' };

/** The Sandbox in which a Worker runs, as Core asked the Host to open it. */
export interface WorkerPlace {
  // biome-ignore lint/suspicious/noExplicitAny: The wire schema checked the object.
  readonly spec: any;
  /** The files that Core sent into the Sandbox, by their slot and path. */
  readonly files: ReadonlyMap<string, Buffer>;
  /** What the Worker reads now in each secret file, by the path in its Sandbox. */
  readonly secretFiles: ReadonlyMap<string, string>;
  /** The command that opened the session of the Harness. */
  // biome-ignore lint/suspicious/noExplicitAny: Each case reads the fields of its own command.
  readonly session: any;
}

/**
 * Tells whether a Create names itself as the Host requires (`run_sandbox_create_inner`): the request
 * holds its own identities, says the same as the object around it, and is named by its whole digest.
 */
// biome-ignore lint/suspicious/noExplicitAny: The wire schema checked the object.
function isAgreedCreate(spec: any): boolean {
  const input = spec.createInput;
  const { backendSessionId, leaseId, packageSnapshotId } = input;
  const { incarnationId, sandboxId, imageDigest, policyIntent, storage } = spec;
  const { credentialBindings } = input;
  if (credentialBindings) WorkerCredentialBindingsSchema.parse(credentialBindings);
  const stated = {
    ...{ backendSessionId: spec.backendSessionId, leaseId: spec.leaseId },
    ...{ packageSnapshotId: spec.packageSnapshotId, incarnationId, sandboxId, imageDigest },
    ...{ policyIntent, storage },
    ...(credentialBindings ? { credentialBindings } : {}),
  };
  return (
    sha256CanonicalJson(input) === sha256CanonicalJson(stated) &&
    spec.createRequestId ===
      sha256CanonicalJson({
        ...{ backendSessionId, leaseId, packageSnapshotId },
        ...{ input, operation: 'sandbox.create' },
      })
  );
}

/** Tells whether the Host and the file helper of the Worker image take this request for a file. */
// biome-ignore lint/suspicious/noExplicitAny: The wire schema checked the object.
function isAdmittedExport({ purpose, slot, relativePath, maxByteLength }: any): boolean {
  if (purpose === 'artifact-submission')
    return slot === 'turn-output' && /^[A-Za-z0-9_-]+\/outputs\/.+$/.test(relativePath);
  const capture = /^[A-Za-z0-9_:-]+\/(?:codex|pi|opencode|deepseek)\/capture\/[A-Za-z0-9_:-]+\/.+$/;
  return slot === 'session' && maxByteLength === 256 * 1024 * 1024 && capture.test(relativePath);
}

/** One Turn inside a Sandbox, as the Worker sees it. */
export class WorkerTurn {
  /** The package that tells the Worker what it is, what it has and what it may do. */
  // biome-ignore lint/suspicious/noExplicitAny: The package schema of Core is the owner.
  readonly package: any;
  readonly place: WorkerPlace;
  readonly lineage: Json & {
    readonly launchId: string;
    readonly packageSnapshotId: string;
    readonly requestId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly workspaceId: string;
  };
  /** The complete input that the agent reads. */
  readonly input: string;
  readonly #post: (path: string, body: unknown, headers: Json) => Promise<HostReply>;
  readonly #credentials: Readonly<Record<'control' | 'capability' | 'inference', string>>;
  readonly #events: Json[] = [];
  readonly #items: Json[] = [];
  /** The reports of this Worker in their order, so that a case can send one of them again. */
  // biome-ignore lint/suspicious/noExplicitAny: The wire of Core is the owner of a report.
  readonly sent: { readonly path: string; readonly body: any }[] = [];
  #sequence = 0;

  constructor(
    // biome-ignore lint/suspicious/noExplicitAny: The wire of Core is the owner of the command.
    start: any,
    packaged: Buffer,
    place: WorkerPlace,
    post: (path: string, body: unknown, headers: Json) => Promise<HostReply>
  ) {
    this.package = JSON.parse(packaged.toString('utf8'));
    this.place = place;
    const { snapshotId, scope, extensions } = this.package;
    this.lineage = {
      launchId: scope.launchId,
      packageSnapshotId: snapshotId,
      requestId: scope.requestId,
      threadId: scope.threadId,
      turnId: scope.turnId,
      workspaceId: scope.workspaceId,
    };
    this.input = extensions.openkit.turnInput;
    this.#credentials = {
      control: start.workerControlToken,
      capability: start.capabilityToken,
      inference: start.inferenceToken,
    };
    for (const credential of Object.values(this.#credentials))
      neverInReplies(credential, 'a credential of a Worker');
    this.#post = post;
  }

  /** Reports that the Turn runs. */
  async start(): Promise<void> {
    accepted(
      await this.#send('heartbeat', 'heartbeat', {
        message: null,
        processKeyHash: createHash('sha256').update('stand-in-worker').digest('base64url'),
        status: 'starting',
      })
    );
  }

  /** Leaves one answer of the agent in the transcript, which Core reads after the end. */
  say(text: string): void {
    const item = { type: 'assistant-message', status: 'completed', text };
    this.#items.push({ ...this.#record(this.#items.length + 1), kind: 'item', item });
  }

  /**
   * Reports the end of the Turn and leaves the same end in the transcript.
   *
   * @param lineage The Turn that the report names; a case can name the Turn of another Worker.
   */
  finish(end: Json = COMPLETED, lineage: Json = this.lineage): Promise<HostReply> {
    const data = { evidenceManifestDigests: {}, ...end };
    const type = end.status === 'completed' ? 'turn.completed' : 'turn.failed';
    if (lineage === this.lineage) this.#event(this.#sequence, { type, data });
    return this.#send('final-status', 'final_status', data, lineage);
  }

  /**
   * Reports that the native work processes one input, by the mark that Core put at its end.
   *
   * @param read The bytes that the Worker read, when they are not the ones that Core sent.
   */
  consume(input: string, read = input): Promise<HostReply> {
    const inputDigest = createHash('sha256').update(read).digest('hex');
    const data = { submissionId: input.slice(-64), inputDigest };
    return this.report({ type: 'input.consumed', data });
  }

  /** Reports one event of the running work. Its number counts only when Core took it. */
  async report(event: Json): Promise<HostReply> {
    const record = { ...this.#record(this.#sequence), kind: 'event', event };
    const reply = await this.control('events/append', { lineage: this.lineage, record });
    if (reply.status === 200) {
      // The Worker software leaves the content of an observation out of the transcript.
      if (event.type !== 'observation.content.chunk') this.#events.push(record);
      this.#sequence += 1;
    }
    return reply;
  }

  /** The credential with which this Worker calls tools, as the agent could write it into a file. */
  get capabilityToken(): string {
    return this.#credentials.capability;
  }

  /** Calls one tool of OpenKit, as the agent inside the Sandbox does. The same `id` repeats a call. */
  tool(server: string, name: string, input: Json, id?: string | number) {
    return this.#mcp(server, 'tools/call', { name, arguments: input }, id);
  }

  /** Lists the tools that OpenKit offers to this Worker. */
  tools(server: string) {
    return this.#mcp(server, 'tools/list', {});
  }

  #mcp(server: string, method: string, params: Json, id: string | number = randomUUID()) {
    return this.#post(
      `/capabilities/mcp/${server}`,
      { jsonrpc: '2.0', id, method, params },
      {
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${this.#credentials.capability}`,
      }
    );
  }

  /** Asks a model one question through Core, as the agent inside the Sandbox does. */
  infer(question: string, model = 'core'): Promise<HostReply> {
    return this.#post(
      '/inference/v1/chat/completions',
      { model, stream: true, messages: [{ role: 'user', content: question }] },
      { authorization: `Bearer ${this.#credentials.inference}` }
    );
  }

  /** Asks a model the same through the other wire that a Worker can use. */
  inferResponse(question: string, model = 'core'): Promise<HostReply> {
    return this.#post(
      '/inference/v1/responses',
      { model, stream: true, input: question },
      { authorization: `Bearer ${this.#credentials.inference}` }
    );
  }

  /** The bytes of one file that the Worker leaves in its Sandbox. */
  transcript(path: string): Buffer {
    const lines = path.endsWith('events.jsonl')
      ? this.#events
      : path.endsWith('items.jsonl')
        ? this.#items
        : [];
    return Buffer.from(lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
  }

  #record(sequence: number) {
    return { lineage: this.lineage, schemaVersion: 1, sequence };
  }

  #event(sequence: number, event: Json): Json {
    const record = { ...this.#record(sequence), kind: 'event', event };
    this.#events.push(record);
    return record;
  }

  #send(
    path: string,
    operation: string,
    body: Json,
    lineage: Json = this.lineage
  ): Promise<HostReply> {
    const sequence = lineage === this.lineage ? this.#sequence++ : this.#sequence;
    return this.control(path, { body, lineage, operation, schemaVersion: 2, sequence });
  }

  /** Sends one report as it is, with the credential of this Worker. */
  readonly control = (path: string, body: Json): Promise<HostReply> => {
    this.sent.push({ path, body });
    const authorization = `Bearer ${this.#credentials.control}`;
    return this.#post(`/worker-control/${path}`, body, { authorization });
  };
}

/** Requires that Core accepted one report of the Worker. */
export function accepted({ status, text }: HostReply): void {
  if (status !== 200) throw new Error(`Core refused the Worker: ${status} ${text}`);
}

/** The result of one tool call. A tool reports its own refusal inside an accepted reply. */
export function toolResult(reply: HostReply) {
  accepted(reply);
  const event = reply.text.split('\n').find((line) => line.startsWith('data:'));
  const { error, result } = JSON.parse(event?.slice('data:'.length) ?? reply.text);
  if (error || result.isError) throw new Error(`The tool refused the Worker: ${reply.text}`);
  return result.structuredContent;
}

/** The words of a person in the input of an instruction. Core adds the mark of its submission. */
export function wordsOf(input: string): string {
  const [words, mark, ...rest] = input.split('\n\nOpenKit submission ');
  if (words === undefined || !mark || rest.length > 0)
    throw new Error('This instruction has no mark of its submission.');
  return words;
}

/** One command of Core to the Harness of a Sandbox. */
export interface HarnessCommand {
  readonly harnessInstanceId: string;
  readonly operationId: string;
  readonly sequence: number;
  readonly operation: string;
  // biome-ignore lint/suspicious/noExplicitAny: Each case reads the fields of its own command.
  readonly body: any;
}

/** What the Harness reports about one command. */
export interface HarnessAnswer {
  readonly disposition: 'succeeded' | 'refused' | 'unknown';
  readonly body: Json;
}

/** What the Worker does after Core started its Turn. The ordinary Worker completes at once. */
export type WorkerScript = (turn: WorkerTurn) => Promise<void>;

type LocalArchive = 'present' | 'unreadable' | 'deadline' | 'unknown';

/** Works, answers and ends. */
export const completeTurn: WorkerScript = async (turn) => {
  await turn.start();
  turn.say('The work is done.');
  accepted(await turn.finish());
};

interface HostPlace {
  readonly port: number;
  /** The directory that holds the credential of the Host. */
  readonly slots: string;
}

/**
 * Names one Host in `config/boot.jsonc` of a stopped current-shape Core, as an operator does.
 *
 * @param slots Where the credential is; a copied Data Root keeps the place of its original.
 */
export async function configureHost(
  dataRoot: string,
  slots = join(dirname(dataRoot), 'host-credentials'),
  identityId = 'stand-in-host'
): Promise<HostPlace> {
  const port = await reserveHostPort();
  await mkdir(slots, { recursive: true });
  const slot = (name: string) => ({
    secretPath: join(slots, `${name}.token`),
    companionPath: join(slots, `${name}.meta`),
  });
  await mergeBootConfig(dataRoot, {
    nanohost: {
      bind: { host: '127.0.0.1', port },
      credentialRef: 'nanohost-transport:stand-in',
      credentialSlots: { A: slot('A'), B: slot('B') },
      identityId,
      rendezvousUrl: `http://127.0.0.1:${port}`,
    },
  });
  return { port, slots };
}

/** Enrolls the configured Host; Core writes its credential to the place that `config/boot.jsonc` names. */
export async function enrollHost(
  core: Core,
  administrator: Person,
  lifetimeMs = 86_400_000,
  hostId?: string
): Promise<void> {
  let configuredHostId = hostId;
  if (!configuredHostId) {
    const [
      { BootV1Schema },
      { bootConfigPath, legacyMixedServerConfigPath, parseStrictBootJsonc },
    ] = await Promise.all([import('@openkit/config-schema'), import('../config/boot-config.js')]);
    if (existsSync(legacyMixedServerConfigPath(core.dataRoot))) {
      throw new Error(
        'Refusing to read nanohost.identityId from a root carrying retired config/server.jsonc.'
      );
    }
    const raw = await readFile(bootConfigPath(core.dataRoot), 'utf8');
    const parsed = BootV1Schema.parse(parseStrictBootJsonc(raw, 'config/boot.jsonc'));
    configuredHostId = parsed.nanohost?.identityId ?? 'stand-in-host';
  }
  const expiresAt = new Date(Date.now() + lifetimeMs).toISOString();
  ok(
    await core.call(
      'nanohost.enroll',
      { hostId: configuredHostId, targetSlot: 'A', expiresAt },
      administrator.session
    )
  );
}

/**
 * The outside Host and the Workers in its Sandboxes, over the public Host wire of a running Core.
 *
 * It does what Core asks for: it reports images, opens and removes Sandboxes, carries files and answers the Harness. It never reads Core to decide what to report. The case decides what a Worker does, and when the Host goes away.
 */
export class OutsideHost {
  /** What each new Turn does. */
  worker: WorkerScript = completeTurn;
  /** The Turns that Core started on this Host, in their order. */
  readonly turns: WorkerTurn[] = [];
  /** The bytes of one file that the Sandbox still has; the default is the transcript of the Worker. */
  exported: (path: string, turn: WorkerTurn) => Buffer | null | Promise<Buffer | null> = (
    path,
    turn
  ) => turn.transcript(path);
  /** What the Host reports about the files of the Worker, or the archive of changed files that it sends; `undefined` keeps the ordinary report about what is in its directory. */
  collected: (mode: 'baseline' | 'capture', spec?: Json) => Json | Buffer | undefined = () =>
    undefined;
  /** What Core asked the Host to collect, in the order of its requests. */
  readonly collections: Json[] = [];
  /** The credentials that Core told the Host to look for, in the order of its requests. */
  readonly checks: CollectChecks[] = [];
  /** What happens before the Host asks Core for these credentials; it cannot ask when this fails. */
  beforeChecks: (mode: 'baseline' | 'capture') => Promise<void> = async () => {};
  /** The commands that Core gave to the Harness, in their order. */
  readonly commands: HarnessCommand[] = [];
  /** Whether this command is lost on its way to the Harness, which then asks for the same number again. */
  loses: (command: HarnessCommand) => boolean = () => false;
  /** The commands whose result Core took, by their operation. */
  readonly settled: string[] = [];
  /** An answer in place of the ordinary one, which `ordinary` gives; `undefined` keeps the ordinary one. */
  answer: (
    command: HarnessCommand,
    ordinary: () => HarnessAnswer
  ) => HarnessAnswer | undefined | Promise<HarnessAnswer | undefined> = () => undefined;
  /** What the Host finds when it looks at the Worker image. */
  image: Json = { digest: IMAGE_DIGEST, ...INSPECTED };
  /** Per-reference results for a Host with several images. Null holds just this pull open. */
  readonly imagesByReference = new Map<string, Json | null>();
  /** Optional local archives for digest-only acquisition. Only this peer knows what it found. */
  localArchives?: ReadonlyMap<string, LocalArchive>;
  readonly archiveLookups: { digest: string; outcome: LocalArchive | 'missing' }[] = [];
  readonly imageRequests: {
    id: string;
    operation: 'presence' | 'acquire' | 'inspect';
    digest: string;
    session: string;
  }[] = [];
  readonly inspectedImages: string[] = [];
  presenceFault?: 'unsupported' | 'mismatch';
  get imageSession(): string {
    return JSON.stringify([this.#epoch, this.#generation, this.#receiptStoreId]);
  }
  /** Additional per-digest image inspect answers, when a case prepares an updated image. */
  readonly images = new Map<string, Json>();
  /** Digest returned by `image.acquire` (defaults to `IMAGE_DIGEST`). */
  acquireDigest: string = IMAGE_DIGEST;
  /** Whether the Host answers what Core asks about an image. */
  answersImages = true;
  /** Optional gate allowing tests to hold specific `sandbox.create` requests while other work continues. */
  mayOpenSandbox: (sandboxId: string) => boolean = () => true;
  /** What happens before the Host tells Core about a change. */
  beforeReport: (status: HostObjectStatus) => Promise<void> = async () => {};
  /** The changes in each exchange that Core answered with 503. */
  readonly unstoredExchanges: (readonly HostObjectStatus[])[] = [];
  /** The operation of each Harness result that Core answered with 503. The Harness reports it again. */
  readonly unstoredResults: string[] = [];
  /** Whether the Host tells Core what it has. Otherwise it says nothing, and its connection stays open. */
  reports = true;
  /** When this Host sent its latest new report. */
  reportedAt = 0;
  /** How many images this Host fetched. */
  fetchedImages = 0;
  /** The image questions that this Host left without an answer. */
  openImages = 0;
  /** Whether the Host answers what Core asks about a storage. */
  answersStorage = true;
  /** Whether the Host answers after it removed a storage. Otherwise it removes it, and says nothing. */
  reportsRemovals = true;
  /** How many Sandboxes this Host machine can run at a time. */
  capacity = 1;
  /** What the Worker software in the image says it can do. */
  report: Json = LIVE_REPORT;
  /** Whether the native conversation of a Worker exists as soon as its Turn started, and not only later. */
  conversesAtStart = true;
  /** Whether the Host makes a new Sandbox. Otherwise it refuses before it touches the storage. */
  creates = true;
  /** Whether the Host has room for a new Sandbox. Otherwise the Sandbox waits, or fails when it waited too long. */
  room: 'free' | 'full' | 'full for too long' = 'free';
  /** Whether the Host proves the end of a Sandbox that Core no longer wants. */
  stops = true;
  /** Whether the Host reads the files of a Worker when Core asks for them. Otherwise it gives no answer. */
  reads = true;
  /** Whether the Host answers after it wrote a secret file. Otherwise it writes only a part, and says nothing. */
  provesSecretFiles = true;
  /** How many secret files the Host got without a proof that they stay protected. */
  unprovedSecretFiles = 0;
  /** Whether the Harness of a Sandbox asks Core for its next command. */
  harnessAsks = true;
  /** The release of the Host, as Core reads it at each connection. */
  transportRevision = TRANSPORT_REVISION;
  /** Whether the Host says what it has after it connected. Otherwise Core cannot work with it yet. */
  reportsReady = true;
  /** Whether the next connection can lose its network without a word to Core. */
  canLoseNetwork = false;
  /** Whether a prior-Epoch Sandbox that Core still names keeps the Host's place and storage claimed until Core omits it (T26). */
  holdsPriorEpochClaims = false;
  /** The first want that Core sent for each prior-Epoch Sandbox seen by this Host process. */
  readonly priorEpochFirstWants = new Map<string, HostDesiredObject['want']>();
  /** The `maxSandboxes` value Core offered on the most recent `/session/admit` reply, if any. */
  lastAdmittedMaxSandboxes: number | undefined;
  /** The first thing that Core refused, or the loss of the connection; both end the work of the Host. */
  failure: unknown;

  #place: HostPlace;
  #epoch: string;
  readonly #receiptStoreId: string;
  /** What this Host reported so far, for the message of a case that waits in vain. */
  readonly reported: string[] = [];
  #named: readonly HostDesiredObject[] = [];
  readonly #inventory = new Map<string, HostObjectStatus>();
  readonly #sandboxes = new Map<string, Sandbox>();
  readonly #volumes = new Map<string, Volume>();
  /** The attachment that a storage had when this Host removed it. Its name is never used again. */
  readonly #purged = new Map<string, number>();
  readonly #answered = new Set<string>();
  /** The Sandboxes that this process of the Host never began to make. */
  readonly #waiting = new Set<string>();
  /** The Sandboxes that Core named to this process as its own. */
  readonly #ofThisProcess = new Set<string>();
  /** Waiting Sandboxes that Core left out once. The Host never makes them, also when Core names them again. */
  readonly #revoked = new Set<string>();
  /** Orders to end a Sandbox that this process still has to carry out, also when Core does not repeat them. */
  readonly #openStops = new Map<string, HostDesiredObject>();
  /** Every order to end a Sandbox that Core sent, in each answer that carried it. */
  readonly stopOrders: { readonly id: string; readonly deleteRequestId: string }[] = [];
  /** Every file that Core gave to any Sandbox, also one whose Turn never started. */
  readonly given: { readonly path: string; readonly bytes: Buffer }[] = [];
  readonly #unanswered = new Set<string>();
  /** Whether this process of the Host took the image into its own store, which starts empty. */
  #hasImage = false;
  #client: ClientHttp2Session | undefined;
  #generation = 0;
  #readiness = 0;
  #sequence = 0;
  #latestReport = '';
  #applied = 0;
  #loop: Promise<void> | undefined;
  #cutLine: (() => void) | undefined;
  #closeRelay: (() => void) | undefined;
  #stopped = false;
  readonly #isOpen = (): boolean =>
    this.#client !== undefined || this.#loop !== undefined || this.#closeRelay !== undefined;
  readonly #closeForCase = (): Promise<void> => this.disconnect();

  /** @param like The Host whose state this one continues, when the case copied the Data Root that knows it. */
  constructor(place: HostPlace, like?: OutsideHost) {
    this.#place = place;
    this.#epoch = like ? like.#epoch : allocateEntityId('hepoch');
    this.#receiptStoreId = like ? like.#receiptStoreId : hex(randomUUID());
    if (!like) return;
    this.#hasImage = like.#hasImage;
    this.#readiness = like.#readiness;
    for (const [id, status] of like.#inventory) this.#inventory.set(id, status);
    for (const [id, sandbox] of like.#sandboxes)
      this.#sandboxes.set(id, {
        ...sandbox,
        harness: undefined,
        files: new Map(sandbox.files),
        secretFiles: new Map(sandbox.secretFiles),
        secretReceipts: new Map(sandbox.secretReceipts),
        turnsByLaunchId: new Map(sandbox.turnsByLaunchId),
        harnesses: new Map(
          [...sandbox.harnesses].map(([harnessInstanceId, state]) => [
            harnessInstanceId,
            {
              ...state,
              busy: Boolean(state.unsettled),
              task: undefined,
            },
          ])
        ),
      });
    for (const [storageRef, { worktrees, conversations, targets, attached }] of like.#volumes)
      this.#volumes.set(storageRef, {
        worktrees: new Map(
          [...worktrees].map(([path, tree]) => [
            path,
            {
              ...tree,
              ...(tree.retention ? { retention: { ...tree.retention } } : {}),
              ...(tree.collectAnswers ? { collectAnswers: new Map(tree.collectAnswers) } : {}),
            },
          ])
        ),
        conversations: new Map(conversations),
        targets: new Map(targets),
        attached: attached && { ...attached },
      });
    for (const [storageRef, generation] of like.#purged) this.#purged.set(storageRef, generation);
  }

  /** Calls the port of Core where the other Host calls it. It keeps its own credential. */
  moveTo(other: OutsideHost): void {
    this.#place = { ...this.#place, port: other.#place.port };
  }

  /** One more connection of the same process, which connects again before Core sees that the earlier one is closed. */
  secondConnection(): OutsideHost {
    return new OutsideHost(this.#place, this);
  }

  /** Another process with the credential and the state directory of this Host, as when somebody starts it twice. */
  another(): OutsideHost {
    const other = new OutsideHost(this.#place, this);
    other.#endProcess();
    return other;
  }

  /** Connects to Core, reports ready and works until the case disconnects it. */
  async connect(): Promise<void> {
    endsWhenItsCaseEnds('outside host', this.#isOpen, this.#closeForCase);
    const client = await this.#reach();
    this.#client = client;
    const secret = (await readFile(join(this.#place.slots, 'A.token'), 'utf8')).trim();
    neverInReplies(secret, 'the credential of the Host');
    const admitted = await this.#post(
      '/api/nanohost/transport/session/admit',
      {},
      {
        authorization: `Bearer ${secret}`,
        'x-openkit-nanohost-transport-revision': this.transportRevision,
      }
    );
    if (admitted.status !== 200) {
      await this.disconnect();
      throw new Error(`Core did not admit the Host: ${admitted.status} ${admitted.text}`);
    }
    const admittedBody = JSON.parse(admitted.text) as {
      readonly connectionGeneration: number;
      readonly maxSandboxes?: number;
    };
    this.#generation = admittedBody.connectionGeneration;
    this.lastAdmittedMaxSandboxes = admittedBody.maxSandboxes;
    if (!this.reportsReady) return;
    this.#readiness += 1;
    const live = [...this.#sandboxes.values()].map(({ sandboxId }) => sandboxId);
    const effectiveSlots =
      typeof admittedBody.maxSandboxes === 'number' && admittedBody.maxSandboxes >= 1
        ? Math.min(admittedBody.maxSandboxes, this.capacity)
        : this.capacity;
    const ready = await this.#post('/api/nanohost/transport/session/readiness', {
      physicalEpoch: this.#epoch,
      receiptStoreId: this.#receiptStoreId,
      predecessorFenced: true,
      ready: true,
      slotCount: effectiveSlots,
      machineMaxSandboxes: this.capacity,
      freshEmpty: live.length === 0,
      hostSequence: this.#readiness,
      liveSandboxes: live,
      liveMounts: [],
    });
    if (ready.status !== 204) {
      await this.disconnect();
      throw new Error(`Core did not accept the Host: ${ready.status} ${ready.text}`);
    }
    this.#stopped = false;
    this.failure = undefined;
    this.#loop = this.#work().catch((error) => {
      if (!this.#stopped) this.failure = error;
    });
  }

  /** Core opens the port of its Host a moment after it answers people, so the Host tries again. */
  async #reach(): Promise<ClientHttp2Session> {
    const deadline = Date.now() + 10_000;
    const port = this.canLoseNetwork ? await this.#breakableLine() : this.#place.port;
    for (;;) {
      const client = connect(`http://127.0.0.1:${port}`);
      client.on('error', () => {});
      try {
        await once(client, 'connect');
        return client;
      } catch (error) {
        client.destroy();
        if (Date.now() > deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }

  /** Puts a line between the Host and Core that can go silent while Core still counts it as open. */
  async #breakableLine(): Promise<number> {
    let cut = false;
    const relay = createServer((near) => {
      const far = createConnection(this.#place.port, '127.0.0.1');
      const endFar = () => cut || far.destroy();
      near.on('data', (bytes) => cut || far.write(bytes)).on('error', () => {});
      far.on('data', (bytes) => cut || near.write(bytes)).on('error', () => {});
      near.once('close', endFar);
      far.once('close', () => near.destroy());
    });
    relay.unref();
    await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve));
    let closed = false;
    const closeServer = () => {
      if (closed) return;
      closed = true;
      relay.close();
    };
    this.#cutLine = () => {
      cut = true;
      closeServer();
    };
    this.#closeRelay = closeServer;
    return (relay.address() as { port: number }).port;
  }

  /** Loses the network under the connection. The Host gives it up, and Core hears nothing of that. */
  async loseNetwork(): Promise<void> {
    const cutLine = this.#cutLine;
    if (!cutLine) throw new Error('This connection cannot lose its network.');
    this.#cutLine = undefined;
    cutLine();
    this.canLoseNetwork = false;
    await this.disconnect();
  }

  /** Ends the connection, as a network fault or the end of the Host does. */
  async disconnect(): Promise<void> {
    this.#stopped = true;
    const client = this.#client;
    this.#client = undefined;
    client?.destroy();
    const loop = this.#loop;
    this.#loop = undefined;
    await loop;
    const closeRelay = this.#closeRelay;
    this.#closeRelay = undefined;
    this.#cutLine = undefined;
    closeRelay?.();
  }

  /** Starts the process of the Host again after a crash. Its Sandboxes ended, and its volumes stay. */
  async restart(): Promise<void> {
    await this.disconnect();
    this.#endProcess();
    await this.connect();
  }

  /** Forgets what only the process of the Host knew. The next one has its own Epoch. */
  #endProcess(): void {
    this.#epoch = allocateEntityId('hepoch');
    this.#hasImage = false;
    this.#applied = 0;
    this.#named = [];
    this.priorEpochFirstWants.clear();
    this.#sandboxes.clear();
    for (const volume of this.#volumes.values()) if (volume.attached) volume.attached.by = null;
    this.#inventory.clear();
    this.#answered.clear();
    this.#waiting.clear();
    this.#ofThisProcess.clear();
    this.#revoked.clear();
    this.#openStops.clear();
  }

  /** Every desired object that Core named in its latest exchange with this Host. */
  get desiredObjects(): readonly HostDesiredObject[] {
    return this.#named;
  }

  /** Seeds a prior-Epoch Sandbox as still present in this Host's inventory (as on an rc.6/rc.7 Host before upgrade). */
  rememberPriorEpochSandbox(id: string): void {
    this.#inventory.set(id, {
      id,
      kind: 'sandbox',
      phase: 'unknown',
      attempt: 1,
      what: 'prior_epoch_absence_unproved',
      inspection: 'epoch_replacement_required',
    } as HostObjectStatus);
  }

  async #work(): Promise<void> {
    while (!this.#stopped) {
      if (!this.reports) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        continue;
      }
      const named = await this.#exchange();
      const isNamed = (id: string) => this.#named.some((object) => object.id === id);
      const earlier = [...this.#openStops.values()].filter(({ id }) => !isNamed(id));
      for (const object of [...named, ...earlier]) {
        const { kind, spec } = object;
        const isCapture =
          kind === 'transfer' && spec.operation === 'collect' && spec.mode === 'capture';
        if (isCapture && !this.reads) continue;
        if (kind === 'sandbox' && (await this.#waits(object))) continue;
        if (
          kind === 'sandbox' &&
          object.want === 'run' &&
          !this.#sandboxes.has(object.id) &&
          !this.mayOpenSandbox(object.id)
        ) {
          continue;
        }
        if (
          kind === 'image' &&
          object.want === 'run' &&
          (!this.answersImages ||
            (object.spec.operation === 'acquire' &&
              this.imagesByReference.get(object.spec.imageReference) === null))
        ) {
          this.openImages += 1;
          continue;
        }
        if (kind === 'storage' && object.want === 'run' && !this.answersStorage) {
          this.#unanswered.add(object.id);
          continue;
        }
        if (kind === 'storage' && object.want === 'run' && !this.reportsRemovals) {
          if (spec.operation === 'purge') this.#storage(spec);
          this.#unanswered.add(object.id);
          continue;
        }
        const key = `${object.id}\u0000${object.want}\u0000${this.#sandboxes.has(object.id)}`;
        if (this.#answered.has(key) || (object.want === 'absent' && !this.stops)) continue;
        this.#answered.add(key);
        if (kind === 'sandbox') this.#openStops.delete(object.id);
        await this.#answer(object);
      }
      if (this.harnessAsks)
        for (const sandbox of this.#sandboxes.values()) await this.#attend(sandbox);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  async #request(path: string, body: string | Buffer, headers: Readonly<Record<string, string>>) {
    const stream = this.#client!.request({
      ':method': 'POST',
      ':path': path,
      'content-type': 'application/json',
      ...headers,
    });
    const response = new Promise<number>((resolve, reject) => {
      stream.once('response', (head) => resolve(Number(head[':status'])));
      stream.once('error', reject);
      stream.once('close', () => reject(new Error(`Core closed ${path} without a reply.`)));
    });
    stream.end(body);
    const status = await response;
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    return { status, bytes: Buffer.concat(chunks) };
  }

  #post(
    path: string,
    body: unknown,
    headers: Readonly<Record<string, string>> = {}
  ): Promise<HostReply> {
    return this.forward(path, JSON.stringify(body), headers);
  }

  /** Carries one request to Core and its answer back, as the bridge of a Sandbox does. */
  async forward(
    path: string,
    body: string,
    headers: Readonly<Record<string, string>>
  ): Promise<HostReply> {
    const { status, bytes } = await this.#request(path, body, headers);
    return { status, text: bytes.toString('utf8') };
  }

  /** Sends the latest report once more, with the same bytes. */
  reportAgain(): Promise<HostReply> {
    return this.forward(NANOHOST_OBJECT_EXCHANGE_PATH, this.#latestReport, {});
  }

  /** Sends the complete inventory of the Host and returns what Core wants from it. */
  async #exchange(...updates: HostObjectStatus[]): Promise<readonly HostDesiredObject[]> {
    for (const update of updates) {
      this.#inventory.set(update.id, update);
      this.reported.push(`${update.kind} ${update.phase}`);
      await this.beforeReport(update);
    }
    this.#sequence += 1;
    this.#latestReport = JSON.stringify({
      schemaVersion: 1,
      session: {
        physicalEpoch: this.#epoch,
        connectionGeneration: this.#generation,
        receiptStoreId: this.#receiptStoreId,
      },
      seq: this.#sequence,
      appliedRevision: this.#applied,
      health: { status: 'healthy', ownerReviewLagMs: 0 },
      objects: [...this.#inventory.values()],
    });
    this.reportedAt = performance.now();
    const { status, text } = await this.reportAgain();
    // Core could not say that it stored this in time. The next exchange carries the full inventory
    // again, and the Host goes on with what Core wanted before.
    if (status === 503) {
      this.unstoredExchanges.push(updates);
      await new Promise((resolve) => setTimeout(resolve, 500));
      return this.#named.filter((object) => !this.#statusWithoutWork(object));
    }
    if (status !== 200) throw new Error(`Core refused the inventory: ${status} ${text}`);
    const wanted = HostDesiredSetSchema.parse(JSON.parse(text));
    this.#applied = wanted.revision;
    this.#named = wanted.objects;
    const named = new Set(
      wanted.objects.filter(({ want }) => want !== 'forget').map(({ id }) => id)
    );
    const forgotten = new Set(
      wanted.objects.filter(({ want }) => want === 'forget').map(({ id }) => id)
    );
    for (const [id, { kind }] of [...this.#inventory]) {
      if (named.has(id)) continue;
      // To leave a Sandbox out ends nothing that runs. It only takes away the start of one that waits.
      const isKept = kind === 'sandbox' && !forgotten.has(id) && this.#ofThisProcess.has(id);
      if (!isKept) this.#inventory.delete(id);
      else if (!this.#sandboxes.has(id)) this.#revoked.add(id);
    }
    for (const object of wanted.objects) {
      const { id, kind, want, spec } = object;
      if (kind === 'sandbox' && spec.originPhysicalEpoch === this.#epoch) {
        this.#ofThisProcess.add(id);
        if (want === 'absent') {
          this.stopOrders.push({ id, deleteRequestId: spec.deleteRequestId });
          if (this.#sandboxes.has(id)) this.#openStops.set(id, object);
        }
      }
      if (
        kind === 'sandbox' &&
        spec.originPhysicalEpoch !== this.#epoch &&
        !this.priorEpochFirstWants.has(id)
      ) {
        this.priorEpochFirstWants.set(id, want);
      }
      if (want === 'forget' || this.#inventory.has(id)) continue;
      const known = this.#statusWithoutWork(object);
      if (known) this.#inventory.set(id, known);
      else if (want === 'run')
        this.#inventory.set(id, { id, kind, phase: 'queued', waitsFor: [] } as HostObjectStatus);
    }
    return wanted.objects.filter((object) => !this.#statusWithoutWork(object));
  }

  async #answer(object: HostDesiredObject): Promise<void> {
    if (object.want === 'forget') return;
    const done = (result: Json) =>
      this.#exchange({
        id: object.id,
        kind: object.kind,
        phase: 'succeeded',
        attempt: 1,
        result: { requestId: object.id, ...result },
      } as HostObjectStatus);
    if (object.kind === 'image') {
      const { spec, id } = object;
      if (spec.operation !== 'build') {
        this.imageRequests.push({
          id,
          operation: spec.operation,
          digest: spec.operation === 'acquire' ? spec.imageReference : spec.imageDigest,
          session: this.imageSession,
        });
      }
      if (spec.operation === 'presence') {
        const digest = spec.imageDigest;
        const outcome = this.localArchives
          ? (this.localArchives.get(digest) ?? 'absent')
          : 'present';
        if (this.presenceFault === 'unsupported')
          return this.#fail(object, 'unsupported operation');
        if (outcome === 'deadline') return this.#fail(object, 'deadline_exceeded_before_start');
        if (outcome === 'unknown') {
          await this.#exchange({
            id,
            kind: 'image',
            phase: 'unknown',
            attempt: 1,
            what: 'archive check incomplete',
            inspection: 'inspect_local_image_store',
          });
          return;
        }
        await this.#exchange({
          id,
          kind: 'image',
          phase: 'succeeded',
          attempt: 1,
          result: {
            digest: this.presenceFault === 'mismatch' ? `sha256:${'e'.repeat(64)}` : digest,
            presence: outcome,
          },
        });
        return;
      }
      if (object.spec.operation === 'inspect') {
        if (!this.#hasImage) return this.#fail(object, 'private Docker inspection failed');
        this.#hasImage = true;
        await done(this.images.get(object.spec.imageDigest) ?? this.image);
        this.inspectedImages.push(id);
      } else {
        if (
          this.localArchives &&
          object.spec.operation === 'acquire' &&
          /^sha256:[0-9a-f]{64}$/.test(object.spec.imageReference)
        ) {
          const digest = object.spec.imageReference;
          const outcome = this.localArchives.get(digest) ?? 'missing';
          this.archiveLookups.push({ digest, outcome });
          if (outcome === 'missing' || outcome === 'unreadable')
            return this.#fail(object, 'image.acquire import failed');
          if (outcome === 'deadline') return this.#fail(object, 'image.acquire deadline exceeded');
          if (outcome === 'unknown') {
            await this.#exchange({
              id: object.id,
              kind: 'image',
              phase: 'unknown',
              attempt: 1,
              what: 'image.acquire import failed after backend contact',
              inspection: 'inspect_local_image_store',
            });
            return;
          }
        }
        this.#hasImage = true;
        this.fetchedImages += 1;
        const acquiredDigest =
          object.spec.operation === 'acquire' &&
          /^sha256:[0-9a-f]{64}$/.test(object.spec.imageReference)
            ? object.spec.imageReference
            : this.acquireDigest;
        const image =
          object.spec.operation === 'acquire'
            ? this.imagesByReference.get(object.spec.imageReference)
            : undefined;
        await done({ digest: image?.digest ?? acquiredDigest });
      }
    } else if (object.kind === 'sandbox') {
      if (object.want === 'absent') await this.#remove(object.id, object.spec);
      else await this.#open(object.id, object.spec);
    } else if (object.kind === 'transfer') {
      const result = await this.#transfer(object.id, object.spec);
      if (result === 'no answer') return;
      if (result) await done(result);
      else await this.#fail(object);
    } else await done(this.#storage(object.spec));
  }

  /** How many questions about a storage this Host left without an answer. */
  get openStorage(): number {
    return this.#unanswered.size;
  }

  /** How many Sandboxes wait for room now. */
  get waiting(): number {
    return this.#waiting.size;
  }

  /** Handles a Sandbox for which there is no room, and says whether this was all that there is to do. */
  async #waits({ id, want }: HostDesiredObject): Promise<boolean> {
    const blockedByPriorEpoch =
      this.holdsPriorEpochClaims &&
      this.#named.some(
        (entry) =>
          entry.kind === 'sandbox' &&
          entry.want !== 'forget' &&
          entry.spec.originPhysicalEpoch !== this.#epoch
      );
    if (
      want === 'run' &&
      !this.#sandboxes.has(id) &&
      (this.room !== 'free' || blockedByPriorEpoch || this.#revoked.has(id))
    ) {
      this.#waiting.add(id);
      if (this.room === 'full for too long' && this.#inventory.get(id)?.phase !== 'failed')
        await this.#fail({ id, kind: 'sandbox' }, 'deadline_exceeded_before_start');
      return true;
    }
    if (want !== 'absent') this.#waiting.delete(id);
    if (!this.#waiting.has(id)) return false;
    if (want === 'absent' && this.#inventory.get(id)?.phase !== 'absent')
      await this.#exchange({
        ...{ id, kind: 'sandbox', phase: 'absent' },
        proof: { kind: 'never_started' },
      } as HostObjectStatus);
    return true;
  }

  /** What this process reports about an object for which it does nothing, or null when it has to work. */
  #statusWithoutWork({ id, kind, want, spec }: HostDesiredObject): HostObjectStatus | null {
    // This process has no proof for a Sandbox of an earlier one. Core decides from the new Epoch.
    if (kind === 'sandbox' && spec.originPhysicalEpoch !== this.#epoch)
      return {
        ...{ id, kind, phase: 'unknown', attempt: 1 },
        ...{ what: 'prior_epoch_absence_unproved', inspection: 'epoch_replacement_required' },
      };
    if (kind !== 'sandbox' && want === 'absent')
      return { id, kind, phase: 'absent', proof: { kind: 'never_started' } };
    return null;
  }

  /** Reports for good that one request brought nothing, now or when the connection is there again. */
  async #fail(
    { id, kind }: Pick<HostDesiredObject, 'id' | 'kind'>,
    cause = 'transfer.collect checks rejected'
  ): Promise<void> {
    const status = {
      ...{ id, kind, phase: 'failed', attempt: 1 },
      ...{ cause, residue: 'none' },
    } as HostObjectStatus;
    this.#inventory.set(id, status);
    await this.#exchange(status);
  }

  // biome-ignore lint/suspicious/noExplicitAny: The wire schema checked the object.
  async #open(id: string, spec: any): Promise<void> {
    const known = this.#sandboxes.get(id);
    if (known) {
      known.bindings = {
        'x-openkit-integration-binding': spec.sandboxIntegrationBindingRef,
        'x-openkit-sandbox-binding': spec.sandboxBindingRef,
      };
      await this.#exchange({
        id,
        kind: 'sandbox',
        phase: 'running',
        attempt: 1,
        facts: { ...known.facts, bridgeOpen: true },
      } as HostObjectStatus);
      return;
    }
    if (!this.creates || !isAgreedCreate(spec))
      return this.#fail({ id, kind: 'sandbox' }, 'effect_failed');
    const { storageRef } = spec.storage;
    const volume = this.#volumes.get(storageRef) ?? {
      ...{ worktrees: new Map(), conversations: new Map(), targets: new Map(), attached: null },
    };
    this.#volumes.set(storageRef, volume);
    volume.attached = { ...spec.storage, by: spec.incarnationId };
    // The storage keeps each directory that a former image used, and the proof names them all.
    for (const { target, volumeRef } of spec.storage.targets) volume.targets.set(target, volumeRef);
    const targets = [...volume.targets]
      .map(([target, volumeRef]) => ({ target, volumeRef, initialized: true }))
      .sort((left, right) => (left.target < right.target ? -1 : 1));
    const facts = {
      requestId: spec.createRequestId,
      state: 'created',
      outcomeDigest: `sha256:${sha256CanonicalJson({
        sandboxId: spec.sandboxId,
        state: 'created',
        storage: { ...spec.storage, targets },
      })}`,
    };
    this.#sandboxes.set(id, {
      sandboxId: spec.sandboxId,
      spec,
      facts,
      files: new Map(),
      secretFiles: new Map(),
      secretReceipts: new Map(),
      turnsByLaunchId: new Map(),
      harnesses: new Map(),
    });
    await this.#exchange({
      id,
      kind: 'sandbox',
      phase: 'attempting',
      attempt: 1,
      step: 'bridge.open',
      startedAtMs: 0,
      deadlineMs: 0,
      facts,
    } as HostObjectStatus);
  }

  // biome-ignore lint/suspicious/noExplicitAny: The wire schema checked the object.
  async #remove(id: string, spec: any): Promise<void> {
    this.#sandboxes.delete(id);
    const volume = this.#volumes.get(spec.storage?.storageRef);
    if (volume?.attached?.by === spec.incarnationId) volume!.attached!.by = null;
    const base = { id, kind: 'sandbox' };
    await this.#exchange({
      ...base,
      phase: 'releasing',
      attempt: 1,
      step: 'bridge.close',
      startedAtMs: 0,
      deadlineMs: 0,
    } as HostObjectStatus);
    await this.#exchange({
      ...base,
      phase: 'absent',
      proof: {
        kind: 'exact_stop',
        incarnationId: spec.incarnationId,
        sandboxId: spec.sandboxId,
        originPhysicalEpoch: this.#epoch,
        observingPhysicalEpoch: this.#epoch,
        writerObservation: {},
      },
    } as HostObjectStatus);
  }

  /** How many storages with files of Workers this Host has. */
  get storages(): number {
    return this.#volumes.size;
  }

  /** Loses every storage, as a Host does whose disk was replaced. */
  loseStorage(): void {
    this.#volumes.clear();
  }

  // biome-ignore lint/suspicious/noExplicitAny: The wire schema checked the object.
  #storage({ operation, storageRef, attachmentGeneration }: any): Json {
    const volume = this.#volumes.get(storageRef);
    const attached = volume?.attached;
    if (operation === 'purge') {
      // Core also counts a Sandbox that was never made here, so its number can be later than the one here.
      const isLate = (generation = Infinity) => generation <= attachmentGeneration;
      if (attached && (attached.by !== null || !isLate(attached.attachmentGeneration)))
        return { storageRef, state: 'retained' };
      if (attached) {
        this.#purged.set(storageRef, attached.attachmentGeneration);
        this.#volumes.delete(storageRef);
      }
      return { storageRef, state: isLate(this.#purged.get(storageRef)) ? 'purged' : 'unknown' };
    }
    const isAsked = attached?.attachmentGeneration === attachmentGeneration;
    return {
      storageRef,
      state: !attached
        ? 'missing'
        : !isAsked
          ? 'conflicted'
          : attached.by
            ? 'attached'
            : 'available',
      attachment: attached?.by
        ? { generation: attached.attachmentGeneration, sandboxId: attached.by }
        : null,
      layoutDigest: attached?.layoutDigest ?? null,
      scopeDigest: attached?.scopeDigest ?? null,
      targets: [...(volume?.targets ?? [])].map(([target, volumeRef]) => ({
        ...{ target, volumeRef, initialized: true },
      })),
      capacity: { availableBytes: 1_000_000_000, totalBytes: 2_000_000_000 },
    };
  }

  // biome-ignore lint/suspicious/noExplicitAny: The wire schema checked the object.
  async #transfer(id: string, spec: any): Promise<Json | 'no answer' | undefined> {
    const sandbox = [...this.#sandboxes.values()].find(
      ({ sandboxId }) => sandboxId === spec.sandboxId
    );
    if (spec.operation === 'import') {
      const { status, bytes } = await this.#request(
        NANOHOST_OBJECT_BYTE_PATHS.importSource,
        JSON.stringify({ objectId: id }),
        {}
      );
      if (spec.credentialSlot)
        return status === 200 && sandbox ? this.#writeSecretFile(sandbox, spec, bytes) : undefined;
      if (status !== 200) throw new Error(`Core refused the file ${spec.relativePath}: ${status}`);
      const end = spec.entryKind === 'directory' ? '/' : '';
      this.given.push({ path: spec.relativePath, bytes });
      sandbox?.files.set(`${spec.slot}/${spec.relativePath}${end}`, bytes);
      return {
        byteLength: bytes.byteLength,
        reference: `sandbox://${spec.sandboxId}/${spec.slot}/${spec.relativePath}`,
      };
    }
    if (spec.operation === 'collect') return this.#collect(id, sandbox, spec);
    if (!isAdmittedExport(spec)) return undefined;
    const exportTurn =
      sandbox &&
      ([...sandbox.turnsByLaunchId.values()].find(
        ({ lineage }) =>
          spec.relativePath.includes(lineage.turnId) || spec.relativePath.includes(lineage.launchId)
      ) ??
        sandbox.turn);
    const bytes = exportTurn ? await this.exported(spec.relativePath, exportTurn) : null;
    if (!bytes) return { state: 'absent' };
    const digest = sha256(bytes);
    const relativePath = encodeHostTransferPath(spec.relativePath);
    if (relativePath === null) throw new Error('Core issued an invalid export path.');
    const { status } = await this.#request(NANOHOST_OBJECT_BYTE_PATHS.exportUpload, bytes, {
      'content-length': String(bytes.byteLength),
      'content-type': 'application/octet-stream',
      'x-openkit-byte-length': String(bytes.byteLength),
      'x-openkit-object-id': id,
      'x-openkit-relative-path': relativePath,
      'x-openkit-request-id': id,
      'x-openkit-sha256': digest,
      'x-openkit-slot': spec.slot,
    });
    if (status !== 204) throw new Error(`Core refused ${spec.relativePath}: ${status}`);
    return { byteLength: bytes.byteLength, sha256: digest, state: 'exported' };
  }

  /**
   * Writes a secret into the file that the Create of this Sandbox names (`CredentialCarrier`). The
   * first import names the binding. A replacement also names the receipt that it follows and its own.
   */
  #writeSecretFile(
    { spec: { createInput }, secretFiles, secretReceipts }: Sandbox,
    // biome-ignore lint/suspicious/noExplicitAny: The wire schema checked the object.
    { slot, relativePath, sandboxId }: any,
    bytes: Buffer
  ): Json | 'no answer' | undefined {
    const [address, follows, receipt] = relativePath.split('/');
    // biome-ignore lint/suspicious/noExplicitAny: The Create was checked when the Sandbox was made.
    const binding = (createInput.credentialBindings ?? []).find((named: any) => {
      const { declarationId, planId, receiptId } = named;
      return hex(JSON.stringify([declarationId, planId, receiptId])) === address;
    });
    const isReplacement = slot === 'runtime-credential-replace';
    if (!binding || bytes.length === 0) return undefined;
    if (secretReceipts.get(address) !== (isReplacement ? follows : undefined)) return undefined;
    const { path } = binding.target;
    const value = bytes.toString('utf8');
    if (!this.provesSecretFiles) {
      this.unprovedSecretFiles += 1;
      secretFiles.set(path, value.slice(0, 4));
      return 'no answer';
    }
    secretFiles.set(path, value);
    secretReceipts.set(address, isReplacement ? receipt : hex(binding.receiptId));
    return {
      byteLength: bytes.byteLength,
      reference: `sandbox://${sandboxId}/${slot}/${relativePath}`,
      credentialProtection: binding.requiredProtection,
    };
  }

  /** The working directory at this path of the storage, when a session made it. */
  #worktree(storageRef: string, workSlot: string): Worktree | undefined {
    return this.#volumes.get(storageRef)?.worktrees.get(`/workspace/worktrees/${workSlot}`);
  }

  /** Leaves changed files in the directory of this Worker, and nowhere else. */
  leave({ package: { extensions }, place }: WorkerTurn, changes: Buffer): void {
    const { slots } = extensions.openkit.sessionWorkspace.layout;
    const { path } = slots.find(({ kind }: Json) => kind === 'worktree');
    const worktree = this.#volumes.get(place.spec.storage.storageRef)?.worktrees.get(path);
    if (!worktree) throw new Error('This Worker has no directory.');
    worktree.changes = changes;
  }

  /** Removes all files from the directory of this Worker, leaving it empty. */
  clear({ package: { extensions }, place }: WorkerTurn): void {
    const { slots } = extensions.openkit.sessionWorkspace.layout;
    const { path } = slots.find(({ kind }: Json) => kind === 'worktree');
    const worktree = this.#volumes.get(place.spec.storage.storageRef)?.worktrees.get(path);
    if (!worktree) throw new Error('This Worker has no directory.');
    worktree.changes = undefined;
  }

  /** The Host reads only the directory that the session of the Worker made in this volume. */
  // biome-ignore lint/suspicious/noExplicitAny: The wire schema checked the object.
  async #collect(id: string, sandbox: Sandbox | undefined, spec: any): Promise<Json | undefined> {
    const checks = await this.#collectChecks(id, spec);
    if (!checks) return undefined;
    this.collections.push(spec);
    const worktree =
      sandbox?.spec.storage.storageRef === spec.storageRef
        ? this.#worktree(spec.storageRef, spec.workSlot)
        : undefined;
    if (!worktree) return { outcome: 'effect_failed' };

    const remembered = worktree.collectAnswers?.get(id);
    if (remembered) {
      if (remembered.upload) {
        await this.#uploadArchive(
          id,
          remembered.upload.spec,
          remembered.upload.archive,
          remembered.upload.head
        );
      }
      return remembered.result;
    }
    const remember = (result: Json, upload?: StoredCollectAnswer['upload']): Json => {
      worktree.collectAnswers ??= new Map();
      worktree.collectAnswers.set(id, { result, ...(upload ? { upload } : {}) });
      return result;
    };

    const scripted = this.collected(spec.mode, spec);
    if (scripted && !Buffer.isBuffer(scripted)) return scripted;

    if (spec.mode === 'baseline') {
      // Matches workspace_collect.rs baseline() (lines 1096, 1134-1145).
      if (worktree.retention?.accepted) return { outcome: 'effect_failed' };
      const source = Buffer.isBuffer(scripted) ? scripted : worktree.changes;
      if (source && hasCredential(source, checks)) {
        return remember({ outcome: 'credential_hit', file: CHANGED_FILE });
      }
      const head = source ? pairOf(source) : worktree.checkout ? REPOSITORY_HEAD : EMPTY_HEAD;
      if (worktree.retention?.baseline && !samePair(worktree.retention.baseline, head)) {
        return remember({ outcome: 'effect_failed' });
      }
      worktree.retention = { baseline: head };
      return remember({ outcome: 'baseline', head });
    }

    // Matches workspace_collect.rs prepare() (lines 1206-1226).
    const acceptedBase = spec.acceptedBase as SnapshotPair | undefined;
    const previousHead = spec.lastCaptured as SnapshotPair | undefined;
    if (!acceptedBase || !previousHead) return { outcome: 'effect_failed' };
    if (!hasRetainedPair(worktree.retention, acceptedBase)) {
      return remember({ outcome: 'recovery_required', cause: 'accepted_base_unknown' });
    }
    if (
      !samePair(previousHead, acceptedBase) &&
      !hasRetainedPair(worktree.retention, previousHead)
    ) {
      return remember({ outcome: 'recovery_required', cause: 'snapshot_unavailable' });
    }
    const nextPending =
      worktree.retention?.pending && !samePair(worktree.retention.pending, previousHead)
        ? worktree.retention.pending
        : undefined;
    const prepared: WorktreeRetention = {
      accepted: acceptedBase,
      head: previousHead,
      ...(nextPending ? { pending: nextPending } : {}),
    };
    worktree.retention = prepared;

    const archive = Buffer.isBuffer(scripted) ? scripted : worktree.changes;
    if (archive && hasCredential(archive, checks)) {
      return remember({ outcome: 'credential_hit', file: CHANGED_FILE });
    }
    const currentHead = archive
      ? pairOf(archive)
      : worktree.checkout
        ? REPOSITORY_HEAD
        : EMPTY_HEAD;
    // Matches workspace_collect.rs collect_between()/finish_unchanged() (lines 1080, 1228-1240).
    if (samePair(currentHead, previousHead)) {
      return remember({ outcome: 'no_new_head', unstable: false });
    }
    // Matches workspace_collect.rs finish_new() empty revert + prune (lines 1260-1282).
    if (samePair(currentHead, acceptedBase)) {
      worktree.retention = { accepted: acceptedBase, head: previousHead, pending: currentHead };
      return remember({
        outcome: 'empty',
        head: currentHead,
        previousHead,
        acceptedBase,
        unstable: false,
      });
    }
    if (!archive) {
      throw new Error(
        'OutsideHost cannot build a removal candidate for a cleared directory without a scripted diff buffer.'
      );
    }
    // Matches workspace_collect.rs finish_new() publish + prune BEFORE upload (lines 1243-1299).
    const facts = { byteLength: archive.byteLength, sha256: sha256(archive), unstable: false };
    const result = {
      ...facts,
      outcome: 'candidate',
      head: currentHead,
      previousHead,
      acceptedBase,
    };
    worktree.retention = { accepted: acceptedBase, head: previousHead, pending: currentHead };
    remember(result, { archive, spec, head: currentHead });
    await this.#uploadArchive(id, spec, archive, currentHead);
    return result;
  }

  /** Asks Core what to look for. The Host reads no directory without a complete answer. */
  // biome-ignore lint/suspicious/noExplicitAny: The wire schema checked the object.
  async #collectChecks(id: string, spec: any): Promise<CollectChecks | undefined> {
    if (!spec.hasCredentialChecks) return undefined;
    try {
      await this.beforeChecks(spec.mode);
      const { collectChecks } = NANOHOST_OBJECT_BYTE_PATHS;
      const { status, text } = await this.#post(collectChecks, { objectId: id });
      if (status !== 200) return undefined;
      const checks = CollectChecksSchema.parse(JSON.parse(text));
      this.checks.push(checks);
      return checks;
    } catch {
      return undefined;
    }
  }

  // biome-ignore lint/suspicious/noExplicitAny: The wire schema checked the object.
  async #uploadArchive(id: string, spec: any, archive: Buffer, head: SnapshotPair): Promise<void> {
    const facts = { byteLength: archive.byteLength, sha256: sha256(archive) };
    const pair = ({ tree, manifest }: SnapshotPair) => `${tree} ${manifest}`;
    const { status } = await this.#request(NANOHOST_OBJECT_BYTE_PATHS.collectUpload, archive, {
      'content-length': String(facts.byteLength),
      'content-type': 'application/octet-stream',
      'x-openkit-accepted-base': pair(spec.acceptedBase),
      'x-openkit-byte-length': String(facts.byteLength),
      'x-openkit-head': pair(head),
      'x-openkit-object-id': id,
      'x-openkit-previous-head': pair(spec.lastCaptured),
      'x-openkit-request-id': id,
      'x-openkit-sha256': facts.sha256,
      'x-openkit-unstable': 'false',
    });
    if (status !== 204) throw new Error(`Core refused the changed files: ${status}`);
  }

  /** Opens a session as the Worker software does: first its directories, then its conversation. */
  // biome-ignore lint/suspicious/noExplicitAny: The wire of Core is the owner of the command.
  #openSession(sandbox: Sandbox, body: any): HarnessAnswer {
    const refused = (reasonCode: string) =>
      ({ body: { reasonCode }, disposition: 'refused' }) as const;
    const packaged = packageOf(sandbox, body.launchId);
    const volume = this.#volumes.get(sandbox.spec.storage.storageRef);
    if (!packaged || !volume) return refused('dependency_failed');
    const { digest, locator } = body.resume ?? {};
    if (body.resume && !volume.conversations.has(locator)) return refused('missing');
    if (body.resume && volume.conversations.get(locator) !== digest) return refused('conflict');
    const { workspace, extensions } = JSON.parse(packaged.toString('utf8'));
    let workspaceGitBaseline: Json | undefined;
    for (const slot of extensions.openkit.sessionWorkspace.layout.slots) {
      if (slot.kind !== 'worktree') continue;
      const input = workspace.inputs.find(({ target }: Json) => target === slot.path);
      const checkout = input ? `${input.source.url}` : null;
      const known = volume.worktrees.get(slot.path);
      if (known && checkout && known.checkout !== checkout) return refused('dependency_failed');
      if (known) continue;
      volume.worktrees.set(slot.path, { checkout });
      if (checkout)
        workspaceGitBaseline = { commit: input.source.commit, tree: REPOSITORY_HEAD.tree };
    }
    if (digest) volume.conversations.set(body.launchId, digest);
    return {
      body: {
        ...(workspaceGitBaseline ? { workspaceGitBaseline } : {}),
        ...conversationOf(volume, body.launchId),
        maxActiveTurns: body.maxActiveTurns ?? HARNESS_DEFAULT_MAX_ACTIVE_TURNS,
        state: 'open',
      },
      disposition: 'succeeded',
    };
  }

  /** A new conversation exists from the first Turn on. An instruction can still find it unwritten. */
  #startConversation(sandbox: Sandbox, launchId: string): Json {
    const volume = this.#volumes.get(sandbox.spec.storage.storageRef)!;
    const before = conversationOf(volume, launchId);
    if (!volume.conversations.has(launchId))
      volume.conversations.set(launchId, hex(`conversation of ${launchId}`));
    return this.conversesAtStart ? conversationOf(volume, launchId) : before;
  }

  /** Lets every Harness of one Sandbox work without blocking siblings or the Host loop. */
  async #attend(sandbox: Sandbox): Promise<void> {
    const { bindings } = sandbox;
    if (!bindings) return;
    for (const slot of sandbox.harnesses.values()) {
      if (slot.task || !slot.unsettled) continue;
      const pending = slot.unsettled;
      slot.busy = true;
      slot.task = this.#settle(sandbox, slot, pending)
        .catch((error) => {
          if (!this.#stopped && [...this.#sandboxes.values()].includes(sandbox))
            this.failure ??= error;
        })
        .finally(() => {
          slot.task = undefined;
          slot.busy = Boolean(slot.unsettled);
        });
    }
    if (!sandbox.harness) {
      sandbox.harness = this.#harness(sandbox);
      // Over the next connection the Harness asks again. The failure of one that is gone is none.
      sandbox.harness.catch((error) => {
        sandbox.harness = undefined;
        if (!this.#stopped && [...this.#sandboxes.values()].includes(sandbox))
          this.failure ??= error;
      });
    }
    const isDone = await Promise.race([
      sandbox.harness.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(resolve, 1_000, false)),
    ]);
    if (isDone) sandbox.harness = undefined;
  }

  async #harness(sandbox: Sandbox): Promise<void> {
    const { bindings } = sandbox;
    if (!bindings) return;
    const advertisedHarnesses = [...sandbox.harnesses.entries()].map(
      ([harnessInstanceId, state]) => ({
        harnessInstanceId,
        nextSequence: state.nextSequence,
        busy: state.busy || Boolean(state.unsettled),
      })
    );
    const poll = await this.#post(
      '/worker-control/harness/poll',
      {
        report: this.report,
        schemaVersion: 2,
        ...(advertisedHarnesses.length > 0 ? { harnesses: advertisedHarnesses } : {}),
      },
      bindings
    );
    if (poll.status === 204) return;
    // Core does not work with this Worker software, so the Harness stops asking; the Sandbox stays.
    if (poll.status === 409 && this.report !== LIVE_REPORT) {
      sandbox.bindings = undefined;
      return;
    }
    if (poll.status !== 200)
      throw new Error(`Core refused the Harness: ${poll.status} ${poll.text}`);
    const command = HarnessCommandEnvelopeReaderSchema.parse(JSON.parse(poll.text));
    if (this.loses(command)) return;
    this.commands.push(command);
    let slot = sandbox.harnesses.get(command.harnessInstanceId);
    if (!slot) {
      slot = { nextSequence: command.sequence, busy: false };
      sandbox.harnesses.set(command.harnessInstanceId, slot);
    }
    slot.busy = true;
    const activeSlot = slot;
    activeSlot.task = this.#executeHarnessCommand(sandbox, activeSlot, command)
      .catch((error) => {
        if (!this.#stopped && [...this.#sandboxes.values()].includes(sandbox))
          this.failure ??= error;
      })
      .finally(() => {
        activeSlot.task = undefined;
        activeSlot.busy = Boolean(activeSlot.unsettled);
      });
    // Yield briefly so fast synchronous answers finish before the next poll while held answers
    // never block sibling Harnesses in the same Sandbox.
    await Promise.race([activeSlot.task, new Promise<void>((resolve) => setTimeout(resolve, 20))]);
  }

  async #executeHarnessCommand(
    sandbox: Sandbox,
    slot: HarnessSlot,
    command: HarnessCommand
  ): Promise<void> {
    const { error } = HarnessCommandBodySchemas[
      command.operation as keyof typeof HarnessCommandBodySchemas
    ].safeParse(command.body);
    const { turnId, inputItemId, inputDigest } = command.body;
    const launchId = String(command.body.launchId);
    const succeeded = (body: Json) => ({ body, disposition: 'succeeded' }) as const;
    const answers: Record<string, () => HarnessAnswer> = {
      'session.open': () => this.#openSession(sandbox, command.body),
      'session.inspect': () =>
        succeeded({
          ...conversationOf(this.#volumes.get(sandbox.spec.storage.storageRef), launchId),
          childState: 'absent',
          cleanupState: 'clean',
          state: 'open',
        }),
      'session.close': () =>
        succeeded({ childState: 'absent', privateState: 'absent', state: 'closed' }),
      'turn.start': () =>
        succeeded({ ...this.#startConversation(sandbox, launchId), state: 'started' }),
      'turn.steer': () => succeeded({ state: 'accepted', turnId, inputItemId, inputDigest }),
      'turn.interrupt': () => succeeded({ childState: 'absent', state: 'interrupted' }),
    };
    const ordinary = answers[command.operation];
    if (!ordinary) throw new Error(`The stand-in Harness has no answer for ${command.operation}.`);
    // The Worker software refuses a command that does not fit its contract, and so does the stand-in; the case then stops with the reason.
    if (command.operation === 'session.open') {
      slot.session = command.body;
      sandbox.session = command.body;
    }
    const answer: HarnessAnswer = error
      ? { body: { reasonCode: 'unsupported' }, disposition: 'refused' }
      : ((await this.answer(command, ordinary)) ?? ordinary());
    if (error)
      this.failure ??= new Error(`A Worker refuses this ${command.operation}: ${error.message}`);
    if (
      !isHarnessResultBodyValid(command.operation as keyof typeof HarnessCommandBodySchemas, answer)
    )
      throw new Error(`No Worker gives this answer to ${command.operation}.`);
    const turn =
      command.operation === 'turn.start' && answer.disposition === 'succeeded'
        ? this.#newTurn(sandbox, slot, command.body)
        : undefined;
    slot.unsettled = {
      operationId: command.operationId,
      sequence: command.sequence,
      turn,
      result: {
        ...answer,
        harnessInstanceId: command.harnessInstanceId,
        operationId: command.operationId,
        schemaVersion: 2,
        sequence: command.sequence,
      },
    };
    await this.#settle(sandbox, slot, slot.unsettled);
  }

  /** Reports one result. The Harness keeps it, and asks for no other command, until Core took it. */
  async #settle(
    sandbox: Sandbox,
    slot: HarnessSlot,
    { operationId, sequence, result, turn }: NonNullable<HarnessSlot['unsettled']>
  ): Promise<void> {
    const headers = besideResult(sandbox.bindings ?? {});
    const reply = await this.#post('/worker-control/harness/result', result, headers);
    if (reply.status === 503) {
      this.unstoredResults.push(operationId);
      return;
    }
    if (reply.status !== 204)
      throw new Error(`Core refused a result of the Harness: ${reply.status} ${reply.text}`);
    slot.unsettled = undefined;
    slot.nextSequence = Math.max(slot.nextSequence, sequence + 1);
    this.settled.push(operationId);
    if (turn) {
      this.turns.push(turn);
      void this.worker(turn).catch((error) => {
        if (!this.#stopped) this.failure = error;
      });
    }
  }

  #newTurn(sandbox: Sandbox, slot: HarnessSlot, start: Json): WorkerTurn {
    const launchId = String(start.launchId);
    const bytes = packageOf(sandbox, launchId);
    if (!bytes) throw new Error('Core started a Turn before its package arrived.');
    const { spec, files } = sandbox;
    const place = {
      spec,
      files,
      secretFiles: sandbox.secretFiles,
      session: slot.session ?? sandbox.session,
    };
    const turn = new WorkerTurn(start, bytes, place, (path, body, headers) =>
      this.#post(path, body, headers as Record<string, string>)
    );
    slot.turn = turn;
    sandbox.turn = turn;
    sandbox.turnsByLaunchId.set(launchId, turn);
    return turn;
  }
}

/** Holds the answer of the Harness to this command until the case lets it go. */
export function holdAnswer(host: OutsideHost, operation: string) {
  let letGo = () => {};
  const mayAnswer = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  const asked = new Promise<void>((resolve) => {
    host.answer = async (command) => {
      if (command.operation !== operation) return undefined;
      resolve();
      await mayAnswer;
      return undefined;
    };
  });
  return { asked, letGo: () => letGo() };
}

/** What the Host accepts as the credentials to look for, as its command parser does. */
const CollectChecksSchema = z.object({
  runtimeEnv: z
    .array(
      z
        .string()
        .min(1)
        .refine((value) => !value.includes('\0') && Buffer.byteLength(value) <= 65_536)
    )
    .max(128),
  loopbackDigests: z.array(z.string().regex(/^[0-9a-f]{64}$/)).length(2),
});
type CollectChecks = z.output<typeof CollectChecksSchema>;

/** Looks for a secret by its value, and for a credential of Core by the digest of 43 characters. */
function hasCredential(files: Buffer, { runtimeEnv, loopbackDigests }: CollectChecks): boolean {
  if (runtimeEnv.some((value) => files.includes(value))) return true;
  for (const [run] of files.toString('latin1').matchAll(/[A-Za-z0-9_-]{43,}/g))
    for (let start = 0; start + 43 <= run.length; start += 1)
      if (loopbackDigests.includes(hex(run.slice(start, start + 43)))) return true;
  return false;
}

interface SnapshotPair {
  readonly tree: string;
  readonly manifest: string;
}

interface WorktreeRetention {
  baseline?: SnapshotPair | undefined;
  accepted?: SnapshotPair | undefined;
  head?: SnapshotPair | undefined;
  pending?: SnapshotPair | undefined;
}

interface StoredCollectAnswer {
  readonly result: Json;
  readonly upload?:
    | {
        readonly archive: Buffer;
        readonly spec: Json;
        readonly head: SnapshotPair;
      }
    | undefined;
}

function samePair(left: SnapshotPair | undefined, right: SnapshotPair | undefined): boolean {
  return Boolean(left && right && left.tree === right.tree && left.manifest === right.manifest);
}

function pairOf(archive: Buffer): SnapshotPair {
  return { tree: hex(archive).slice(0, 40), manifest: hex(archive).slice(24) };
}

function hasRetainedPair(
  retention: WorktreeRetention | undefined,
  pair: SnapshotPair | undefined
): boolean {
  if (!pair) return false;
  // Matches workspace_collect.rs ensure_empty_pair: EMPTY_HEAD is always constructible.
  if (samePair(pair, EMPTY_HEAD)) return true;
  if (!retention) return false;
  return (
    samePair(pair, retention.baseline) ||
    samePair(pair, retention.accepted) ||
    samePair(pair, retention.head) ||
    samePair(pair, retention.pending)
  );
}

/** One working directory: the address of the repository in it, and the files that a Worker left. */
interface Worktree {
  readonly checkout: string | null;
  changes?: Buffer | undefined;
  retention?: WorktreeRetention | undefined;
  collectAnswers?: Map<string, StoredCollectAnswer> | undefined;
}

/** What stays on the Host when a Sandbox ends. */
interface Volume {
  /** The working directories by their path, each with the address of the repository checked out in it. */
  readonly worktrees: Map<string, Worktree>;
  /** The digest that proves each native conversation, by the launch that kept it. */
  readonly conversations: Map<string, string>;
  /** The volume of each directory that a Sandbox ever had here. */
  readonly targets: Map<string, string>;
  /** The last attachment, and the Sandbox that has it now. */
  attached: {
    readonly attachmentGeneration: number;
    readonly layoutDigest: string;
    readonly scopeDigest: string;
    by: string | null;
  } | null;
}

/** The headers of a Harness beside a result: the real Host then names only the bridge, not the Sandbox. */
export function besideResult(headers: Readonly<Record<string, string>>): Record<string, string> {
  const { 'x-openkit-sandbox-binding': _, ...rest } = headers;
  return rest;
}

function conversationOf(volume: Volume | undefined, launchId: string): Json {
  const nativeHandleDigest = volume?.conversations.get(launchId) ?? null;
  return { nativeHandleDigest, nativeHandleState: nativeHandleDigest ? 'ready' : 'pending' };
}

function packageOf({ files }: Sandbox, launchId: string): Buffer | undefined {
  return [...files].find(
    ([name]) => name.startsWith('package-config/') && name.includes(launchId)
  )?.[1];
}

interface HarnessSlot {
  nextSequence: number;
  busy: boolean;
  task?: Promise<void> | undefined;
  session?: unknown;
  turn?: WorkerTurn | undefined;
  /** The result that Core did not take yet for this Harness instance. */
  unsettled?:
    | {
        readonly operationId: string;
        readonly sequence: number;
        readonly result: Json;
        readonly turn: WorkerTurn | undefined;
      }
    | undefined;
}

interface Sandbox {
  readonly sandboxId: string;
  // biome-ignore lint/suspicious/noExplicitAny: The wire schema checked the object.
  readonly spec: any;
  readonly facts: Json;
  readonly files: Map<string, Buffer>;
  readonly secretFiles: Map<string, string>;
  /** The digest of the receipt under which each secret file was written last. */
  readonly secretReceipts: Map<string, string>;
  bindings?: Readonly<Record<string, string>> | undefined;
  session?: unknown;
  turn?: WorkerTurn;
  readonly turnsByLaunchId: Map<string, WorkerTurn>;
  readonly harnesses: Map<string, HarnessSlot>;
  /** Poll task for this Sandbox. */
  harness?: Promise<void> | undefined;
}

/** The Git identities of an empty tree and an empty file list. */
const EMPTY_HEAD = {
  tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  manifest: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
};

/** The Git identities of the files of every repository that a Worker checks out here. */
const REPOSITORY_HEAD = { tree: 'c'.repeat(40), manifest: 'd'.repeat(40) };

/** The environment that the Worker image brings along. */
export const IMAGE_ENVIRONMENT = { EDITOR: 'vi', LANG: 'C.UTF-8' };

/** What the Host finds in the Worker image. */
const INSPECTED = {
  releaseIdentity: RELEASE,
  environmentDefaults: {
    defaultsDigest: sha256(canonicalNativeEnvironment(IMAGE_ENVIRONMENT)),
    values: IMAGE_ENVIRONMENT,
  },
  platform: { architecture: 'amd64', os: 'linux' },
  storageLayout: {
    family: 'openkit-worker',
    uid: 1000,
    gid: 1000,
    version: '1',
    // The image starts its software here. The files of the work are in the Volume at /workspace.
    workingDirectory: '/tmp/openkit-bootstrap',
    targets: [{ target: '/openkit/threads' }, { target: '/sandbox' }, { target: '/workspace' }],
  },
};

/** Repeats a reading until it gives a value. */
export async function eventually<T>(
  what: string,
  read: () => Promise<T | undefined>,
  host?: OutsideHost
): Promise<T> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (host?.failure) throw host.failure;
    if (Date.now() > deadline) {
      const { reported, commands } = host ?? { reported: [], commands: [] };
      const done = [...reported, ...commands.map(({ operation }) => operation)].join(', ');
      throw new Error(`Waited 60 s for ${what}. The Host did: ${done || 'nothing'}.`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * Waits for the backup of the day, which Core makes on its own soon after a start when the day has
 * none. The Workspace refuses changes while that backup is made. A case that starts Core close to
 * midnight gives the UTC day from before the start.
 */
export async function dailyBackupIsMade(
  core: Core,
  { workspaceId, administrator }: { readonly workspaceId: string; readonly administrator: Person },
  day: string = new Date().toISOString().slice(0, 10)
): Promise<void> {
  await eventually('the daily backup', async () => {
    const { auditEvents } = ok(
      await core.call('audit.server-list', { limit: 100 }, administrator.session)
    );
    return auditEvents.find(
      (event: {
        readonly action: string;
        readonly outcome: string;
        readonly workspaceId: string | null;
        readonly createdAt: string;
        readonly actor: { readonly kind: string };
      }) =>
        event.action === 'workspace.backup-capture' &&
        event.outcome === 'succeeded' &&
        event.workspaceId === workspaceId &&
        event.actor.kind === 'system' &&
        event.createdAt.slice(0, 10) >= day
    );
  });
}

/** The request by which an administrator has the Worker image of a shipped agent prepared, in a new Thread. */
export async function preparationOfTheImage(
  core: Core,
  administrator: Person,
  agentId = WORKER_AGENT,
  declarationOverride?: Json
): Promise<{
  readonly administrationThreadId: string;
  readonly configuration: WorkerEnvironmentConfiguration;
  readonly declaration: Json;
  readonly replaceNow: null;
  readonly target: { readonly agentId: string; readonly kind: 'agent' };
}> {
  const { session } = administrator;
  const { receivingThreadId: administrationThreadId } = ok(
    await core.call(
      'administration.conversation-submit',
      { input: 'Prepare the Workers.' },
      session
    )
  );
  const current = await readStandingConfig(core, session, {
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'agent',
    instanceId: agentId,
  });
  if (!current.currentRevisionId || !current.document) {
    throw new Error(`Expected selected Server Agent configuration for ${agentId}.`);
  }
  const declaration = declarationOverride ?? current.document?.runtime?.image;
  if (!declaration || typeof declaration !== 'object') {
    throw new Error(`Expected Worker image declaration for Agent ${agentId}.`);
  }
  return {
    administrationThreadId,
    configuration: WorkerEnvironmentConfigurationSchema.parse(current.readSet),
    declaration,
    replaceNow: null,
    target: { agentId, kind: 'agent' },
  };
}

/** An administrator has the Worker image of a shipped agent prepared, and reads what became of it. */
export async function prepareImage(
  core: Core,
  host: OutsideHost,
  administrator: Person,
  agentId = WORKER_AGENT,
  declarationOverride?: Json
) {
  const { session } = administrator;
  const input = await preparationOfTheImage(core, administrator, agentId, declarationOverride);
  const { workspaceId, turnId } = ok(await core.call('worker-environment.prepare', input, session));
  const turn = { workspaceId, threadId: input.administrationThreadId, turnId };
  return eventually(
    'the prepared Worker image',
    async () => {
      const { preparation } = ok(await core.call('turn.read', turn, session));
      return preparation?.state && preparation.state !== 'pending' ? preparation : undefined;
    },
    host
  );
}

/** Uses one prepared image for the Workers of the shipped agent, as the administrator confirms it. */
// biome-ignore lint/suspicious/noExplicitAny: The prepared result is passed back unread.
export function activateImage(core: Core, { session }: Person, prepared: any) {
  const input = {
    affectedStorage: prepared.affectedStorage,
    configuration: prepared.configuration,
    confirmation: prepared.activationConfirmation,
    replaceNow: prepared.replaceNow,
    resolvedCandidate: prepared.resolvedCandidate,
    target: prepared.target,
  };
  return core.call('worker-environment.activate', input, session);
}

/**
 * Seeds a current-shape team whose Host has the Worker environment ready, and stops Core and the
 * Host. When the Host does not become ready (for example while 9007 Worker-environment SQLite
 * preparation is pending), `needHost` throws the reason where a case needs the Host.
 */
export async function seedWorkers(provider: ModelProvider) {
  const team = await seedTeam();
  const { administrator, dataRoot } = team;
  await placeVaultKey(dataRoot);
  const place = await configureHost(dataRoot);
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  await configureModelProvider(core, administrator.session, provider);
  const serverRuntimeKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'server.runtime',
    instanceId: 'default',
  };
  const currentRuntime = await readStandingConfig(core, administrator.session, serverRuntimeKey);
  if (!currentRuntime.currentRevisionId || !currentRuntime.document) {
    throw new Error('Expected selected Server runtime configuration before default Worker Agent.');
  }
  await applyStandingConfig(
    core,
    administrator.session,
    serverRuntimeKey,
    {
      ...currentRuntime.document,
      defaults: { ...(currentRuntime.document.defaults ?? {}), defaultAgentId: WORKER_AGENT },
    },
    currentRuntime,
    `Select ${WORKER_AGENT} as default Worker Agent for stand-in Host fixture.`
  );
  const host = new OutsideHost(place);
  const needHost = await partOfSetup(async () => {
    await enrollHost(core, administrator);
    await host.connect();
    const preparation = await prepareImage(core, host, administrator);
    if (preparation.state !== 'resolved')
      throw new Error(`The preparation failed: ${JSON.stringify(preparation)}`);
    ok(await activateImage(core, administrator, preparation.result));
  });
  await host.disconnect();
  await core.stop();
  return { team, place, host, needHost };
}

export type WorkerSeed = Awaited<ReturnType<typeof seedWorkers>>;

/** Changes the authored configuration in a Data Root whose Core does not run yet. */
export type Author = (dataRoot: string) => Promise<void>;

/** Publishes `nanohost.maxActiveTurnsPerSandbox = 1` via public `config.apply` on `server.runtime/default`. */
export async function applyOneWorkerPerSandbox(core: Core, administrator: Person): Promise<void> {
  const key = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'server.runtime',
    instanceId: 'default',
  };
  const current = await readStandingConfig(core, administrator.session, key);
  if (!current.currentRevisionId || !current.document) {
    throw new Error('Expected selected Server runtime configuration before Sandbox-slot limit.');
  }
  await applyStandingConfig(
    core,
    administrator.session,
    key,
    {
      ...current.document,
      nanohost: { ...(current.document.nanohost ?? {}), maxActiveTurnsPerSandbox: 1 },
    },
    current,
    'Set nanohost.maxActiveTurnsPerSandbox = 1 for test fixture.'
  );
}

/** Starts one more copy of a seeded deployment. Its Host exists and is not connected yet. */
export async function openBeforeTheHost(
  seed: WorkerSeed,
  author?: Author,
  start?: Pick<CoreStart, 'env' | 'shorterWaits'>
): Promise<{ core: Core; host: OutsideHost }> {
  const dataRoot = await copyRoot(seed.team.dataRoot);
  await author?.(dataRoot);
  const place = await configureHost(dataRoot, seed.place.slots);
  const core = await startCore({ ...start, dataRoot, mode: 'server', identified: true });
  return { core, host: new OutsideHost(place, seed.host) };
}

/** Starts one more copy of a seeded deployment with its Host, so that a case can lose its Core or its Host. */
export async function openWorkers(
  seed: WorkerSeed,
  author?: Author,
  start?: Pick<CoreStart, 'env' | 'shorterWaits'>
): Promise<{ core: Core; host: OutsideHost }> {
  seed.needHost();
  const opened = await openBeforeTheHost(seed, author, start);
  await opened.host.connect();
  return opened;
}

/**
 * Starts Core again on the Data Root of one that ended.
 *
 * After a crash with a Worker, Core waits 20 s for its Host before it says that it is healthy. A case that
 * is not about an absent Host gives the Host here, which then connects as soon as Core listens.
 */
export async function restart(
  { dataRoot }: Core,
  { host, ...start }: Pick<CoreStart, 'daysLater' | 'shorterWaits'> & { host?: OutsideHost } = {}
): Promise<Core> {
  const again = { ...start, dataRoot, mode: 'server', identified: true } as const;
  if (!host) return startCore(again);
  const core = await startCore({ ...again, waitFor: 'listening' });
  await host.connect();
  await eventually('Core to become healthy', async () =>
    (await core.send('/api/health', { method: 'GET' })).ok ? true : undefined
  );
  return core;
}

/**
 * Gives the deployment another Host, as an administrator does: a new identity in the configuration, and a
 * restart of Core. The new Host has its own machine and no credential yet.
 */
export async function configureNewHost(
  core: Core,
  identityId: string,
  start?: Pick<CoreStart, 'shorterWaits'>
): Promise<{ core: Core; host: OutsideHost }> {
  const { dataRoot } = core;
  await core.stop();
  const slots = join(dirname(dataRoot), `${identityId}-credentials`);
  const place = await configureHost(dataRoot, slots, identityId);
  const next = await startCore({ ...start, dataRoot, mode: 'server', identified: true });
  return { core: next, host: new OutsideHost(place) };
}

/** One Turn of a Task, in a Thread that the whole Workspace sees. */
export interface WorkerTask {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
}

/** A person starts one Task, in a new Thread or in the one that the case names. */
export async function startTask(
  core: Core,
  workspaceId: string,
  person: Person,
  threadId?: string,
  words = 'Do the work.'
): Promise<WorkerTask> {
  const thread =
    threadId ??
    ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Work', visibility: 'workspace' },
        person.session
      )
    ).id;
  const input = { workspaceId, threadId: thread, input: words };
  const { turn } = ok(await core.call('task.start', input, person.session));
  return { workspaceId, threadId: thread, turnId: turn.id };
}

/** Reads one Task Turn as a person sees it. */
export async function readTask(core: Core, task: WorkerTask, person: Person) {
  const { workspaceId, threadId, turnId } = task;
  return ok(await core.call('turn.read', { workspaceId, threadId, turnId }, person.session));
}

/** Waits until a person sees that one Task Turn is over. A busy Core asks the reader to come again. */
export function endOfTask(core: Core, host: OutsideHost, task: WorkerTask, person: Person) {
  const { workspaceId, threadId, turnId } = task;
  return eventually(
    'the end of the Turn',
    async () => {
      const input = { workspaceId, threadId, turnId };
      const reply = await core.call('turn.read', input, person.session);
      if (reply.body.code === 'operation_storage_unavailable') return undefined;
      const turn = ok(reply);
      return turn.completedAt ? turn : undefined;
    },
    host
  );
}

/** Waits until Core started one Turn on the Host. */
export function workerTurn(host: OutsideHost, { turnId }: WorkerTask): Promise<WorkerTurn> {
  return eventually(
    'the start of the Worker',
    async () => host.turns.find(({ lineage }) => lineage.turnId === turnId),
    host
  );
}

/** A Worker asks the person who is responsible for its Turn one question. */
export async function askQuestion(turn: WorkerTurn, requestId: string): Promise<void> {
  const reply = await turn.tool('openkit-work', 'work_input_request', {
    requestId,
    prompt: 'Which one?',
    questions: [
      {
        id: 'side',
        header: 'Side',
        question: 'Left or right?',
        options: null,
        isOther: false,
        isSecret: false,
      },
    ],
  });
  accepted(reply);
}

/** A person answers one question of a Worker. */
export function answerQuestion(
  core: Core,
  person: Person,
  { workspaceId, threadId }: WorkerTask,
  requestId: string,
  text: string
) {
  const answers = { side: [text] };
  const input = { workspaceId, threadId, requestId, userInputRequestId: requestId, answers };
  return core.call('question.answer', input, person.session, requestId);
}

/** Starts one Task whose Worker asks a question and ends its Turn. */
export async function askingTask(
  core: Core,
  host: OutsideHost,
  workspaceId: string,
  person: Person
) {
  const requestId = randomUUID();
  const ordinary = host.worker;
  host.worker = async (turn) => {
    await turn.start();
    await askQuestion(turn, requestId);
    accepted(await turn.finish());
  };
  const task = await startTask(core, workspaceId, person);
  const { status } = await endOfTask(core, host, task, person);
  if (status !== 'completed') throw new Error(`The asking Worker ended as ${status}.`);
  host.worker = ordinary;
  return { task, requestId };
}

/** A person schedules work in a new shared Thread or an existing one, at the given moment and then every day. */
export async function scheduleWork(
  core: Core,
  workspaceId: string,
  { session }: Person,
  scheduledAt: string,
  existingThreadId?: string
) {
  const place = { workspaceId, name: 'Scheduled work', visibility: 'workspace' };
  const threadId: string =
    existingThreadId ?? ok(await core.call('thread.create', place, session)).id;
  const terms = { name: 'Daily knot', prompt: 'Check the work.', intervalSeconds: 86_400 };
  const definition = { workspaceId, threadId, ...terms, agentId: WORKER_AGENT };
  const { id: automationId, revision } = ok(
    await core.call('automation.create', definition, session)
  );
  const start = { automationId, expectedRevision: revision, status: 'active', scheduledAt };
  ok(await core.call('automation.update', start, session));
  return { automationId, threadId };
}

/** Waits until Core started the first run of scheduled work, and gives its Turn. */
export async function firstRun(
  core: Core,
  workspaceId: string,
  { session }: Person,
  { automationId, threadId }: { readonly automationId: string; readonly threadId: string }
): Promise<WorkerTask> {
  return eventually('the scheduled run', async () => {
    const { items } = ok(await core.call('automation.history', { automationId }, session));
    const record = items[0]?.record;
    return record?.state === 'admission-accepted'
      ? { workspaceId, threadId, turnId: record.turnId }
      : undefined;
  });
}
