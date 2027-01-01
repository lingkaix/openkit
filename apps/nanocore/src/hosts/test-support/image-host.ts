import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import type { HostObjectStatus } from '@openkit/worker-protocol';
import { SOURCE_BUILD_WORKER_IMAGE } from '../../diagnostics/release-identity.js';
import { prepareDatabases } from '../../storage/boot-preparation.js';
import { ControlStoreWorkerError } from '../../storage/control-store-worker-error.js';
import { shutdownAllCoreStorageClients } from '../../storage/core-write-entry.js';
import {
  readWorkerImageSettlementOffMain,
  recordWorkerImageSettlementOffMain,
} from '../nanohost-desired-objects-storage-ops.js';
import { mutateNanoHostRuntimeTargetOffMain } from '../nanohost-lifecycle.js';
import { createNanoHostObjectExchange } from '../nanohost-object-exchange.js';

const roots: string[] = [];

/** A new directory that `closeImageHosts` removes. */
export function imageHostRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'openkit-presence-'));
  roots.push(root);
  return root;
}

/** Ends the storage of each set-up that the last case opened. */
export async function closeImageHosts(): Promise<void> {
  await shutdownAllCoreStorageClients();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}

export const targetId = 'archive-peer';
export const digest = `sha256:${'f'.repeat(64)}`;

/** The real object exchange over a store of its own, and one connected Host that `sync` speaks for. */
export async function connectedHost(loss?: AbortSignal) {
  const root = imageHostRoot();
  const dataRoot = join(root, 'source');
  await prepareDatabases(dataRoot, {
    freshInitialization: true,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
  });
  const owner = { targetId, identityId: targetId, deploymentId: allocateEntityId('dep') };
  let physicalEpoch = allocateEntityId('hepoch');
  const receiptStoreId = 'e'.repeat(64);
  let generation = 0;
  let connection = {};
  let seq = 0;
  let appliedRevision = 0;
  const session = () => ({ physicalEpoch, receiptStoreId, connectionGeneration: generation });
  const readiness = () => ({ ...owner, ...session(), connectionId: `conn_${generation}` });
  const connect = async () => {
    generation++;
    connection = {};
    seq = 0;
    const observedAt = new Date().toISOString();
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, { kind: 'allocate', ...owner, observedAt });
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'ready',
      ...owner,
      ...session(),
      observedAt,
      ready: true,
      slotCount: 1,
      hostSequence: generation,
      freshEmpty: true,
      predecessorFenced: true,
      liveSandboxes: [],
      liveMounts: [],
    });
  };
  const exchange = createNanoHostObjectExchange({
    now: () => new Date().toISOString(),
    requireExchangeReadiness: readiness,
    readCurrentReadiness: readiness,
    ...(loss && {
      readCurrentReadiness: () => (loss.aborted ? null : readiness()),
      readHostLease: (target: string) =>
        target === targetId ? { physicalEpoch, loss } : undefined,
    }),
    readFallbackTargetId: () => targetId,
    readNativeStorage: () => undefined,
    readCoreDb: () => ({ dataRoot }),
    onReport: () => {},
    readSettledPreparedImage: async (requestId) => {
      const outcome = (await readWorkerImageSettlementOffMain(dataRoot, requestId))?.outcome;
      return outcome?.kind === 'success' ? { digest: outcome.imageDigest } : null;
    },
    settlePreparedImage: async ({ objectId: requestId, meta, outcome, timeoutMs }) => {
      const settlement = { ...meta, requestId, outcome };
      await recordWorkerImageSettlementOffMain(dataRoot, { targetId, settlement }, { timeoutMs });
    },
  });
  const sync = async (...objects: HostObjectStatus[]) => {
    const reply = await exchange.exchange(
      connection,
      Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          session: session(),
          seq: ++seq,
          appliedRevision,
          health: { status: 'healthy', ownerReviewLagMs: 0 },
          objects,
        })
      )
    );
    appliedRevision = reply.revision;
    return reply.objects;
  };
  const read = (id: string) => exchange.readDesiredObject(targetId, id);
  /** Another process of the Host takes the place of this one. It starts with an empty store. */
  const replaceProcess = async () => {
    const observedAt = new Date().toISOString();
    const closed = { closedGeneration: generation, authoritativeGeneration: null };
    const change = (input: Parameters<typeof mutateNanoHostRuntimeTargetOffMain>[1]) =>
      mutateNanoHostRuntimeTargetOffMain(dataRoot, input);
    await change({ kind: 'close', targetId, ...closed, observedAt });
    const expectedPhysicalEpoch = physicalEpoch;
    await change({ kind: 'lease-expired', targetId, expectedPhysicalEpoch, observedAt });
    physicalEpoch = allocateEntityId('hepoch');
    appliedRevision = 0;
    await connect();
    await sync();
  };
  await connect();
  await sync();
  return {
    root,
    dataRoot,
    exchange,
    sync,
    connect,
    replaceProcess,
    read,
    readiness,
  };
}

