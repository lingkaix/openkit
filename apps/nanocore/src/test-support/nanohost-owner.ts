import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MessageChannel, Worker } from 'node:worker_threads';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { onTestFinished } from 'vitest';
import type {
  ControlNanoHostTransportInput,
  ControlNanoHostTransportResult,
} from '../auth/nanohost-transport-codecs.js';
import {
  getNanoHostTransportTokenRecord,
  isNanoHostTransportIdentityActive,
} from '../auth/nanohost-transport-token-store.js';
import { isRc2SandboxIngressSealed } from '../runtime/nanohost-harness-records.js';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target-records.js';
import { readAdmittedWorkerImageEnvironment } from '../runtime/worker-image-settlements-records.js';
import {
  type NanoHostRuntimeTargetEpochKernel,
  type NanoHostRuntimeTargetEpochStore,
  transitionNanoHostRuntimeTarget,
  vaultEpochFenceOccurrence,
} from '../storage/nanohost-epoch-invalidation.js';
import {
  inspectNanoHostRuntimeTargetTransition,
  type NanoHostRuntimeTargetTransition,
  readNanoHostEpochInvalidation,
} from '../storage/nanohost-epoch-invalidation-native.js';
import { prepareNanoHostRuntimeTargetTransition } from '../storage/nanohost-epoch-transition-prep.js';
import type { NanoHostEpochInvalidation, NanoHostEpochReceipt } from '../storage/nanohost-port.js';
import {
  type AdmittedNanoHostTransportStorage,
  transitionAdmittedNanoHostRuntimeTarget,
} from '../storage/nanohost-transport-owner.js';
import type {
  ControlRuntimeTargetInput,
  ControlRuntimeTargetResult,
} from '../storage/runtime-target-codecs.js';
import { type StorageResult, storageRequestId } from '../storage/storage-owner.js';
import { TEST_CREATE_RECEIPT_STORE_ID } from './stock-nanohost-peer.js';

type TestRuntimeTargetTransitionInput =
  | Exclude<ControlRuntimeTargetInput, { kind: 'ready' }>
  | (Omit<Extract<ControlRuntimeTargetInput, { kind: 'ready' }>, 'receiptStoreId'> & {
      readonly receiptStoreId?: string;
    });

type HarnessTuple = Parameters<AdmittedNanoHostTransportStorage['owner']['harnessLifecycle']>[0];
type LocalTransportTuple = Exclude<
  ControlNanoHostTransportInput,
  { kind: 'lifecycle-audit' | 'decommission-audit' }
>;

type Command =
  | { kind: 'begin'; input: Parameters<NanoHostRuntimeTargetEpochStore['beginEpochRetirement']>[0] }
  | { kind: 'stage'; input: NanoHostEpochInvalidation }
  | { kind: 'settle'; input: NanoHostEpochReceipt }
  | { kind: 'target'; input: NanoHostRuntimeTargetTransition }
  | { kind: 'transport'; input: LocalTransportTuple }
  | { kind: 'harness'; input: HarnessTuple }
  | { kind: 'reopen' };

function ready<Value>(value: Value) {
  return { state: 'ready', value } as const;
}

/** The product `nanohost.image-environment` snapshot: confirmed defaults, and audience rows when asked. */
function readFixtureImageEnvironment(
  sqlite: Database.Database,
  input: {
    readonly imageDigest: string | null;
    readonly inputDigest: string;
    readonly mode: 'defaults' | 'audience';
  }
) {
  let digest = input.imageDigest;
  if (!digest) {
    const matches = drizzle(sqlite).all<{ imageDigest: string }>(
      sql`SELECT DISTINCT image_digest AS imageDigest FROM worker_image_settlements WHERE input_digest=${input.inputDigest} AND outcome='success' AND native_environment_json IS NOT NULL LIMIT 2`
    );
    if (matches.length === 1) digest = matches[0]!.imageDigest;
  }
  const defaults = digest ? readAdmittedWorkerImageEnvironment({ sqlite }, digest) : null;
  const rows =
    !defaults || input.mode !== 'audience'
      ? []
      : (drizzle(
          sqlite
        ).all(sql`SELECT b.schema_version AS schemaVersion, h.schema_version AS harnessSchemaVersion, b.workspace_id AS workspaceId, b.thread_id AS threadId, b.participant_state AS participantState, b.cleanup_state AS cleanupState, h.lifecycle_state AS harnessState, s.lifecycle_state AS sandboxState, t.ready AS targetReady, t.physical_epoch AS physicalEpoch, s.origin_physical_epoch AS originEpoch,
        b.native_environment_json AS environment, b.native_environment_applied AS applied FROM harness_residency b JOIN harness_instance_records h ON h.harness_instance_id = b.harness_instance_id LEFT JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = h.sandbox_runtime_id LEFT JOIN nanohost_runtime_targets t ON t.target_id = s.runtime_target_id WHERE b.native_environment_json IS NOT NULL`) as {
          schemaVersion: unknown;
          harnessSchemaVersion: unknown;
          workspaceId: string;
          threadId: string;
          participantState: string | null;
          cleanupState: string;
          harnessState: string;
          sandboxState: string | null;
          targetReady: number | null;
          physicalEpoch: string | null;
          originEpoch: string | null;
          environment: string;
          applied: number;
        }[]);
  return { defaults, rows };
}

