import { describe, expect, it } from 'vitest';
import {
  WorkerCanonicalEventRecordEmissionSchema,
  WorkerCanonicalEventRecordReaderSchema,
  WorkerTranscriptRecordSchema,
} from './index.js';

const data = { submissionId: 'a'.repeat(64), inputDigest: 'b'.repeat(64) };
const record = {
  schemaVersion: 1,
  kind: 'event',
  sequence: 17,
  lineage: {
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    threadId: 'th_00000000-0000-7000-8000-000000000001',
    turnId: 'tu_00000000-0000-77e3-bfde-66477d556f64',
    launchId: 'launch_00000000-0000-7860-9e37-d1a60b30c856',
    packageSnapshotId: 'aep_worker',
  },
  event: { type: 'input.consumed', data },
};

describe('input.consumed Worker input consumption evidence', () => {
  it('keeps the submission and observed digest on the original sequenced append and transcript', () => {
    expect(WorkerCanonicalEventRecordEmissionSchema.parse(record)).toEqual(record);
    expect(WorkerCanonicalEventRecordReaderSchema.parse(record)).toEqual(record);
    expect(WorkerTranscriptRecordSchema.parse(record)).toEqual(record);
  });
  it.each([
    {},
    { inputDigest: data.inputDigest },
    { submissionId: data.submissionId },
    { ...data, submissionId: 'a'.repeat(63) },
    { ...data, inputDigest: 'G'.repeat(64) },
    { ...data, requiredFeatures: ['unknown'] },
  ])('rejects incomplete or unsupported evidence %j', (candidate) => {
    const value = { ...record, event: { ...record.event, data: candidate } };
    expect(WorkerCanonicalEventRecordEmissionSchema.safeParse(value).success).toBe(false);
    expect(WorkerCanonicalEventRecordReaderSchema.safeParse(value).success).toBe(false);
  });
  it('strips descriptive additions before replay comparison and forbids emitting extra fields', () => {
    const extended = { ...record, event: { ...record.event, data: { ...data, extra: true } } };
    expect(WorkerCanonicalEventRecordEmissionSchema.safeParse(extended).success).toBe(false);
    expect(WorkerCanonicalEventRecordReaderSchema.parse(extended)).toEqual(record);
  });
});
