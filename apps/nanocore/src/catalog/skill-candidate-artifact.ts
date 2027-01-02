import { createHash } from 'node:crypto';
import { CatalogTreeFileSchema } from '@openkit/app-api-schemas';
import {
  type ActorRef,
  ArtifactSchema,
  type ArtifactVersionRecord,
  responsibleUserIdForActor,
  workspaceIdForOwner,
} from '@openkit/protocol';
import { type Actor, readCoreAuthorityOffMain } from '../auth/identity.js';
import { resolveWorkspaceAuthoritySnapshot } from '../auth/workspace-membership-context.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { openArtifactContent } from '../files/artifacts.js';
import type { ThreadAccessEntry } from '../history/thread-access.js';
import { mayUseThread } from '../history/thread-access.js';
import { getThreadAudience, getTurnMetadata, workspaceHistory } from '../history/work-history.js';
import { readArtifact } from '../history/workspace-artifacts.js';
import { isWorkspaceOperationAuthorized } from '../policy/operation-authorizer.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import { type CatalogTreeFile, validateCatalogTree } from './resource-catalog.js';

type Artifact = ArtifactVersionRecord['artifact'];

/** Bounds JSON framing and escaped paths as well as the independently bounded 16 MiB tree. */
export const MAX_SKILL_CANDIDATE_ARTIFACT_BYTES = 64 * 1024 * 1024;

/** Exact retained source selected by the candidate command in its addressed Workspace. */
export interface SkillCandidateArtifactSelection {
  /** Addressed Workspace; the command separately binds this to its destination. */
  readonly workspaceId: string;
  /** Existing Artifact identity, never a locator or host path. */
  readonly artifactId: string;
  /** Exact retained source version chosen by the caller. */
  readonly version: number;
  /** Expected original-byte digest, independently verified before decoding. */
  readonly contentDigest: string;
}

/** Validated candidate input and truthful source attribution; this grants no publication authority. */
export interface SkillCandidateArtifactInput {
  /** Complete proposed transport tree checked by the shared Catalog validator. */
  readonly tree: readonly CatalogTreeFile[];
  /** Existing openkit-tree-v1 identity; no parallel tree digest is introduced. */
  readonly digest: string;
  /** Original retained Artifact attribution, independent of submission authority. */
  readonly source: SkillCandidateArtifactSelection & { readonly origin: Artifact['origin'] };
  /** Provable selected-version producer, or null; never substitute the submitter. */
  readonly producer: ActorRef | null;
  /** Selected-version publication facts, absent for a direct import. */
  readonly producingTurn: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly agentId: string | null;
    readonly triggerActor: ActorRef;
  } | null;
  /** Current authenticated public caller; this is not Worker attribution. */
  readonly submitter: ActorRef;
}

/** Off-Main authority inputs for Skill candidate Artifact access checks. */
export interface SkillCandidateArtifactAccessInput {
  readonly dataRoot: string;
  readonly caller: StorageCaller;
  readonly actor: Actor;
  readonly selection: Pick<SkillCandidateArtifactSelection, 'workspaceId' | 'artifactId'>;
  readonly destination?: 'workspace-skill' | undefined;
  readonly runtimeConfig?: Pick<RuntimeConfigManager, 'current'> | undefined;
  readonly entry?: ThreadAccessEntry | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Safe source-admission failure without retained bytes, locators or untrusted diagnostics. */
export class SkillCandidateArtifactError extends Error {
  /** HTTP projection for the existing native command error adapter. */
  public readonly status: number;

