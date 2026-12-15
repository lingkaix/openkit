import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { publishCoreJournal } from '../runtime/core-journal-owner.js';
import type { ControlCoreJournalInput } from './core-journal-codecs.js';
import { deadlineFromTimeoutMs } from './core-write-time.js';
import {
  host,
  inventory,
  physicalEpoch,
  receiptStoreId,
  targetId,
} from './core-write-witness-host.fixture.js';
import { observe } from './core-write-witness-journal.fixture.js';
import { transitionAdmittedNanoHostRuntimeTarget } from './nanohost-transport-owner.js';
import { nativeProductScope } from './workspace-file-records.js';

// Keep raw SQLite values (including JSON bytes) for rollback and replay comparisons.
export function snapshot(
  db: Awaited<ReturnType<typeof host>>['core']['sqlite']
): Record<string, unknown[]> {
  return Object.fromEntries(
    [
      'host_desired_objects',
      'host_desired_revisions',
      'host_native_handoff_outbox',
      'host_object_blobs',
      'control_executions',
      'control_execution_steps',
      'idempotency_requests',
      'receipt_prune_horizon',
    ].map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()])
  );
}
type HostSession = Awaited<ReturnType<typeof host>>;

export interface Journal extends HostSession {
  readonly db: HostSession['core']['sqlite'];
  readonly databaseKey: string;
  journal(input: ControlCoreJournalInput): Promise<{ result: string | null }>;
  raw(mutation: unknown): Promise<{ result: string | null }>;
  send(mutation: unknown): Promise<unknown>;
  report(
    seq: number,
    appliedRevision?: number,
    ...objects: unknown[]
  ): {
    kind: 'apply-sync';
    targetId: string;
    inventory: { appliedRevision?: number; objects: unknown[] } & Record<string, unknown>;
    observer: { identityId: string; deploymentId: string; receiptStoreId: string };
  };
  sync(seq: number, appliedRevision?: number, ...objects: unknown[]): Promise<unknown>;
  withdraw(objectId: string): Promise<unknown>;
  reconnect(epoch?: string): Promise<void>;
  refuse(mutation: unknown): Promise<void>;
}

export async function openJournal(): Promise<Journal> {
  const f = await host();
  const db = f.core.sqlite;
  const databaseKey = `core:${nativeProductScope(f.core.dataRoot, { kind: 'server' }).path}`;
  const { nativeStorage, ...initial } = f.readiness;
  nativeStorage.publicationBarrier!.registerActiveConnection(initial);
  let tenure = initial;
  // The journal entry opens the Core writer. Do not parse raw command values here.
  function journal(input: ControlCoreJournalInput) {
    return publishCoreJournal(
      f.core,
      input,
      { expectedTenure: tenure, deadline: deadlineFromTimeoutMs(10000) },
      { observedAt: new Date().toISOString() }
    ).then((result) => ({ result }));
  }
  function raw(mutation: unknown) {
    return journal({ kind: 'host-desired-objects', mutation } as ControlCoreJournalInput);
  }
  async function send(mutation: unknown) {
    const { result } = await raw(mutation);
    if (!result) throw new Error('No committed journal reply');
    return JSON.parse(result);
  }
  function report(
    seq: number,
    appliedRevision = 0,
    ...objects: unknown[]
  ): ReturnType<Journal['report']> {
    const { identityId, deploymentId, receiptStoreId, physicalEpoch, connectionGeneration } =
      tenure;
    return {
      kind: 'apply-sync',
      targetId,
      inventory: {
        ...JSON.parse(inventory(seq, connectionGeneration).toString()),
        session: { physicalEpoch, connectionGeneration, receiptStoreId },
        appliedRevision,
        objects,
      },
      observer: { identityId, deploymentId, receiptStoreId },
    };
  }
  const sync = (seq: number, appliedRevision = 0, ...objects: unknown[]) =>
    send(report(seq, appliedRevision, ...objects));
  const withdraw = (objectId: string) =>
    send({
      kind: 'advance-want',
      targetId,
      objectId,
      want: 'absent',
      advanceRequestId: randomUUID(),
    });
  async function reconnect(epoch = physicalEpoch) {
    expect(await f.allocate()).toMatchObject({ state: 'ready' });
    tenure = {
      ...initial,
      connectionId: randomUUID(),
      connectionGeneration: 2,
      physicalEpoch: epoch,
      receiptStoreId,
    };
    const { connectionId, ...session } = tenure;
    expect(
      await transitionAdmittedNanoHostRuntimeTarget(nativeStorage, {
        kind: 'ready',
        ...session,
        slotCount: 2,
        freshEmpty: true,
        predecessorFenced: true,
        ready: true,
        hostSequence: 2,
        liveSandboxes: [],
        liveMounts: [],
        observedAt: new Date().toISOString(),
      })
    ).toMatchObject({ state: 'ready' });
    expect(f.target()).toMatchObject({ ...session, ready: true });
    nativeStorage.publicationBarrier!.registerActiveConnection({ ...session, connectionId });
  }
  async function refuse(mutation: unknown) {
    const before = snapshot(db);
    const result = await observe(raw(mutation));
    expect(result.ok ? 'accepted' : result.error).toMatchObject({
      code: expect.stringMatching(/^(nanohost_object_|invalid-request|precondition)/),
    });
    expect(snapshot(db)).toStrictEqual(before);
  }
  return {
    ...f,
    db,
    databaseKey,
    journal,
    raw,
    send,
    report,
    sync,
    withdraw,
    reconnect,
    refuse,
  };
}
