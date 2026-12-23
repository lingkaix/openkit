import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import type { Turn } from '@openkit/protocol';
import { WORKER_ADAPTER_SUPPLY_FORMS, workerSessionInputPaths } from '@openkit/worker-protocol';
import type { ResolvedAgentManifest } from '../agents/setup-resolver.js';
import { readWorkerSkillOffMain } from '../catalog/supply-storage.js';
import { OperationError } from '../operation-error.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { CORE_CALLER } from '../storage/storage-caller.js';

type SuppliedSkill = AgentEnvironmentPackage['supply']['skills'][number];

/** One entry of a Skill as it goes to the Sandbox. A parent directory always comes before its entries. */
export interface WorkerSupplyFile {
  readonly relativePath: string;
  /** Null for a directory. */
  readonly body: Buffer | null;
  readonly executable: boolean;
}

/** The Skills of one Turn: what its package says about them, and their files. */
export interface WorkerSkills {
  readonly skills: readonly SuppliedSkill[];
  readonly files: readonly WorkerSupplyFile[];
}

const ADAPTERS = Object.entries(WORKER_ADAPTER_SUPPLY_FORMS)
  .filter(([, forms]) => forms.includes('skill-filesystem-copy'))
  .map(([adapter]) => adapter);

/**
 * Resolves the Skills that an Agent names into exact versions and their files for one Turn.
 *
 * The Catalog of the Workspace holds the versions, and the Worker checks the digest of what arrived. A
 * Skill that is missing keeps the Worker from starting, because the Agent counts on it.
 */
export async function readWorkerSkills(
  dataRoot: string,
  turn: Pick<Turn, 'skillSelections'> & { readonly workspaceId: string; readonly launchId: string },
  manifest: Pick<ResolvedAgentManifest, 'runtime' | 'skills'>,
  signal: AbortSignal
): Promise<WorkerSkills> {
  const { supplyRoot, supplyRelativePath } = workerSessionInputPaths(turn.launchId);
  const named = manifest.skills ?? [];
  if (named.length > 0 && !ADAPTERS.includes(manifest.runtime.adapter))
    throw new OperationError(
      'worker-skill-unsupported',
      `This Agent uses Skills, which the adapter ${manifest.runtime.adapter} cannot take.`,
      409
    );
  // The setup of the Agent can lose a Skill between the choice of the person and the start.
  const lost = turn.skillSelections?.find(
    (choice) => !named.some(({ id }) => id === choice.skillId)
  );
  if (lost)
    throw new OperationError(
      'worker-skill-unavailable',
      `This work asks for the Skill ${lost.skillId}, which the setup of its Agent no longer includes.`,
      409
    );
  const skills: SuppliedSkill[] = [];
  const files: WorkerSupplyFile[] = [];
  for (const { id, digest: setupDigest } of named) {
    const runDigest = turn.skillSelections?.find(({ skillId }) => skillId === id)?.digest;
    const read = await readWorkerSkillOffMain(dataRoot, {
      caller: CORE_CALLER,
      workspaceId: turn.workspaceId,
      entryId: id,
      runDigest,
      setupDigest,
      signal,
    }).catch((error: unknown) => {
      const known = error instanceof OperationError || error instanceof ControlStoreWorkerError;
      if (known && !signal.aborted)
        throw new OperationError(
          'worker-skill-unavailable',
          `This Agent uses the Skill ${id}, which this Workspace cannot supply. ${error.message}`,
          409,
          { cause: error }
        );
      throw error;
    });
    const { version, selectionSource, pinAuditRef } = read;
    const { baseDigest, pluginMemberKey, pluginVersionDigest } = version.provenance;
    const targetPath = `${supplyRoot}/${id}`;
    skills.push({
      id,
      version: version.publisherVersion ?? version.digest,
      sourceRef: `catalog:skill:${id}:${version.digest}`,
      target: targetPath,
      integrity: { sha256: version.digest },
      materialization: { kind: 'filesystem-copy', targetPath },
      allowedRuntimeAdapters: [...ADAPTERS],
      allowedWorkspaceScopes: ['workspace'],
      policyRefIds: [],
      reviewStatus: 'approved',
      secretRefIds: [],
      digestFormat: version.digestFormat,
      inventory: version.inventory,
      lineage: {
        baseDigest,
        pluginMemberKey,
        pluginVersionDigest,
        ...(pinAuditRef ? { pinAuditRef } : {}),
      },
      selectionSource,
    });
    for (const { path, kind, content } of read.files)
      files.push({
        relativePath: `${supplyRelativePath}/${id}/${path}`,
        body: kind === 0 ? null : Buffer.from(content ?? []),
        executable: kind === 2,
      });
  }
  return { skills, files };
}
