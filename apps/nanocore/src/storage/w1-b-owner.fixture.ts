// W1-B clean room. Call the real Core store on its own thread. No Main journal
// bridge or receipt cache: the subject is the B transaction, including load and apply.
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, beforeAll, expect } from 'vitest';
import {
  identity,
  imageDigest,
  objectId,
} from '../test-support/core-write-witness-image.fixture.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  createTestServerThread,
  createTestServerWorkStore,
} from '../test-support/server-work-store.js';
import { commandInputHash } from './control-store-input.js';
import { host, physicalEpoch, targetId } from './core-write-witness-host.fixture.js';

let writer: Worker;
beforeAll(async () => {
  writer = new Worker(
    `
  const {parentPort,workerData}=require('node:worker_threads');
  require(workerData.loader).register();
  (async()=>{
    const load=name=>import(new URL(name,workerData.base).href);
    const store=await load('nanohost-desired-objects-native.ts');
    const {openCoreDb,readWorkspaceLifecycle}=await load('db.ts');
    const {applyControlCoreJournal}=await load('core-journal-native.ts');
    const {applyCoreImageResultInDb}=await load('core-journal-obligations.ts');
    const {writeExecutionJournalIntent,executionJournalProcessWitness}=await load('../runtime/execution-journal.ts');
    const {settleCoreIdleDeleteReceipt}=await load('../runtime/core-journal-records.ts');
    const {createCoreHostObligationHooks}=await load('host-desired-obligations.ts');
    let cursor=null;
    parentPort.on('message', ({root,input,pin,current,options})=>{
      const core=openCoreDb(root);
      const db=core.sqlite;
      const calls={native:0,unsettled:0};
      // Connection-local SQLite changes include rows changed before a rollback.
      const total=db.prepare('SELECT total_changes()').pluck();
      const before=total.get();
      if (options.reset) cursor=null;
      try {
        const hooks=createCoreHostObligationHooks(core,{
          readAuthoritativeReadyFacts:()=>current,
          readWorkspaceLifecycle,
          writeAllocationStep:writeExecutionJournalIntent,
          settleIdleDelete:settleCoreIdleDeleteReceipt,
          settleImageResult:options.noImageWriter?undefined:(db,input,decision)=>applyCoreImageResultInDb(db,input,
            {readTarget:()=>({state:'ready',value:current})}, {skipNanoHostPeerCheck:true},decision),
          verifyNativeHandoffReceipt:()=>{calls.native++;return options.native===true},
        });
        const apply=hooks.applyStepTransition;
        hooks.applyStepTransition=(step)=>{
          const result=apply(step);
          if(result.settled===false)calls.unsettled++;
          return result;
        };
        const value=db.transaction(()=>{
          // Use the production image-intent writer. The test bridge supplies the
          // current six arguments to the B owner, not the pending half-A port.
          if(input.kind==='image-intent'){
            const bridge={buildObligationHooks:()=>hooks,
              applyDesiredObjectsMutation:(sqlite,mutation,owner,at)=>
                store.applyNanoHostDesiredObjectsMutation(sqlite,mutation,owner,pin,at,cursor)};
            return JSON.parse(applyControlCoreJournal(core,input,bridge,{},undefined,
              {readTarget:()=>({state:'ready',value:current})}));
          }
          if(input.kind==='seed-allocation'){
            writeExecutionJournalIntent(core,input.intent,executionJournalProcessWitness());
            return null;
          }
          if(input.kind==='pump')return store.reconcileNativeHandoffOutboxInTx(db,input,hooks);
          if(options.corruptReply){
            const reply=JSON.parse(cursor.replyJson);
            if(options.corruptReply==='missing Run')reply.objects=[];
            else reply.revision++;
            return store.applyNanoHostDesiredObjectsMutation(db,input,hooks,pin,new Date().toISOString(),
              {...cursor,replyJson:JSON.stringify(reply)});
          }
          const evidence=options.truncateReply
            ? {...cursor,replyJson:JSON.stringify({kind:'apply-sync',revision:JSON.parse(cursor.replyJson).revision})}
            : options.resetCursor?null:cursor;
          return store.applyNanoHostDesiredObjectsMutation(db,input,hooks,pin,new Date().toISOString(),evidence);
        }).immediate();
        if(value?.kind==='apply-sync')cursor={...value.lastSync,replyJson:JSON.stringify(value)};
        parentPort.postMessage({ok:true,value,calls,changes:total.get()-before});
      } catch(error){
        parentPort.postMessage({ok:false,code:error.code,error:String(error.stack),calls,changes:total.get()-before});
      } finally { db.close(); }
    });
    parentPort.postMessage('ready');
  })().catch(error=>{throw error;});
 `,
    {
      eval: true,
      workerData: {
        loader: createRequire(import.meta.url).resolve('tsx/esm/api'),
        base: import.meta.url,
      },
    }
  );
  await once(writer, 'message');
}, 30000);
afterAll(async () => {
  await writer.terminate();
});