  /** Constructs one bounded source error. */
  public constructor(
    public readonly code: 'source_unavailable' | 'stale' | 'invalid_request',
    options?: ErrorOptions
  ) {
    super(
      code === 'stale'
        ? 'Selected Skill Artifact changed.'
        : code === 'invalid_request'
          ? 'Skill Artifact input is invalid.'
          : 'Skill Artifact is unavailable.',
      options
    );
    this.name = 'SkillCandidateArtifactError';
    this.status = code === 'stale' ? 409 : code === 'invalid_request' ? 400 : 503;
  }
}

async function personalWorkspaceIdForUser(
  dataRoot: string,
  userId: string
): Promise<string | null> {
  const snapshot = resolveWorkspaceAuthoritySnapshot(dataRoot);
  if (snapshot?.users[userId]) {
    return snapshot.users[userId]?.personalWorkspaceId ?? null;
  }
  const authority = await readCoreAuthorityOffMain(dataRoot, {
    dataRoot,
    mode: 'none',
    extraUserIds: [userId],
  });
  return authority.authority.users[userId]?.personalWorkspaceId ?? null;
}

/** Checks current source and destination audiences off Main without re-admitting candidate bytes. */
export async function requireSkillCandidateArtifactAccess(
  input: SkillCandidateArtifactAccessInput
): Promise<Artifact> {
  try {
    if (
      !isWorkspaceOperationAuthorized(
        { dataRoot: input.dataRoot },
        input.actor,
        input.selection.workspaceId,
        {
          mutating: false,
          policyOperation: 'artifact.read',
        }
      )
    ) {
      throw new SkillCandidateArtifactError('source_unavailable');
    }
    const scope = {
      ...workspaceHistory(input.dataRoot, input.selection.workspaceId, input.caller),
      ...(input.signal ? { signal: input.signal } : {}),
    };
    const record = await readArtifact(scope, input.selection.artifactId, null);
    const artifact = ArtifactSchema.parse(record.artifact);
    if (artifact.origin.kind === 'turn-output') {
      const coreScope = {
        ...workspaceHistory(input.dataRoot, input.selection.workspaceId, CORE_CALLER),
        ...(input.signal ? { signal: input.signal } : {}),
      };
      const audience = await getThreadAudience(coreScope, artifact.origin.threadId);
      if (!audience) {
        throw new SkillCandidateArtifactError('source_unavailable');
      }
      if (input.runtimeConfig && input.entry) {
        if (
          !mayUseThread(
            { dataRoot: input.dataRoot, runtimeConfig: input.runtimeConfig },
            input.entry,
            input.selection.workspaceId,
            audience,
            'thread.read'
          )
        ) {
          throw new SkillCandidateArtifactError('source_unavailable');
        }
      }
      if (input.destination === 'workspace-skill' && audience.thread.visibility !== 'workspace') {
        const ownerUserId = audience.thread.privateOwnerUserId;
        const ownerPersonalWorkspaceId = ownerUserId
          ? await personalWorkspaceIdForUser(input.dataRoot, ownerUserId)
          : null;
        // Administrator readability does not disclose a private origin to shared supply.
        if (
          !(
            audience.workspaceKind === 'personal' &&
            ownerUserId &&
            ownerPersonalWorkspaceId !== null &&
            input.selection.workspaceId === ownerPersonalWorkspaceId
          )
        ) {
          throw new SkillCandidateArtifactError('source_unavailable');
        }
      }
    }
    return artifact;
  } catch (error) {
    if (error instanceof SkillCandidateArtifactError) throw error;
    throw new SkillCandidateArtifactError('source_unavailable', { cause: error });
  }
}

async function readBoundedUtf8Body(
  stream: AsyncIterable<Uint8Array | string>,
  maxBytes: number
): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
    total += buffer.byteLength;
    if (total > maxBytes) {
      throw new SkillCandidateArtifactError('invalid_request');
    }
    chunks.push(buffer);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  } catch (cause) {
    throw new SkillCandidateArtifactError('invalid_request', { cause });
  }
}

/**
 * Reads one exact authorized retained JSON Artifact off Main without creating a version or candidate.
 * The native command must bind selection.workspaceId to its own addressed catalog Workspace.
 */