interface NanoHostFixtureOwner {
  readonly storage: AdmittedNanoHostTransportStorage;
  readonly sqlite: Database.Database;
  transition(input: TestRuntimeTargetTransitionInput): Promise<ControlRuntimeTargetResult>;
  reopen(): Promise<void>;
  setup(write: (sqlite: Database.Database) => void): void;
}

/** Opens the real extension baseline with a query-only caller and a FULL native fixture worker. */
export function openNanoHostTestOwner(): NanoHostFixtureOwner {
  const root = mkdtempSync(join(tmpdir(), 'openkit-split-nanohost-test-'));
  const path = join(root, 'server/extensions/nanohost/state.sqlite');
  mkdirSync(dirname(path), { recursive: true });
  const initial = new Database(path);
  try {
    initial.pragma('journal_mode = WAL');
    initial.pragma('foreign_keys = ON');
    migrate(drizzle(initial), {
      migrationsFolder: fileURLToPath(
        new URL('../../drizzle/extensions/nanohost/', import.meta.url)
      ),
    });
  } finally {
    initial.close();
  }
  const openReader = () => new Database(path, { fileMustExist: true, readonly: true });
  let reader = openReader();
  const worker = new Worker(
    `
    const { parentPort, workerData } = require('node:worker_threads');
    (async () => {
      const Database = require(workerData.sqlite);
      const [epoch, transport, harness, harnessCodecs,receipts] = await Promise.all(workerData.modules.map(name => import(name)));
      const open = () => {
        const sqlite = new Database(workerData.path, { fileMustExist: true });
        sqlite.pragma('foreign_keys = ON');
        sqlite.pragma('synchronous = FULL');
        return sqlite;
      };
      let sqlite = open();
      parentPort.on('message', ({ command, port }) => {
        try {
          let value;
          if (command.kind === 'reopen') {
            sqlite.close();
            sqlite = open();
          } else {
            value = sqlite.transaction(() => {
              switch (command.kind) {
                case 'begin': return epoch.beginNanoHostEpochRetirement(sqlite, command.input);
                case 'stage': return epoch.stageNanoHostEpochInvalidation(sqlite, command.input);
                case 'settle': return epoch.settleNanoHostEpochInvalidation(sqlite, command.input);
                case 'target': return epoch.applyNanoHostRuntimeTargetMutation(sqlite, command.input,receipts.CONTROL_RECEIPT_WRITERS);
                case 'transport': return transport.applyNanoHostTransportMutation(sqlite, command.input);
                case 'harness': return harness.applyControlHarnessLifecycle(
                  { sqlite }, harnessCodecs.ControlHarnessLifecycleInputSchema.nanoHostLocal.parse(command.input)
                );
              }
            }).immediate();
          }
          port.postMessage({ ok: true, value });
        } catch (error) {
          port.postMessage({ ok: false, message: error.message, code: error.code });
        } finally {
          port.close();
        }
      });
    })().catch(error => { process.nextTick(() => { throw error; }); });
    `,
    {
      eval: true,
      workerData: {
        path,
        sqlite: createRequire(import.meta.url).resolve('better-sqlite3'),
        modules: [
          new URL('../../dist/storage/nanohost-epoch-invalidation-native.js', import.meta.url).href,
          new URL('../../dist/auth/nanohost-transport-native.js', import.meta.url).href,
          new URL('../../dist/storage/harness-lifecycle-native.js', import.meta.url).href,
          new URL('../../dist/storage/harness-lifecycle-codecs.js', import.meta.url).href,
          new URL('../../dist/storage/receipt-table-writes.js', import.meta.url).href,
        ],
      },
    }
  );
  onTestFinished(async () => {
    await worker.terminate();
    if (reader.open) reader.close();
    rmSync(root, { recursive: true, force: true });
  });

  function submit<Value>(command: Command): Promise<Value> {
    const { port1, port2 } = new MessageChannel();
    return new Promise<Value>((resolve, reject) => {
      const remove = () => {
        port1.close();
        worker.off('error', fail);
        worker.off('exit', exited);
      };
      const fail = (error: Error) => {
        remove();
        reject(error);
      };
      const exited = () =>
        fail(new Error('NanoHost fixture worker exited before its acknowledgement.'));
      worker.once('error', fail);
      worker.once('exit', exited);
      port1.once('message', (reply) => {
        remove();
        if (reply.ok) resolve(reply.value as Value);
        else reject(Object.assign(new Error(reply.message), { code: reply.code }));
      });
      worker.postMessage({ command, port: port2 }, [port2]);
    });
  }

  const epoch: NanoHostRuntimeTargetEpochStore = {
    inspectRuntimeTargetTransition: async (input) =>
      inspectNanoHostRuntimeTargetTransition(reader, input),
    readEpochInvalidation: async (requestId) =>
      ready(readNanoHostEpochInvalidation(reader, requestId)),
    beginEpochRetirement: async (input) => ready(await submit<void>({ kind: 'begin', input })),
    stageEpochInvalidation: async (input) => ready(await submit<void>({ kind: 'stage', input })),
    settleEpochInvalidation: async (input) => ready(await submit<void>({ kind: 'settle', input })),
    mutateRuntimeTarget: (input) =>
      submit<StorageResult<'nanohost', ControlRuntimeTargetResult>>({ kind: 'target', input }),
  };

  // These fixtures exercise the native store. The real Core deciding transaction has its own suites.
  const receipts = new Map<string, NanoHostEpochReceipt>();
  const kernel: NanoHostRuntimeTargetEpochKernel = {
    async reserveHolderIntent(placement) {
      const occurrence = vaultEpochFenceOccurrence(placement);
      const target = {
        runtimeTargetId: placement.runtimeTargetId,
        physicalEpoch: placement.physicalEpoch,
        holderReceiptIds: [],
      };
      return ready({
        ...occurrence,
        requestId: storageRequestId(occurrence),
        expectedGeneration: placement.generation,
        inputDigest: sha256CanonicalJson(target),
        target,
      });
    },
    async inspectNanoHostEpochFence(intent) {
      const receipt = receipts.get(intent.requestId);
      return ready(receipt ? { state: 'settled', receipt } : { state: 'absent' });
    },
    async fenceNanoHostEpoch(intent) {
      const result = { fencedHolderReceiptIds: [] };
      const receipt = {
        intent,
        result,
        disposition: 'applied' as const,
        receiptDigest: sha256CanonicalJson({ intent, result }),
      };
      receipts.set(intent.requestId, receipt);
      return ready({ state: 'settled', receipt });
    },
  };
  const storage: AdmittedNanoHostTransportStorage = {
    kernel,
    owner: {
      readSnapshot: async (queryName, params) => {
        const name = queryName as string;
        if (name === 'nanohost.available') {
          return reader.open
            ? ready(true)
            : { state: 'unavailable', owner: 'nanohost', reason: 'recovery-required' };
        }
        if (name === 'nanohost.transport-identity') {
          const [identityId, deploymentId] = params as readonly [string, string];
          return ready(
            isNanoHostTransportIdentityActive({ sqlite: reader }, identityId, deploymentId)
          );
        }
        if (name === 'nanohost.transport-token') {
          const query = params as { readonly mode?: string; readonly tokenId?: string };
          if (query.mode !== 'by-id' || !query.tokenId)
            return { state: 'unavailable', owner: 'nanohost', reason: 'recovery-required' };
          return ready(getNanoHostTransportTokenRecord({ sqlite: reader }, query.tokenId));
        }
        if (name === 'nanohost.fencing-target') {
          const [identityId] = params as readonly [string];
          const rows = reader
            .prepare(
              `SELECT target_id AS targetId FROM nanohost_runtime_targets
               WHERE identity_id = ? LIMIT 2`
            )
            .all(identityId) as { targetId: string }[];
          if (rows.length === 0) return ready(null);
          if (rows.length !== 1) throw new Error('Ambiguous NanoHost fencing target.');
          const target = getNanoHostRuntimeTarget({ sqlite: reader }, rows[0]!.targetId);
          if (!target || target.identityId !== identityId)
            throw new Error('NanoHost fencing identity changed.');
          return ready({
            targetId: target.targetId,
            connectionGeneration: target.connectionGeneration,
          });
        }
        if (name === 'nanohost.transport-delivery') {
          const [tokenId] = params as readonly [string];
          const token = getNanoHostTransportTokenRecord({ sqlite: reader }, tokenId);
          if (
            !token ||
            !isNanoHostTransportIdentityActive(
              { sqlite: reader },
              token.ownerNanoHostIdentityId,
              token.deploymentId
            )
          )
            return ready(null);
          const row = reader
            .prepare(
              'SELECT COUNT(*) AS count FROM nanohost_transport_tokens WHERE owner_nanohost_identity_id = ? AND deployment_id = ?'
            )
            .get(token.ownerNanoHostIdentityId, token.deploymentId) as { count: number };
          return ready({ token, issuanceGeneration: row.count });
        }
        if (name === 'nanohost.ingress-sealed') {
          const sealed = params as { readonly incarnationId: string };
          return ready(isRc2SandboxIngressSealed({ sqlite: reader }, sealed.incarnationId));
        }
        if (name === 'nanohost.image-environment') {
          const [input] = params as readonly [
            {
              readonly imageDigest: string | null;
              readonly inputDigest: string;
              readonly mode: 'defaults' | 'audience';
            },
          ];
          return ready(readFixtureImageEnvironment(reader, input));
        }
        if (name === 'nanohost.runtime-target') {
          const target = params as { readonly targetId?: string };
          if (target.targetId)
            return ready(getNanoHostRuntimeTarget({ sqlite: reader }, target.targetId));
          const rows = reader
            .prepare('SELECT target_id AS targetId FROM nanohost_runtime_targets LIMIT 2')
            .all() as { targetId: string }[];
          if (rows.length === 0) return ready(null);
          if (rows.length > 1)
            return { state: 'unavailable', owner: 'nanohost', reason: 'corrupt' };
          return ready(getNanoHostRuntimeTarget({ sqlite: reader }, rows[0]!.targetId));
        }
        return { state: 'unavailable', owner: 'nanohost', reason: 'recovery-required' };
      },
      readIngressSealed: async (incarnationId) =>
        ready(isRc2SandboxIngressSealed({ sqlite: reader }, incarnationId)),
      readRuntimeTarget: async (targetId) =>
        ready(getNanoHostRuntimeTarget({ sqlite: reader }, targetId)),
      async allocateTransportConnection(authority, input, connection) {
        const target = await transitionAdmittedNanoHostRuntimeTarget(
          { owner: storage.owner, kernel: authority },
          input
        );
        if (target.state !== 'ready' || !target.value)
          throw new Error('The test transport allocation was not acknowledged.');
        const allocation = target.value;
        return {
          target: allocation,
          async closeDisconnected(authoritativeGeneration) {
            if (!connection.destroyed && !connection.closed)
              throw new Error('The test transport connection has not closed.');
            const result = await transitionAdmittedNanoHostRuntimeTarget(
              { owner: storage.owner, kernel: authority },
              {
                kind: 'close',
                targetId: allocation.targetId,
                closedGeneration: allocation.connectionGeneration,
                authoritativeGeneration,
                observedAt: input.observedAt,
              }
            );
            if (result.state !== 'ready') throw new Error(result.reason);
          },
        };
      },
      transport: (input) => {
        if (
          input.kind === 'lifecycle-audit' ||
          input.kind === 'decommission-audit' ||
          ('actor' in input && input.actor)
        )
          throw new Error('This NanoHost fixture accepts owner-local transport tuples.');
        return submit<ControlNanoHostTransportResult>({ kind: 'transport', input });
      },
      harnessLifecycle: async (input) => {
        await submit<null>({ kind: 'harness', input });
      },
      prepareRuntimeTarget: async (input, occurrenceId) =>
        ready(prepareNanoHostRuntimeTargetTransition(reader, input, occurrenceId)),
      transitionRuntimeTarget: (authority, original) =>
        transitionNanoHostRuntimeTarget(epoch, authority, original),
    },
  };

  return {
    storage,
    get sqlite() {
      return reader;
    },
    async transition(input: TestRuntimeTargetTransitionInput) {
      const normalized: ControlRuntimeTargetInput =
        input.kind === 'ready'
          ? { ...input, receiptStoreId: input.receiptStoreId ?? TEST_CREATE_RECEIPT_STORE_ID }
          : input;
      const result = await transitionAdmittedNanoHostRuntimeTarget(storage, normalized);
      if (result.state !== 'ready') throw new Error(result.reason);
      return result.value;
    },
    async reopen() {
      await submit<void>({ kind: 'reopen' });
      reader.close();
      reader = openReader();
    },
    setup(write: (sqlite: Database.Database) => void) {
      const fixture = new Database(path, { fileMustExist: true });
      try {
        fixture.pragma('foreign_keys = ON');
        fixture.transaction(() => write(fixture)).immediate();
      } finally {
        fixture.close();
      }
    },
  };
}
