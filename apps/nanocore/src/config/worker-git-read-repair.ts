import { isDeepStrictEqual } from 'node:util';
import type { ProposeAdministrationConfigurationRequest } from '@openkit/app-api-schemas';
import type { AuthoredAgentConfig } from '@openkit/config-schema';
import { GitFailureExplanationReaderSchema, type Turn } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { applyEdits, modify } from 'jsonc-parser';
import { OperationError } from '../operation-error.js';
import type { WorkerGitReadMaintenanceFacts } from '../policy/workspace-access.js';
import { findAgentEnvironmentPackageSnapshotOffMain } from '../runtime/aep-snapshot-store.js';
import { readEffectiveLaunchOffMain } from '../storage/execution-turn-storage-ops.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { RuntimeConfigFileServiceError } from './runtime-config-files.js';

/*
 * The one change of an Agent that the administration conversation can prepare: its Worker could not
 * fetch a repository, and one network grant of the Agent gets the two rules that a Git read of exactly
 * this repository needs. Everything else in the file of the Agent stays as it is.
 */

/** The request for a repair, or the candidate that came of one. */
export type WorkerGitReadRequest = Extract<
  ProposeAdministrationConfigurationRequest,
  { targetFamily: 'agent' }
>;
type Rule = WorkerGitReadRequest['changes']['rules'][number];

/** What a repair needs to know beside the file of the Agent. */
export interface WorkerGitReadRepairOwner {
  readonly dataRoot: string;
  readonly actor: { readonly userId: string };
  /** Reads a Turn on the current rights of the person who repairs. */
  readonly readTurn: (turn: WorkerGitReadRequest['failure']) => Promise<Turn>;
}

/** The failure never shows a value: it could disclose private configuration or a private Turn. */
function refuse(code = 'configuration_git_read_scope_rejected'): never {
  throw new RuntimeConfigFileServiceError(
    code,
    'This repair of the Git read of a Worker cannot be admitted.',
    409
  );
}

/** A path that the rules of a grant can name exactly: no alias, no second spelling of a segment. */
const REPOSITORY_PATH = /^\/(?:[A-Za-z0-9_~.-]+\/)*[A-Za-z0-9_~.-]+$/;

/** The address of a repository that needs no credential, or null for every other one. */
function plainRepository(address: string | undefined): URL | null {
  if (!address || !URL.canParse(address)) return null;
  const url = new URL(address);
  const isPlain =
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    REPOSITORY_PATH.test(url.pathname) &&
    url.href === address;
  return isPlain ? url : null;
}

/**
 * Proves that a Worker of this Agent failed because it could not fetch a repository, and which one.
 *
 * The record of the failure does not name the repository. So only a Worker with exactly one repository
 * proves which one it was.
 */
async function provenFailure(owner: WorkerGitReadRepairOwner, request: WorkerGitReadRequest) {
  const unproved = () => refuse('configuration_failure_unproved');
  const { workspaceId, threadId, turnId } = request.failure;
  const turn = await owner.readTurn(request.failure).catch((error: unknown) => {
    // A Turn that this person may not read proves nothing to them.
    if (error instanceof OperationError && error.status < 500) return unproved();
    throw error;
  });
  const explanation = GitFailureExplanationReaderSchema.safeParse(turn.error?.explanation);
  if (turn.status !== 'failed' || turn.agentId !== request.targetId || !explanation.success)
    return unproved();
  const launch = await readEffectiveLaunchOffMain(owner.dataRoot, request.failure);
  if (!launch?.launchId || !launch.inputRef) return unproved();
  const { dbPath } = await workspaceTarget(owner.dataRoot, workspaceId, { access: 'read' });
  const kept = await findAgentEnvironmentPackageSnapshotOffMain(
    { workspaceId, databasePath: dbPath },
    { launchId: launch.launchId, snapshotId: launch.inputRef }
  );
  if (
    kept?.turnId !== turnId ||
    kept.threadId !== threadId ||
    kept.launchId !== launch.launchId ||
    kept.agentId !== request.targetId
  )
    return unproved();
  const [input, ...others] = kept.snapshot.workspace.inputs.filter(
    ({ source }) => source.kind === 'git'
  );
  const repository = plainRepository(input?.source.url);
  if (!input || others.length > 0 || !repository) return unproved();
  return {
    repository,
    evidence: {
      launchId: kept.launchId,
      snapshotId: kept.snapshotId,
      snapshotDigest: kept.contentDigest,
      repositoryInputId: input.id,
      explanationDigest: `sha256:${sha256Hex(JSON.stringify(explanation.data))}`,
    },
  };
}

/**
 * Checks one repair against the current file of the Agent and the failure that it names.
 *
 * It writes nothing and grants nothing. Whoever applies the result prepares it again and compares.
 */
export async function prepareWorkerGitReadRepair(
  owner: WorkerGitReadRepairOwner,
  request: WorkerGitReadRequest,
  current: {
    readonly read: { readonly content: string };
    readonly value: AuthoredAgentConfig;
  }
) {
  const { repository, evidence } = await provenFailure(owner, request);
  const { networkGrantId, rules } = request.changes;
  const network = current.value.sandbox?.network ?? [];
  const [grant, ...others] = network.filter(({ id }) => id === networkGrantId);
  if (
    !grant ||
    others.length > 0 ||
    grant.protocol !== 'rest' ||
    !grant.rules ||
    grant.host !== repository.hostname ||
    grant.port !== Number(repository.port || 443)
  )
    return refuse();
  const base = repository.pathname;
  const gitRead: readonly Rule[] = [
    { method: 'GET', path: `${base}/info/refs*` },
    { method: 'POST', path: `${base}/git-upload-pack` },
  ];
  /** A rule that the repair replaces. The Git read of every other repository stays, like the rest. */
  const isOwn = ({ method, path }: Rule): boolean =>
    (method === 'GET' && (path === `${base}/info/refs*` || path === `${base}/info/refs`)) ||
    (method === 'POST' && path === `${base}/git-upload-pack`);
  const besides = (list: readonly Rule[]) => list.filter((rule) => !isOwn(rule));
  if (
    !isDeepStrictEqual(rules.filter(isOwn), gitRead) ||
    !isDeepStrictEqual(besides(rules), besides(grant.rules as readonly Rule[])) ||
    isDeepStrictEqual(rules, grant.rules)
  )
    return refuse();

  // Only these rules change in the text of the operator. Comments and unknown fields stay.
  const place = ['sandbox', 'network', network.indexOf(grant), 'rules'];
  const formattingOptions = { insertSpaces: true, tabSize: 2 };
  const { content: text } = current.read;
  const content = applyEdits(text, modify(text, place, rules, { formattingOptions }));
  const facts: Omit<WorkerGitReadMaintenanceFacts, 'now'> = {
    responsibleUserId: owner.actor.userId,
    agentId: request.targetId,
    networkGrantId: grant.id,
    host: grant.host,
    port: grant.port,
    protocol: grant.protocol,
    repositoryPath: repository.pathname,
    binaries: grant.binaries ?? [],
  };
  return {
    content,
    changes: request.changes,
    before: { networkGrantId: grant.id, rules: grant.rules },
    after: { networkGrantId, rules },
    /** What a delegation of this repair has to allow. */
    facts,
    /** What proved the failure. The candidate keeps it, and its application must find the same. */
    failureEvidence: evidence,
  };
}