export async function readSkillCandidateArtifact(
  input: Omit<SkillCandidateArtifactAccessInput, 'selection'> & {
    readonly selection: SkillCandidateArtifactSelection;
  }
): Promise<SkillCandidateArtifactInput> {
  const selection = { ...input.selection };
  const scope = {
    ...workspaceHistory(input.dataRoot, selection.workspaceId, input.caller),
    ...(input.signal ? { signal: input.signal } : {}),
  };
  try {
    const readSelected = async () => {
      if (
        !isWorkspaceOperationAuthorized(
          { dataRoot: input.dataRoot },
          input.actor,
          selection.workspaceId,
          {
            mutating: true,
            policyOperation: 'workspace.write',
          }
        )
      ) {
        throw new SkillCandidateArtifactError('source_unavailable');
      }
      const current = await requireSkillCandidateArtifactAccess({ ...input, selection });
      if (selection.version > current.version) throw new SkillCandidateArtifactError('stale');
      const retained = await readArtifact(scope, selection.artifactId, selection.version);
      const { artifact } = retained;
      if (artifact.contentDigest !== selection.contentDigest) {
        throw new SkillCandidateArtifactError('stale');
      }
      if (
        artifact.content.format !== 'json' &&
        !(artifact.content.format === 'file' && artifact.content.mediaType === 'application/json')
      ) {
        throw new SkillCandidateArtifactError('source_unavailable');
      }
      return retained;
    };
    const selected = await readSelected();
    const { artifact, version } = selected;
    let body: string;
    if (artifact.content.format === 'file') {
      if (artifact.content.byteLength > MAX_SKILL_CANDIDATE_ARTIFACT_BYTES) {
        throw new SkillCandidateArtifactError('invalid_request');
      }
      const stream = await openArtifactContent(scope, selected);
      body = await readBoundedUtf8Body(stream, MAX_SKILL_CANDIDATE_ARTIFACT_BYTES);
    } else {
      body = artifact.content.body;
    }
    if (Buffer.byteLength(body, 'utf8') > MAX_SKILL_CANDIDATE_ARTIFACT_BYTES) {
      throw new SkillCandidateArtifactError('invalid_request');
    }
    const contentDigest = `sha256:${createHash('sha256').update(body, 'utf8').digest('hex')}`;
    if (contentDigest !== artifact.contentDigest) {
      throw new SkillCandidateArtifactError('source_unavailable');
    }
    let tree: CatalogTreeFile[];
    let digest: string;
    try {
      // JSON cannot carry undefined: optional keys are absent or have their validated value.
      tree = CatalogTreeFileSchema.array().max(1024).parse(JSON.parse(body)) as CatalogTreeFile[];
      digest = validateCatalogTree(tree).digest;
    } catch (cause) {
      throw new SkillCandidateArtifactError('invalid_request', { cause });
    }
    let producer: ActorRef | null = null;
    let producingTurn: SkillCandidateArtifactInput['producingTurn'] = null;
    if (version.threadId === null || version.turnId === null) {
      producer = version.actor;
    } else {
      const coreScope = {
        ...workspaceHistory(input.dataRoot, selection.workspaceId, CORE_CALLER),
        ...(input.signal ? { signal: input.signal } : {}),
      };
      const turn = await getTurnMetadata(coreScope, version.turnId);
      if (turn.threadId !== version.threadId) {
        throw new SkillCandidateArtifactError('source_unavailable');
      }
      producingTurn = {
        workspaceId: workspaceIdForOwner(turn.owner),
        threadId: turn.threadId,
        turnId: turn.id,
        agentId: turn.agentId ?? null,
        triggerActor: turn.triggerActor,
      };
      if (turn.agentId) {
        producer = {
          kind: 'agent',
          id: turn.agentId,
          responsibleUserId: responsibleUserIdForActor(turn.triggerActor),
        };
        // Later manual revisions belong to their author, not the original Worker's Turn.
      } else if (artifact.version > 1) {
        producer = version.actor;
      }
    }
    const confirmed = await readSelected();
    if (
      JSON.stringify(confirmed.artifact.content) !== JSON.stringify(artifact.content) ||
      JSON.stringify(confirmed.artifact.origin) !== JSON.stringify(artifact.origin) ||
      JSON.stringify(confirmed.version) !== JSON.stringify(version)
    ) {
      throw new SkillCandidateArtifactError('source_unavailable');
    }
    return {
      tree,
      digest,
      source: { ...selection, origin: artifact.origin },
      producer,
      producingTurn,
      submitter: { kind: 'user', id: input.actor.userId },
    };
  } catch (error) {
    if (error instanceof SkillCandidateArtifactError) throw error;
    throw new SkillCandidateArtifactError('source_unavailable', { cause: error });
  }
}