/** What a Host does for an image: it fetches it by its name, looks it up by its digest, and inspects it. */
export type ImageStep = 'fetch' | 'acquire' | 'inspect';

/**
 * A Host that answers every image request, with success unless the case says otherwise. `asked` holds
 * each new request once.
 */
export function answeringHost({ sync }: Pick<Awaited<ReturnType<typeof connectedHost>>, 'sync'>) {
  const asked: ImageStep[] = [];
  const ids = new Map<string, ImageStep>();
  let reports: HostObjectStatus[] = [];
  let running: string[] = [];
  return {
    asked,
    /** The steps that Core told the Host to do in the last exchange. */
    get wanted() {
      return running.map((id) => ids.get(id));
    },
    /** The ID of the request for this step. */
    idOf: (step: ImageStep) => [...ids].find(([, of]) => of === step)?.[0] ?? '',
    /** The step that the Host does not answer yet. */
    holds: undefined as ImageStep | undefined,
    /** The step that the Host refuses for good. */
    refuses: undefined as ImageStep | undefined,
    /** Runs before the Host tells Core that a step ended. */
    beforeEnd: (_step: ImageStep): void => {},
    /** One exchange: reports what the Host has, and takes what Core wants. */
    async exchange() {
      const wanted = await sync(...reports);
      running = wanted.flatMap(({ id, kind, want }) =>
        kind === 'image' && want === 'run' ? [id] : []
      );
      reports = wanted.flatMap((object): HostObjectStatus[] => {
        if (object.kind !== 'image') return [];
        // The Host keeps what it did until Core has it.
        if (object.want === 'absent') return reports.filter(({ id }) => id === object.id);
        if (object.want !== 'run') return [];
        const { id, kind, spec } = object;
        const step: ImageStep =
          spec.operation === 'acquire' && !spec.imageReference.startsWith('sha256:')
            ? 'fetch'
            : (spec.operation as 'acquire' | 'inspect');
        if (!ids.has(id)) asked.push(step);
        ids.set(id, step);
        if (step === this.holds) return [{ id, kind, phase: 'queued', waitsFor: ['exec:pull'] }];
        this.beforeEnd(step);
        if (step === this.refuses) {
          const cause = `image.${step === 'inspect' ? 'inspect result invalid' : 'acquire failed'}`;
          return [{ id, kind, phase: 'failed', attempt: 1, residue: 'none', cause }];
        }
        const result = step === 'inspect' ? inspection : { digest };
        return [{ id, kind, phase: 'succeeded', attempt: 1, result }];
      });
    },
    async work<T>(end: Promise<T>): Promise<T> {
      let open = true;
      const close = () => {
        open = false;
      };
      end.then(close, close);
      while (open) {
        await this.exchange();
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return end;
    },
    /** Core learns that the Host dropped what it no longer has to keep. */
    async forgets() {
      await this.exchange();
      await this.exchange();
    },
  };
}
export const inspection = {
  digest,
  platform: { os: 'linux', architecture: 'amd64' },
  releaseIdentity: null,
  storageLayout: {
    ...{ family: 'codex', version: '1', uid: 1000, gid: 1000, workingDirectory: '/workspace' },
    platform: { os: 'linux', architecture: 'amd64' },
    targets: [{ target: '/home/agent/.codex' }],
  },
};
/** What a read or a write gets when storage has no time for it. */
export const noAnswer = () => new ControlStoreWorkerError('busy', 'not-committed');
