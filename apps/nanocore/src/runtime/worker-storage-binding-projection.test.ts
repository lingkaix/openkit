import { describe, expect, it } from 'vitest';
import * as records from './worker-storage-binding-records.js';

const storageRef = 'wst_019af584-8888-7abc-8123-456789abcdef';
const workspaceId = 'ws_019af584-8888-7abc-8123-456789abcdef';
const layout = Object.freeze({
  family: 'openkit-worker',
  version: '1',
  uid: 1000,
  gid: 1000,
  workingDirectory: '/workspace',
  platform: Object.freeze({ architecture: 'amd64', os: 'linux' }),
  targets: Object.freeze([
    Object.freeze({ target: '/workspace' }),
    Object.freeze({ target: '/data' }),
  ]),
});
const layoutDigest = 'sha256:be1fa157743b8cd77de93bac40ec7e09ec29327324f4279c15ef11646f5fcd78';
const scopeDigest = 'sha256:603c9d681615d1092f7b292e7a00522de64f8b6c9b47f6f31cee948a72febde9';
const data = { target: '/data', volumeRef: 'wsv_dfbfe06413f399600083e93e0200836c' };
const workspace = { target: '/workspace', volumeRef: 'wsv_e0182c2e6df7c7cc69f11c37c12ba2ae' };

/** Pure format vectors are not an admitted writer or fabricated retirement history. */
describe('ASTRA-C1 pure storage projection', () => {
  it('normalizes fresh and selected plans without changing input or dropping retained targets', () => {
    expect(records.projectWorkerStorageReservation).toBeTypeOf('function');
    const fresh = Object.freeze({
      storageRef,
      workspaceId,
      attachmentGeneration: 0,
      targets: Object.freeze([]),
    });
    const freshPlan = records.projectWorkerStorageReservation(fresh, layout);
    expect(freshPlan.storage).toEqual({
      attachmentGeneration: 1,
      layoutDigest,
      scopeDigest,
      storageRef,
      targets: [data, workspace],
    });
    expect(freshPlan.layout.targets).toEqual([{ target: '/data' }, { target: '/workspace' }]);
    expect(() =>
      records.projectWorkerStorageReservation(fresh, {
        ...layout,
        targets: [{ target: '/workspace' }, { target: '/workspace' }],
      })
    ).toThrowError(expect.objectContaining({ code: 'layout_conflict' }));
    expect(freshPlan.targets).toEqual([
      { ...data, active: true, initialized: false },
      { ...workspace, active: true, initialized: false },
    ]);
    const selected = Object.freeze({
      storageRef,
      workspaceId,
      attachmentGeneration: 7,
      targets: Object.freeze([
        Object.freeze({
          target: '/workspace',
          volumeRef: 'retained-workspace-volume',
          active: false,
          initialized: true,
        }),
        Object.freeze({
          target: '/obsolete',
          volumeRef: 'retained-obsolete-volume',
          active: true,
          initialized: true,
        }),
      ]),
    });
    const before = JSON.stringify({ selected, layout });
    const selectedPlan = records.projectWorkerStorageReservation(selected, layout);
    expect(selectedPlan.storage).toEqual({
      ...freshPlan.storage,
      attachmentGeneration: 8,
      targets: [data, { target: '/workspace', volumeRef: 'retained-workspace-volume' }],
    });
    expect(selectedPlan.targets).toEqual([
      { ...data, active: true, initialized: false },
      {
        target: '/obsolete',
        volumeRef: 'retained-obsolete-volume',
        active: false,
        initialized: true,
      },
      {
        target: '/workspace',
        volumeRef: 'retained-workspace-volume',
        active: true,
        initialized: true,
      },
    ]);
    expect(JSON.stringify({ selected, layout })).toBe(before);
    expect(records.projectWorkerStorageReservation(selected, layout)).toEqual(selectedPlan);
    expect(fresh.attachmentGeneration).toBe(0);
  });

  it('projects the exact current result without advancing its generation or carrying inactive targets', () => {
    expect(records.projectWorkerStorageResult).toBeTypeOf('function');
    const current = {
      storageRef,
      attachmentGeneration: 8,
      layoutDigest,
      scopeDigest,
      targets: [
        { ...workspace, active: true, initialized: true },
        {
          target: '/obsolete',
          volumeRef: 'retained-obsolete-volume',
          active: false,
          initialized: true,
        },
        { ...data, active: true, initialized: false },
      ],
    };
    const frozenStorage = {
      attachmentGeneration: 8,
      layoutDigest,
      scopeDigest,
      storageRef,
      targets: [data, workspace],
    };
    const before = JSON.stringify(current);
    expect(records.projectWorkerStorageResult(current)).toEqual(frozenStorage);
    expect(JSON.stringify(current)).toBe(before);
    // Each frozen command member is compared, and target array order remains significant.
    for (const changed of [
      { ...frozenStorage, attachmentGeneration: 9 },
      { ...frozenStorage, layoutDigest: `sha256:${'a'.repeat(64)}` },
      { ...frozenStorage, scopeDigest: `sha256:${'b'.repeat(64)}` },
      { ...frozenStorage, storageRef: 'another-storage' },
      { ...frozenStorage, targets: [workspace, data] },
      { ...frozenStorage, targets: [data, { ...workspace, volumeRef: 'another-volume' }] },
    ]) {
      expect(records.projectWorkerStorageResult(current)).not.toEqual(changed);
    }
  });

  it('refuses exhausted or invalid next generations before any admission', () => {
    expect(records.projectWorkerStorageReservation).toBeTypeOf('function');
    for (const attachmentGeneration of [Number.MAX_SAFE_INTEGER, -1, 1.5, Number.NaN]) {
      expect(() =>
        records.projectWorkerStorageReservation(
          {
            storageRef,
            workspaceId,
            attachmentGeneration,
            targets: [],
          },
          layout
        )
      ).toThrowError(expect.objectContaining({ code: 'revision_conflict' }));
    }
  });
});
