import { isAbsolute } from 'node:path';
import {
  type ActorRef,
  ActorRefSchema,
  ArtifactIdSchema,
  ArtifactMediaTypeSchema,
  type ArtifactVersion,
  type ArtifactVersionRecord,
  AuditAuthenticationSchema,
  type AuditEvent,
  deriveEntityId,
  type Item,
  RequestIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { z } from 'zod';
import {
  evaluatePolicyHistoryGuardInTx,
  type PolicyHistoryGuard,
  PolicyHistoryGuardSchema,
} from '../policy/permission-decisions.js';
import { containsQueryInFields, parseSearchQuery } from '../search-text.js';
import type {
  ApprovedStorageRefusalCode,
  StorageReadContext,
  StorageReadTx,
  StorageWriteContext,
  StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import {
  compareWithEarlier,
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
} from '../storage/core-write-operation-table.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import {
  assertActorIsCaller,
  authorizeWorkspaceCaller,
  mayPassOn,
  mayReadThreadRecord,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { projectArtifactVersion } from './artifact-authority.js';
import { artifactReferenceItemId } from './artifact-reference-id.js';
import {
  type ArtifactStore,
  acceptArtifactVersion,
  artifactOriginThread,
  contentDigestOf,
  currentArtifactVersion,
  listArtifactVersions,
  listCurrentArtifacts,
  listCurrentArtifactsNewestFirst,
  NewArtifactContentSchema,
  readArtifactVersion,
} from './artifact-version-records.js';
import type { HistoryWriter } from './history-events.js';
import { putItems } from './history-items.js';
import {
  readActiveTurnRow,
  readItemEntry,
  readThreadRow,
  readTurnRow,
  type ThreadRow,
} from './history-records.js';
import { createTurn, endTurn } from './history-turns.js';

type Artifact = ArtifactVersionRecord['artifact'];

/** Which Workspace an Artifact operation addresses, for whom, and where its files are. */
export interface ArtifactRequest {
  readonly workspaceId: string;
  readonly caller: StorageCaller;
  readonly workspaceRoot: string;
}

const directory = z.string().refine(isAbsolute);
/** Fields that every Artifact operation has. */
export const artifactRequestShape = {
  workspaceId: WorkspaceIdSchema,
  caller: z.unknown().transform(parseStorageCaller),
  workspaceRoot: directory,
};
const version = z.number().int().positive();

const ReadInput = z.strictObject(artifactRequestShape);
const SearchArtifactsInput = z.strictObject({
  ...artifactRequestShape,
  query: z.string(),
  limit: z.number().int().positive().default(50),
});
const ReadVersionInput = z.strictObject({
  ...artifactRequestShape,
  artifactId: ArtifactIdSchema,
  /** Null reads the current version. */
  artifactVersion: version.nullable(),
});

const commandShape = {
  ...artifactRequestShape,
  actor: ActorRefSchema,
  requestId: RequestIdSchema,
};
const ImportInput = z.strictObject({
  ...commandShape,
  authentication: AuditAuthenticationSchema.optional(),
  title: z.string().min(1),
  mediaType: ArtifactMediaTypeSchema,
  byteLength: z.number().int().nonnegative(),
  contentDigest: z.string(),
  payloadPath: directory,
});
const CommitInput = z.strictObject({
  ...commandShape,
  authentication: AuditAuthenticationSchema.optional(),
  /** Directory of the Workspace's large History bodies. */
  contentRoot: directory,
  threadId: ThreadIdSchema,
  artifactId: ArtifactIdSchema,
  expectedArtifactVersion: version,
  title: z.string().min(1),
  summary: z.string().nullable(),
  content: NewArtifactContentSchema,
  contentDigest: z.string().optional(),
  payloadPath: directory.optional(),
  policyGuard: PolicyHistoryGuardSchema.optional(),
});
const IntroduceInput = z.strictObject({
  ...commandShape,
  contentRoot: directory,
  threadId: ThreadIdSchema,
  artifactId: ArtifactIdSchema,
  expectedArtifactVersion: version,
});
const ConfigurationOutcomeInput = z.strictObject({
  ...commandShape,
  authentication: AuditAuthenticationSchema.optional(),
  contentRoot: directory,
  /** The administration Thread that prepared the change. It shows the outcome. */
  threadId: ThreadIdSchema,
  title: z.string().min(1),
  body: z.string().min(1),
});
const OutputInput = z.strictObject({
  ...artifactRequestShape,
  authentication: AuditAuthenticationSchema.optional(),
  contentRoot: directory,
  turnId: TurnIdSchema,
  requestId: RequestIdSchema,
  artifactId: ArtifactIdSchema,
  kind: z.enum(['report', 'summary']),
  title: z.string().min(1),
  content: z.strictObject({ format: z.literal('json'), body: z.string() }),
  policyGuard: PolicyHistoryGuardSchema.optional(),
});
export type OutputArtifactInput = Omit<z.input<typeof OutputInput>, 'policyGuard'> & {
  readonly policyGuard?: PolicyHistoryGuard | undefined;
};
type Output = z.output<typeof OutputInput>;
export type ImportArtifactInput = z.input<typeof ImportInput>;
export type CommitArtifactVersionInput = Omit<z.input<typeof CommitInput>, 'policyGuard'> & {
  readonly policyGuard?: PolicyHistoryGuard | undefined;
};
export type IntroduceArtifactInput = z.input<typeof IntroduceInput>;
type Import = z.output<typeof ImportInput>;
type Commit = z.output<typeof CommitInput>;
type Introduce = z.output<typeof IntroduceInput>;
export type ConfigurationOutcomeInput = z.input<typeof ConfigurationOutcomeInput>;
type ConfigurationOutcome = z.output<typeof ConfigurationOutcomeInput>;
/** A command of a person, and the Thread that shows what it did. */
type Presentation = Pick<
  ConfigurationOutcome,
  'workspaceId' | 'caller' | 'actor' | 'threadId' | 'contentRoot' | 'requestId'
>;

/** Refuses with a code that a person can act on, and a check that tells an operator where. */
export function refuseArtifact(
  code: ApprovedStorageRefusalCode,
  check: string,
  options?: ErrorOptions
): never {
  throw new StorageOperationRefusalError(code, { owner: 'History', check, stage: 'load' }, options);
}

/** Reads the payload of an Artifact operation; one that does not match is an invalid request. */
export function parseArtifactInput<T>(schema: z.ZodType<T>, payload: unknown): T {
  const parsed = schema.safeParse(payload);
  return parsed.success ? parsed.data : refuseArtifact('invalid_request', 'artifact-input');
}

/** Reads a command. The actor that its records will name is the person on whose authority it runs. */
export function parseArtifactCommand<
  T extends { readonly actor: ActorRef; readonly caller: StorageCaller },
>(schema: z.ZodType<T>, payload: unknown): T {
  const command = parseArtifactInput(schema, payload);
  assertActorIsCaller(command.actor, command.caller);
  return command;
}

/** The Artifacts of the Workspace that a request addresses. */
export function artifactStore<T extends StorageReadTx>(
  tx: T,
  { workspaceId, workspaceRoot }: ArtifactRequest
): ArtifactStore<T> {
  return { tx, workspaceId, workspaceRoot };
}

function ownerOf({ workspaceId }: Pick<ArtifactRequest, 'workspaceId'>) {
  return { kind: 'workspace' as const, workspaceId };
}

/**
 * Tells whether the caller may see an Artifact. Everybody in the Workspace sees an imported file.
 * What a Turn produced has the audience of its Thread, wherever the Artifact is shown.
 */
export function mayReadArtifact(
  tx: StorageReadTx,
  request: Pick<ArtifactRequest, 'workspaceId' | 'caller'>,
  artifactId: string
): boolean {
  const threadId = artifactOriginThread(tx, artifactId);
  if (threadId === undefined) return false;
  if (threadId === null) return true;
  const row = readThreadRow(tx, ownerOf(request), threadId);
  return row !== null && row !== undefined && mayReadThreadRecord(row.thread, request.caller);
}

/** An Artifact that the caller may not see is reported like one that does not exist. */
export function requireArtifactVersion(
  tx: StorageReadTx,
  request: ArtifactRequest,
  artifactId: string,
  artifactVersion: number | null = null
): ArtifactVersionRecord {
  const record = mayReadArtifact(tx, request, artifactId)
    ? readArtifactVersion(artifactStore(tx, request), artifactId, artifactVersion)
    : null;
  return record ?? refuseArtifact('not_found', 'artifact');
}

/**
 * Refuses an Artifact that more people could read after it went to this Thread (`A-POL-53`). Only its
 * own person reads a private conversation, so everything that they can select may go there.
 */
export function requireSharable(
  tx: StorageReadTx,
  request: Pick<ArtifactRequest, 'workspaceId' | 'caller'>,
  artifacts: readonly Artifact[],
  receiver: ThreadRow['thread']
): void {
  if (receiver.visibility === 'private') return;
  for (const { origin } of artifacts) {
    if (origin.kind !== 'turn-output') continue;
    const source = readThreadRow(tx, ownerOf(request), origin.threadId)?.thread;
    if (!source || !mayPassOn(source, receiver, request.caller))
      refuseArtifact('private_artifact', 'artifact-thread');
  }
}

function requireThread(tx: StorageReadTx, input: Presentation): ThreadRow {
  const row = readThreadRow(tx, ownerOf(input), input.threadId);
  return row && mayReadThreadRecord(row.thread, input.caller)
    ? row
    : refuseArtifact('not_found', 'thread');
}

/** The Thread in which a person presents an Artifact. A private one takes it from its own person only. */
function requireReceiver(tx: StorageReadTx, input: Presentation): ThreadRow['thread'] {
  const { thread } = requireThread(tx, input);
  const { caller } = input;
  if (
    thread.visibility === 'private' &&
    caller.kind === 'user' &&
    thread.privateOwnerUserId !== caller.userId
  )
    refuseArtifact('not_found', 'thread-owner');
  return thread;
}

/** Tells whether an Artifact only carries the evidence of a Workspace Sync Review. */
export function isReviewBackingArtifact(tx: StorageReadTx, artifactId: string): boolean {
  return (
    tx.get('SELECT 1 FROM staged_workspace_reviews WHERE artifact_id = ? LIMIT 1', artifactId) !==
    undefined
  );
}

/** Artifacts that only carry the evidence of a Workspace Sync Review; they are not outputs. */
function reviewBackingArtifacts(tx: StorageReadTx): ReadonlySet<string> {
  return new Set(
    tx
      .all<{ readonly id: string }>(
        'SELECT DISTINCT artifact_id AS id FROM staged_workspace_reviews'
      )
      .map(({ id }) => id)
  );
}

const shared = {
  families: ['workspace'] as const,
  bindSubject: ({ workspaceId }: ArtifactRequest) => `workspace:${workspaceId}`,
  authorize: (ctx: StorageReadContext, { workspaceId, caller }: ArtifactRequest) =>
    authorizeWorkspaceCaller(ctx, workspaceId, caller),
};

/** Without a live receipt, an effect that is already stored must not be made or reported again. */
function importedArtifactId(input: Import): string {
  return deriveEntityId('ar', [input.actor, input.workspaceId, 'artifact.import', input.requestId]);
}

/** The receipts, Artifacts and Turns of an applied configuration are found by this name. */
const CONFIGURATION_OUTCOME = 'administration.configuration.apply.outcome';

/**
 * Identity of the outcome of one confirmed configuration change. Its command name keeps it apart
 * from a file that the same person imports with the same request ID.
 */
export function configurationOutcomeArtifactId(input: {
  readonly actor: ActorRef;
  readonly workspaceId: string;
  readonly requestId: string;
}): string {
  const { actor, workspaceId, requestId } = input;
  return deriveEntityId('ar', [actor, workspaceId, CONFIGURATION_OUTCOME, requestId]);
}

export function commandTurnId(
  command:
    | 'artifact.version-commit'
    | 'artifact.introduce'
    | 'administration.configuration.propose'
    | typeof CONFIGURATION_OUTCOME,
  input: Pick<Presentation, 'actor' | 'workspaceId' | 'threadId' | 'requestId'>
): string {
  return deriveEntityId('tu', [
    input.actor,
    input.workspaceId,
    input.threadId,
    command,
    input.requestId,
  ]);
}

/** What a commit command asks for, without who asks and where the bytes wait. */
function committedMeaning(input: Commit) {
  const { expectedArtifactVersion, title, summary, content, contentDigest } = input;
  return {
    expectedArtifactVersion,
    title,
    summary,
    content,
    contentDigest: contentDigest ?? null,
  };
}

/** The Item that shows one Artifact version in a Turn. */
export function artifactReference(
  artifact: Artifact,
  place: {
    readonly owner: ReturnType<typeof ownerOf>;
    readonly threadId: string;
    readonly turnId: string;
    readonly at: string;
  }
) {
  const { owner, threadId, turnId, at } = place;
  return {
    id: artifactReferenceItemId(artifact.id, turnId),
    owner,
    threadId,
    turnId,
    type: 'artifact-reference',
    status: 'completed',
    artifactId: artifact.id,
    artifactVersion: artifact.version,
    lastMutationRequestId: artifact.lastMutationRequestId,
    title: artifact.title,
    summary: artifact.summary,
    createdAt: at,
    completedAt: at,
  } satisfies Item;
}

/** Ends one completed Turn that presents an Artifact version in a Thread that has no other work. */
export function presentInThread(
  ctx: StorageWriteContext,
  input: Presentation,
  turnId: string,
  artifact: Artifact
): void {
  const owner = ownerOf(input);
  const writer: HistoryWriter = {
    tx: ctx.tx,
    owner,
    contentRoot: input.contentRoot,
    requestId: input.requestId,
    now: ctx.now,
  };
  createTurn(writer, requireThread(ctx.tx, input), {
    turn: {
      id: turnId,
      owner,
      threadId: input.threadId,
      triggerActor: input.actor,
      triggerSource: { kind: 'user-input', summary: null },
      error: null,
      agentId: null,
      agentProfileId: null,
      configVersion: null,
      startedAt: ctx.now,
      completedAt: null,
      durationMs: null,
    },
    preview: artifact.title,
    start: true,
    captureCoverage: null,
  });
  const reference = artifactReference(artifact, {
    owner,
    threadId: input.threadId,
    turnId,
    at: ctx.now,
  });
  endTurn(writer, turnId, { outcome: 'completed', completedAt: ctx.now, items: [reference] });
}

export function presentingEffects(turnId: string, artifactId: string): LifecycleEffect[] {
  return [
    { object: 'Turn', subjectKey: { id: turnId }, endsIn: ['Completed'] },
    referenceEffect(turnId, artifactId),
  ];
}

export function referenceEffect(turnId: string, artifactId: string): LifecycleEffect {
  const id = artifactReferenceItemId(artifactId, turnId);
  return { object: 'Item', subjectKey: { id }, endsIn: ['Complete'] };
}

/**
 * The Turn that shows the outcome of a configuration change in its Thread: the one that has not ended
 * there, or else one of its own. None in a Thread that takes no more work.
 */
function outcomeTurn(tx: StorageReadTx, input: ConfigurationOutcome) {
  const working = readActiveTurnRow(tx, ownerOf(input), input.threadId);
  if (working) return { id: working.turn.id, own: false };
  return requireThread(tx, input).thread.status === 'active'
    ? { id: commandTurnId(CONFIGURATION_OUTCOME, input), own: true }
    : null;
}

/** What a first version is, before the rules that every Artifact has. */
export interface FirstArtifactVersion {
  readonly artifactId: string;
  readonly kind: Artifact['kind'];
  readonly title: string;
  readonly content: Artifact['content'];
  readonly contentDigest: string;
  readonly origin: Artifact['origin'];
  /** Who produced it. For a Turn's output this is the actor of that Turn. */
  readonly producer: ActorRef;
  readonly payloadPath?: string | undefined;
  /** What the producing request asked for, when a repeat of it has to be recognized. */
  readonly inputHash?: string | undefined;
  /** A private History command, never supplied by a generic Artifact operation. */
  readonly commandKey?: string;
  readonly authentication?: AuditEvent['authentication'];
  readonly agentId?: string | null | undefined;
  readonly launchId?: string | null | undefined;
  readonly capabilityCallId?: string | null | undefined;
}

/**
 * Accepts the first version of an Artifact in the caller's transaction.
 *
 * For the output of a Turn the caller puts the `artifact-reference` Item in the same transaction.
 */
export function createArtifact(
  tx: StorageWriteTx,
  request: ArtifactRequest,
  input: FirstArtifactVersion,
  at: string
): Artifact {
  const { origin } = input;
  const lineage =
    origin.kind === 'turn-output'
      ? { threadId: origin.threadId, turnId: origin.turnId }
      : { threadId: null, turnId: null };
  const artifact: Artifact = {
    id: input.artifactId,
    workspaceId: request.workspaceId,
    ...lineage,
    kind: input.kind,
    title: input.title,
    status: 'ready',
    summary: null,
    version: 1,
    content: input.content,
    contentDigest: input.contentDigest,
    lastMutationRequestId: origin.requestId,
    origin,
    createdAt: at,
    updatedAt: at,
  };
  acceptArtifactVersion(artifactStore(tx, request), {
    record: { artifact, version: { actor: input.producer, ...lineage } },
    commandKey: input.commandKey ?? `artifact:${artifact.id}:1:${origin.requestId}`,
    inputHash:
      input.inputHash ??
      sha256CanonicalJson({ artifactId: artifact.id, contentDigest: input.contentDigest }),
    referenceId: lineage.turnId ? artifactReferenceItemId(artifact.id, lineage.turnId) : null,
    payloadPath: input.payloadPath,
    authentication: input.authentication,
    agentId: input.agentId,
    launchId: input.launchId,
    capabilityCallId: input.capabilityCallId,
  });
  return artifact;
}

/** Reads and commands of Artifacts. The review of a version has its own operations. */
export const artifactStorageOperations = defineOwnerStorageOperations('History', {
  list: {
    ...shared,
    kind: 'read',
    op: 'history.artifact.list',
    validateInput: (payload: unknown) => parseArtifactInput(ReadInput, payload),
    validateOutput: (value: unknown) => value as Artifact[],
    handler: (ctx: StorageReadContext, input: ArtifactRequest): Artifact[] => {
      const backing = reviewBackingArtifacts(ctx.tx);
      const store = artifactStore(ctx.tx, input);
      return listCurrentArtifacts(ctx.tx).flatMap(({ artifactId, version: current }) => {
        if (backing.has(artifactId) || !mayReadArtifact(ctx.tx, input, artifactId)) return [];
        const record = readArtifactVersion(store, artifactId, current);
        return record ? [record.artifact] : [];
      });
    },
  },
  search: {
    ...shared,
    kind: 'read',
    op: 'history.artifact.search',
    validateInput: (payload: unknown) => {
      const input = parseArtifactInput(SearchArtifactsInput, payload);
      const parsed = parseSearchQuery(input.query);
      if (!parsed.ok || parsed.query.terms.length === 0) {
        refuseArtifact('invalid_request', 'artifact-search');
      }
      return input;
    },
    validateOutput: (value: unknown) =>
      value as {
        readonly items: readonly {
          readonly id: string;
          readonly title: string;
          readonly threadId?: string | undefined;
        }[];
        readonly truncated: boolean;
      },
    handler: (
      ctx: StorageReadContext,
      input: ArtifactRequest & { readonly query: string; readonly limit: number }
    ) => {
      const parsed = parseSearchQuery(input.query);
      if (!parsed.ok || parsed.query.terms.length === 0) {
        return { items: [], truncated: false };
      }
      const backing = reviewBackingArtifacts(ctx.tx);
      const store = artifactStore(ctx.tx, input);
      const items: { id: string; title: string; threadId?: string }[] = [];
      for (const { artifactId, version: current } of listCurrentArtifactsNewestFirst(ctx.tx)) {
        if (backing.has(artifactId) || !mayReadArtifact(ctx.tx, input, artifactId)) continue;
        const record = readArtifactVersion(store, artifactId, current);
        if (!record) continue;
        const { id, title, summary, threadId } = record.artifact;
        if (!containsQueryInFields([title, summary], parsed.query)) continue;
        if (items.length >= input.limit) {
          return { items, truncated: true };
        }
        items.push({ id, title, ...(threadId ? { threadId } : {}) });
      }
      return { items, truncated: false };
    },
  },
  read: {
    ...shared,
    kind: 'read',
    op: 'history.artifact.read',
    validateInput: (payload: unknown) => parseArtifactInput(ReadVersionInput, payload),
    validateOutput: (value: unknown) => value as ArtifactVersionRecord,
    handler: (ctx: StorageReadContext, input: z.output<typeof ReadVersionInput>) =>
      requireArtifactVersion(ctx.tx, input, input.artifactId, input.artifactVersion),
  },
  versions: {
    ...shared,
    kind: 'read',
    op: 'history.artifact.versions',
    validateInput: (payload: unknown) => parseArtifactInput(ReadVersionInput, payload),
    validateOutput: (value: unknown) => value as ArtifactVersion[],
    handler: (ctx: StorageReadContext, input: z.output<typeof ReadVersionInput>) =>
      mayReadArtifact(ctx.tx, input, input.artifactId)
        ? listArtifactVersions(artifactStore(ctx.tx, input), input.artifactId).map(
            projectArtifactVersion
          )
        : refuseArtifact('not_found', 'artifact'),
  },
  mayRead: {
    ...shared,
    kind: 'read',
    op: 'history.artifact.may-read',
    validateInput: (payload: unknown) => parseArtifactInput(ReadVersionInput, payload),
    validateOutput: (value: unknown) => value === true,
    handler: (ctx: StorageReadContext, input: z.output<typeof ReadVersionInput>) =>
      mayReadArtifact(ctx.tx, input, input.artifactId),
  },
  import: {
    ...shared,
    kind: 'write',
    op: 'history.artifact.import',
    validateInput: (payload: unknown) => parseArtifactCommand(ImportInput, payload),
    validateOutput: (value: unknown) => value as { artifactId: string; artifactVersion: 1 },
    answer: {
      requested: (_ctx: StorageReadContext, input: Import) => importedArtifactId(input),
      key: ({ artifactId }: { artifactId: string }) => artifactId,
      project: (tx: StorageReadTx, input: Import) => {
        const { artifact } = requireArtifactVersion(tx, input, importedArtifactId(input), 1);
        return { artifactId: artifact.id, artifactVersion: 1 as const };
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'artifact.import',
      keyFromInput: (input: Import) => ({
        requestId: input.requestId,
        scope: { actor: input.actor, workspaceId: input.workspaceId },
        semanticInput: {
          title: input.title,
          mediaType: input.mediaType,
          byteLength: input.byteLength,
          contentDigest: input.contentDigest,
        },
        responseKind: 'artifact',
        responseId: importedArtifactId(input),
      }),
      authorizeReplay: shared.authorize,
      checkPriorEffectOnMiss: (tx: StorageReadTx, input: Import) => {
        const id = importedArtifactId(input);
        if (currentArtifactVersion(tx, id) === null) return 'never-happened';
        // The first version never changes, so it still tells what was imported.
        const { title, content, contentDigest } = requireArtifactVersion(tx, input, id, 1).artifact;
        const { mediaType, byteLength } = input;
        return compareWithEarlier(
          id,
          { title, content, contentDigest },
          {
            title: input.title,
            content: { format: 'file', mediaType, byteLength },
            contentDigest: input.contentDigest,
          }
        );
      },
    },
    handler: (ctx: StorageWriteContext, input: Import): void => {
      const { requestId, actor, contentDigest } = input;
      createArtifact(
        ctx.tx,
        input,
        {
          artifactId: importedArtifactId(input),
          kind: 'file',
          title: input.title,
          content: { format: 'file', mediaType: input.mediaType, byteLength: input.byteLength },
          contentDigest,
          origin: {
            kind: 'imported',
            sourceKind: 'direct-import',
            sourceId: requestId,
            sourceDigest: contentDigest,
            actor,
            requestId,
            recordedAt: ctx.now,
          },
          producer: actor,
          payloadPath: input.payloadPath,
          authentication: input.authentication,
        },
        ctx.now
      );
    },
  },
  output: {
    ...shared,
    kind: 'write',
    op: 'history.artifact.output',
    readsCore: true,
    readsWorkspacesOf: (input: Output) => input.policyGuard?.affectedWorkspaces ?? [],
    lifecycleObjects: ['Item'],
    // Only Core records what an Assistant produced while its Turn runs.
    authorize: (ctx: StorageReadContext, input: Output) => {
      if (input.caller.kind !== 'core') {
        return { allowed: false as const, refusal: 'forbidden' as const };
      }
      if (input.policyGuard) {
        evaluatePolicyHistoryGuardInTx(ctx, input.workspaceId, input.policyGuard);
      }
      return { allowed: true as const, grant: input.caller };
    },
    effects: (_ctx: StorageReadContext, input: Output): LifecycleEffect[] => [
      {
        object: 'Item',
        subjectKey: { id: artifactReferenceItemId(input.artifactId, input.turnId) },
        endsIn: ['Complete'],
      },
    ],
    validateInput: (payload: unknown) => parseArtifactInput(OutputInput, payload),
    validateOutput: (value: unknown) => value as Artifact,
    answer: {
      requested: (_ctx: StorageReadContext, input: Output) => input.artifactId,
      key: (artifact: Artifact) => artifact.id,
      project: (tx: StorageReadTx, input: Output) =>
        requireArtifactVersion(tx, input, input.artifactId, 1).artifact,
    },
    receipt: { mode: 'none' as const },
    handler: (ctx: StorageWriteContext, input: Output): void => {
      const owner = ownerOf(input);
      const { artifactId, turnId, requestId, content } = input;
      const { turn } =
        readTurnRow(ctx.tx, owner, turnId) ?? refuseArtifact('not_found', 'artifact-turn');
      const { threadId } = turn;
      const artifact = createArtifact(
        ctx.tx,
        input,
        {
          artifactId,
          kind: input.kind,
          title: input.title,
          content,
          contentDigest: contentDigestOf(content.body),
          origin: { kind: 'turn-output', threadId, turnId, requestId },
          producer: turn.triggerActor,
          authentication: input.authentication,
          agentId: turn.agentId,
        },
        ctx.now
      );
      const { contentRoot } = input;
      putItems({ tx: ctx.tx, owner, contentRoot, requestId, now: ctx.now }, turnId, [
        {
          ...artifactReference(artifact, { owner, threadId, turnId, at: ctx.now }),
          ingress: 'core',
        },
      ]);
    },
    beforeCommit: (ctx: StorageReadContext, input: Output) => {
      if (input.policyGuard) {
        // Final Policy check after placement, Item, Audit, and projection, immediately before COMMIT.
        evaluatePolicyHistoryGuardInTx(ctx, input.workspaceId, input.policyGuard);
      }
    },
  },
  commit: {
    ...shared,
    kind: 'write',
    op: 'history.artifact.commit',
    readsCore: true,
    readsWorkspacesOf: (input: Commit) => input.policyGuard?.affectedWorkspaces ?? [],
    lifecycleObjects: ['Turn', 'Item'],
    authorize: (ctx: StorageReadContext, input: Commit) => {
      const base = authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller);
      if (!base.allowed) return base;
      if (input.policyGuard) {
        evaluatePolicyHistoryGuardInTx(ctx, input.workspaceId, input.policyGuard);
      }
      return base;
    },
    effects: (_ctx: StorageReadContext, input: Commit) =>
      presentingEffects(commandTurnId('artifact.version-commit', input), input.artifactId),
    validateInput: (payload: unknown) => parseArtifactCommand(CommitInput, payload),
    validateOutput: (value: unknown) => value as ArtifactVersionRecord,
    answer: {
      requested: (_ctx: StorageReadContext, input: Commit) => input.artifactId,
      key: ({ artifact }: ArtifactVersionRecord) => artifact.id,
      project: (tx: StorageReadTx, input: Commit) =>
        requireArtifactVersion(tx, input, input.artifactId, input.expectedArtifactVersion + 1),
    },
    receipt: {
      mode: 'required',
      commandName: 'artifact.version-commit',
      keyFromInput: (input: Commit) => ({
        requestId: input.requestId,
        scope: {
          actor: input.actor,
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          artifactId: input.artifactId,
        },
        semanticInput: committedMeaning(input),
        responseKind: 'artifact',
        responseId: input.artifactId,
      }),
      authorizeReplay: shared.authorize,
      checkPriorEffectOnMiss: (tx: StorageReadTx, input: Commit) => {
        const { artifactId, title, summary, content, requestId, expectedArtifactVersion } = input;
        if (!readTurnRow(tx, ownerOf(input), commandTurnId('artifact.version-commit', input)))
          return 'never-happened';
        if ((currentArtifactVersion(tx, artifactId) ?? 0) <= expectedArtifactVersion)
          return 'key-used';
        const made = requireArtifactVersion(tx, input, artifactId, expectedArtifactVersion + 1);
        const { artifact } = made;
        return compareWithEarlier(
          artifactId,
          {
            title: artifact.title,
            summary: artifact.summary,
            content: artifact.content,
            contentDigest: artifact.contentDigest,
            requestId: artifact.lastMutationRequestId,
          },
          {
            title,
            summary,
            content,
            contentDigest: input.contentDigest ?? artifact.contentDigest,
            requestId,
          }
        );
      },
    },
    handler: (ctx: StorageWriteContext, input: Commit): void => {
      const receiver = requireReceiver(ctx.tx, input);
      const current = requireArtifactVersion(ctx.tx, input, input.artifactId).artifact;
      requireSharable(ctx.tx, input, [current], receiver);
      if (current.version !== input.expectedArtifactVersion)
        refuseArtifact('conflict', 'artifact-version');
      const { content } = input;
      const actual =
        content.format === 'file' ? input.contentDigest : contentDigestOf(content.body);
      const contentDigest =
        actual && (input.contentDigest ?? actual) === actual
          ? actual
          : refuseArtifact('source_digest_mismatch', 'artifact-content');
      const turnId = commandTurnId('artifact.version-commit', input);
      const artifact: Artifact = {
        ...current,
        version: current.version + 1,
        title: input.title,
        summary: input.summary,
        content,
        contentDigest,
        lastMutationRequestId: input.requestId,
        updatedAt: ctx.now,
      };
      acceptArtifactVersion(artifactStore(ctx.tx, input), {
        record: {
          artifact,
          version: { actor: input.actor, threadId: input.threadId, turnId },
        },
        commandKey: `artifact:${artifact.id}:${artifact.version}:${input.requestId}`,
        inputHash: sha256CanonicalJson(committedMeaning(input)),
        referenceId: artifactReferenceItemId(artifact.id, turnId),
        payloadPath: input.payloadPath,
        authentication: input.authentication,
      });
      presentInThread(ctx, input, turnId, artifact);
    },
    beforeCommit: (ctx: StorageReadContext, input: Commit) => {
      if (input.policyGuard) {
        evaluatePolicyHistoryGuardInTx(ctx, input.workspaceId, input.policyGuard);
      }
    },
  },
  introduce: {
    ...shared,
    kind: 'write',
    op: 'history.artifact.introduce',
    lifecycleObjects: ['Turn', 'Item'],
    effects: (_ctx: StorageReadContext, input: Introduce) =>
      presentingEffects(commandTurnId('artifact.introduce', input), input.artifactId),
    validateInput: (payload: unknown) => parseArtifactCommand(IntroduceInput, payload),
    validateOutput: (value: unknown) =>
      value as { artifactId: string; artifactVersion: number; turnId: string; itemId: string },
    answer: {
      requested: (_ctx: StorageReadContext, input: Introduce) =>
        commandTurnId('artifact.introduce', input),
      key: ({ turnId }: { turnId: string }) => turnId,
      project: (tx: StorageReadTx, input: Introduce) => {
        const turnId = commandTurnId('artifact.introduce', input);
        const turn = readTurnRow(tx, ownerOf(input), turnId);
        return {
          artifactId: input.artifactId,
          artifactVersion: input.expectedArtifactVersion,
          turnId: turn?.turn.id ?? refuseArtifact('recovery_required', 'introduced-turn'),
          itemId: artifactReferenceItemId(input.artifactId, turnId),
        };
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'artifact.introduce',
      keyFromInput: (input: Introduce) => ({
        requestId: input.requestId,
        scope: { actor: input.actor, workspaceId: input.workspaceId, threadId: input.threadId },
        semanticInput: {
          artifactId: input.artifactId,
          expectedArtifactVersion: input.expectedArtifactVersion,
        },
        responseKind: 'artifact',
        responseId: commandTurnId('artifact.introduce', input),
      }),
      authorizeReplay: shared.authorize,
      checkPriorEffectOnMiss: (tx: StorageReadTx, input: Introduce) => {
        const turnId = commandTurnId('artifact.introduce', input);
        if (!readTurnRow(tx, ownerOf(input), turnId)) return 'never-happened';
        const id = artifactReferenceItemId(input.artifactId, turnId);
        const shown = readItemEntry(tx, ownerOf(input), id)?.entry;
        return shown &&
          'value' in shown &&
          shown.value.type === 'artifact-reference' &&
          shown.value.artifactVersion === input.expectedArtifactVersion
          ? { repeats: turnId }
          : 'key-used';
      },
    },
    handler: (ctx: StorageWriteContext, input: Introduce): void => {
      requireReceiver(ctx.tx, input);
      const { artifact } = requireArtifactVersion(ctx.tx, input, input.artifactId);
      if (artifact.origin.kind !== 'imported') refuseArtifact('stale', 'artifact-origin');
      if (artifact.version !== input.expectedArtifactVersion)
        refuseArtifact('conflict', 'artifact-version');
      presentInThread(ctx, input, commandTurnId('artifact.introduce', input), artifact);
    },
  },
  /**
   * Keeps what became of a confirmed configuration change, and shows it in the Thread that prepared it.
   *
   * The change has happened, so nothing about the Thread refuses the outcome: an archived Thread does
   * not show it, and the outcome is then an import of the person.
   */
  configurationOutcome: {
    ...shared,
    kind: 'write',
    op: 'history.artifact.configuration-outcome',
    lifecycleObjects: ['Turn', 'Item'],
    effects: (ctx: StorageReadContext, input: ConfigurationOutcome) => {
      const turn = outcomeTurn(ctx.tx, input);
      if (!turn) return [];
      const artifactId = configurationOutcomeArtifactId(input);
      return turn.own
        ? presentingEffects(turn.id, artifactId)
        : [referenceEffect(turn.id, artifactId)];
    },
    validateInput: (payload: unknown) => parseArtifactCommand(ConfigurationOutcomeInput, payload),
    validateOutput: (value: unknown) => value as { artifactId: string; artifactVersion: 1 },
    answer: {
      requested: (_ctx: StorageReadContext, input: ConfigurationOutcome) =>
        configurationOutcomeArtifactId(input),
      key: ({ artifactId }: { artifactId: string }) => artifactId,
      project: (tx: StorageReadTx, input: ConfigurationOutcome) => ({
        artifactId: requireArtifactVersion(tx, input, configurationOutcomeArtifactId(input), 1)
          .artifact.id,
        artifactVersion: 1 as const,
      }),
    },
    receipt: {
      mode: 'required',
      commandName: CONFIGURATION_OUTCOME,
      keyFromInput: (input: ConfigurationOutcome) => ({
        requestId: input.requestId,
        scope: { actor: input.actor, workspaceId: input.workspaceId },
        semanticInput: { title: input.title, contentDigest: contentDigestOf(input.body) },
        responseKind: 'artifact',
        responseId: configurationOutcomeArtifactId(input),
      }),
      authorizeReplay: shared.authorize,
      checkPriorEffectOnMiss: (tx: StorageReadTx, input: ConfigurationOutcome) => {
        const id = configurationOutcomeArtifactId(input);
        if (currentArtifactVersion(tx, id) === null) return 'never-happened';
        const { title, content, contentDigest } = requireArtifactVersion(tx, input, id, 1).artifact;
        return compareWithEarlier(
          id,
          { title, content, contentDigest },
          {
            title: input.title,
            content: { format: 'json', body: input.body },
            contentDigest: contentDigestOf(input.body),
          }
        );
      },
    },
    handler: (ctx: StorageWriteContext, input: ConfigurationOutcome): void => {
      const { actor, body, contentRoot, requestId, threadId, title } = input;
      const owner = ownerOf(input);
      const turn = outcomeTurn(ctx.tx, input);
      const contentDigest = contentDigestOf(body);
      const artifact = createArtifact(
        ctx.tx,
        input,
        {
          artifactId: configurationOutcomeArtifactId(input),
          kind: 'report',
          title,
          content: { format: 'json', body },
          contentDigest,
          origin: turn
            ? { kind: 'turn-output', threadId, turnId: turn.id, requestId }
            : {
                kind: 'imported',
                sourceKind: 'direct-import',
                sourceId: requestId,
                sourceDigest: contentDigest,
                actor,
                requestId,
                recordedAt: ctx.now,
              },
          producer: actor,
          authentication: input.authentication,
        },
        ctx.now
      );
      if (turn?.own) presentInThread(ctx, input, turn.id, artifact);
      else if (turn)
        putItems({ tx: ctx.tx, owner, contentRoot, requestId, now: ctx.now }, turn.id, [
          {
            ...artifactReference(artifact, { owner, threadId, turnId: turn.id, at: ctx.now }),
            // Core wrote the outcome, so the work that shows it has no words from outside because of it.
            ingress: 'core',
          },
        ]);
    },
  },
});