interface Result {
  ok: boolean;
  value: {
    revision: number;
    objects?: { id: string; want: string }[];
    pendingNativeHandoffs?: unknown[];
  } | null;
  calls: { native: number; unsettled: number };
  changes: number;
  code?: string;
  error?: string;
}
export async function owner() {
  const f = await host();
  const { nativeStorage: _storage, ...pin } = f.readiness;
  const current = { ...f.target()!, connectionId: pin.connectionId };
  expect(current).toMatchObject({ ...pin, ready: true });
  let seq = 0,
    reset = true;
  async function request(
    input: object,
    options: {
      native?: boolean;
      stalePin?: boolean;
      noImageWriter?: boolean;
      truncateReply?: boolean;
      corruptReply?: 'missing Run' | 'unsent revision';
      resetCursor?: boolean;
      missingConnectionId?: boolean;
    } = {}
  ): Promise<Result> {
    const reply = once(writer, 'message');
    const connectionId = options.missingConnectionId ? undefined : pin.connectionId;
    writer.postMessage({
      root: f.core.dataRoot,
      input,
      current: { ...current, connectionId },
      pin: {
        ...pin,
        connectionId,
        physicalEpoch: current.physicalEpoch,
        connectionGeneration: current.connectionGeneration,
        receiptStoreId: options.stalePin ? 'b'.repeat(64) : pin.receiptStoreId,
      },
      options: { ...options, reset },
    });
    reset = false;
    const [result] = await reply;
    if (!result.ok && !result.code?.startsWith('nanohost_object_')) throw Error(result.error);
    return result;
  }
  async function send(input: object) {
    const result = await request(input);
    expect(result.ok, result.error).toBe(true);
    return result.value!;
  }
  const advance = (id = objectId) =>
    send({
      kind: 'advance-want',
      targetId,
      objectId: id,
      want: 'absent',
      advanceRequestId: randomUUID(),
    });
  const inventory = (appliedRevision: number, ...objects: unknown[]) => ({
    kind: 'apply-sync',
    targetId,
    observer: {
      identityId: targetId,
      deploymentId: f.deploymentId,
      receiptStoreId: pin.receiptStoreId,
    },
    inventory: {
      schemaVersion: 1,
      session: {
        physicalEpoch: current.physicalEpoch,
        connectionGeneration: current.connectionGeneration,
        receiptStoreId: pin.receiptStoreId,
      },
      seq: ++seq,
      appliedRevision,
      health: { status: 'healthy', ownerReviewLagMs: 10 },
      objects,
    },
  });
  const sync = (appliedRevision: number, ...objects: unknown[]) =>
    send(inventory(appliedRevision, ...objects));
  const pump = (native: boolean, id = objectId) =>
    request(
      {
        kind: 'pump',
        targetId,
        objectId: id,
        handoffKind: id === objectId ? 'image-prepared' : 'sandbox-runtime',
      },
      { native }
    );
  return { ...f, request, send, advance, inventory, sync, pump, current };
}

export async function admitImageIntent(f: Awaited<ReturnType<typeof owner>>) {
  const actor = { kind: 'user' as const, id: ensureLocalUser(f.core) };
  const store = await createTestServerWorkStore(f.core);
  const thread = await createTestServerThread(store, f.core, 'W1', 'conversation');
  const turn = await store.createServerTurn(thread.id, 'Original image', actor);
  const { identityId, deploymentId, connectionGeneration } = f.current;
  const settlementMeta = {
    ...identity,
    operation: 'image.acquire',
    inputDigest: commandInputHash({ kind: 'reference', pullPolicy: 'never', ref: imageDigest }),
  };
  await f.send({
    kind: 'image-intent',
    actor,
    workId: turn.id,
    objectId,
    imageReference: imageDigest,
    target: { targetId, identityId, deploymentId, connectionGeneration, physicalEpoch },
    settlementMeta,
  });
  const meta = f.object(objectId)?.settlementMeta;
  expect(meta).toMatchObject({
    ...settlementMeta,
    originalExecutionRef: { executionId: expect.any(String), stepId: expect.any(String) },
  });
  return meta!;
}

export const acquireInput = {
  kind: 'upsert',
  targetId,
  object: {
    id: objectId,
    kind: 'image',
    want: 'run',
    spec: { operation: 'acquire', imageReference: imageDigest },
  },
};
const body = Buffer.from('FROM scratch\n');
const digest = `sha256:${createHash('sha256').update(body).digest('hex')}`;
export const buildInput = {
  kind: 'upsert',
  targetId,
  object: {
    id: objectId,
    kind: 'image',
    want: 'run',
    spec: {
      operation: 'build',
      contextRef: 'source',
      contextDigest: imageDigest,
      dockerfileDigest: digest,
      dockerfileByteLength: body.length,
      arguments: {},
      argumentsDigest: imageDigest,
      egress: [],
      layerLimit: 4,
      outputLimitBytes: 1048576,
      timeLimitSeconds: 60,
    },
  },
  blob: { digest, byteLength: body.length, contentBase64: body.toString('base64') },
  settlementMeta: { ...identity, operation: 'image.build' },
};
export const sandboxSpec = (deleteRequestId = 'a'.repeat(64)) => {
  const incarnationId = allocateEntityId('sbxi');
  const attemptId = allocateEntityId('attempt');
  return {
    incarnationId,
    sandboxId: incarnationId,
    attemptId,
    leaseId: attemptId,
    packageSnapshotId: 'pkg_ds',
    backendSessionId: incarnationId,
    originPhysicalEpoch: physicalEpoch,
    createRequestId: createHash('sha256').update(incarnationId).digest('hex'),
    deleteRequestId,
    imageDigest,
    sandboxBindingRef: `bind-${incarnationId}`,
    sandboxIntegrationBindingRef: `int-${incarnationId}`,
    policyIntent: { additionalNetworkEndpoints: [], additionalFilesystemGrants: [] },
    storage: {
      attachmentGeneration: 1,
      layoutDigest: imageDigest,
      scopeDigest: imageDigest,
      storageRef: `wst_${incarnationId}`,
      targets: [{ target: '/openkit/threads', volumeRef: `vol_${incarnationId}` }],
    },
  };
};
export const failed = {
  id: objectId,
  kind: 'image',
  phase: 'failed',
  attempt: 1,
  cause: 'effect_failed',
  residue: 'present',
};
