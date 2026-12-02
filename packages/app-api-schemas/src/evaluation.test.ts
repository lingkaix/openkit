import { readRetainedV1, writeRetainedV1 } from '@openkit/protocol';
import { describe, expect, it } from 'vitest';
import { CandidateSetRecordSchema, JudgementRecordSchema } from './evaluation.js';
import {
  CandidateSetRecordReaderSchema,
  JudgementRecordReaderSchema,
} from './evaluation-readers.js';

const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
const actor = { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' };
const candidate = {
  artifactId: 'ar_00000000-0000-7000-8000-000000000001',
  artifactVersion: 1,
  contentDigest: `sha256:${'a'.repeat(64)}`,
};
const secondCandidate = {
  ...candidate,
  artifactVersion: 2,
  contentDigest: `sha256:${'b'.repeat(64)}`,
};
const judgement = {
  schemaVersion: 1,
  workspaceId,
  requestId: 'selection-one',
  actor,
  recordedAt: '2026-10-17T12:00:00.000Z',
  kind: 'select',
  target: { kind: 'candidate-set', candidateSetId: 'comparison-one' },
  choice: candidate,
  note: null,
  extensions: { display: { label: 'Human preference' } },
};

describe('evaluation retained shapes', () => {
  it('admits the shared retained v1 marker for sets and judgements without a legacy reader', () => {
    const set = {
      schemaVersion: 1,
      workspaceId,
      candidateSetId: 'comparison-one',
      createdBy: actor,
      createdAt: judgement.recordedAt,
      candidates: [candidate, secondCandidate],
      judgements: [judgement],
      extensions: {},
    };
    expect(JudgementRecordSchema.parse(writeRetainedV1(judgement))).toEqual(judgement);
    expect(CandidateSetRecordSchema.parse(writeRetainedV1(set))).toEqual(set);
    expect(readRetainedV1(set, (raw) => CandidateSetRecordReaderSchema.parse(raw))).toEqual(set);
    for (const [record, schema] of [
      [judgement, JudgementRecordReaderSchema],
      [set, CandidateSetRecordReaderSchema],
    ] as const) {
      const { schemaVersion: _, ...unmarked } = record;
      expect(schema.safeParse(unmarked).success).toBe(false);
      expect(schema.safeParse({ ...unmarked, formatVersion: 1 }).success).toBe(false);
      expect(schema.safeParse({ ...record, schemaVersion: 2 }).success).toBe(false);
    }
  });

  it('reads descriptive nested additions without weakening new command or core-kind admission', () => {
    const retained = {
      schemaVersion: 1,
      workspaceId,
      candidateSetId: 'comparison-one',
      createdBy: { ...actor, displayName: 'Historical name' },
      createdAt: judgement.recordedAt,
      candidates: [{ ...candidate, description: 'Original' }, secondCandidate],
      judgements: [
        {
          ...judgement,
          actor: { ...actor, displayName: 'Reviewer' },
          choice: { ...candidate, description: 'Choice' },
        },
      ],
      extensions: {},
    };
    expect(CandidateSetRecordSchema.safeParse(retained).success).toBe(false);
    const read = CandidateSetRecordReaderSchema.parse(retained);
    expect(read.createdBy).toEqual(actor);
    expect(read.candidates).toEqual([candidate, secondCandidate]);
    expect(read.judgements).toEqual([judgement]);
    expect(
      CandidateSetRecordReaderSchema.safeParse({
        ...retained,
        judgements: [{ ...judgement, kind: 'automatic-winner' }],
      }).success
    ).toBe(false);
    const range = {
      kind: 'material-range',
      materialId: 'mat_00000000-0000-7000-8000-000000000001',
      revisionId: 'mrev_00000000-0000-7000-8000-000000000001',
      contentDigest: candidate.contentDigest,
      start: 0,
      end: 1,
      originalText: 'a',
      description: 'Retained original',
    };
    expect(
      JudgementRecordReaderSchema.parse({
        ...judgement,
        kind: 'accept',
        target: range,
        choice: null,
      }).target
    ).not.toHaveProperty('description');
  });
  it('retains exact attributable selections and rejects unknown core or contradictory membership', () => {
    expect(
      JudgementRecordSchema.safeParse({ ...judgement, kind: 'automatic-winner' }).success
    ).toBe(false);
    expect(JudgementRecordSchema.parse(judgement)).toEqual(judgement);
    const set = {
      schemaVersion: 1,
      workspaceId,
      candidateSetId: 'comparison-one',
      createdBy: actor,
      createdAt: judgement.recordedAt,
      candidates: [candidate, secondCandidate],
      judgements: [judgement],
      extensions: {},
    };
    expect(CandidateSetRecordSchema.parse(set)).toEqual(set);
    expect(
      CandidateSetRecordSchema.safeParse({ ...set, judgements: [judgement, judgement] }).success
    ).toBe(false);
    expect(
      CandidateSetRecordSchema.parse({
        ...set,
        judgements: [
          judgement,
          {
            ...judgement,
            requestId: 'set-rating',
            kind: 'rate',
            choice: { value: 3, lowerBound: 1, upperBound: 5 },
          },
        ],
      }).judgements
    ).toHaveLength(2);
    expect(
      CandidateSetRecordSchema.safeParse({
        ...set,
        judgements: [
          {
            ...judgement,
            kind: 'accept',
            choice: null,
            target: { ...candidate, kind: 'artifact-version' },
          },
        ],
      }).success
    ).toBe(false);
    expect(
      CandidateSetRecordSchema.safeParse({ ...set, candidates: [candidate, candidate] }).success
    ).toBe(false);
    expect(
      CandidateSetRecordSchema.safeParse({
        ...set,
        judgements: [{ ...judgement, choice: { ...candidate, artifactVersion: 3 } }],
      }).success
    ).toBe(false);
    expect(
      JudgementRecordSchema.safeParse({
        ...judgement,
        actor: { kind: 'agent', id: 'judge', responsibleUserId: actor.id },
      }).success
    ).toBe(false);
  });

  it('retains a single-version select judgement only when its exact target and choice agree', () => {
    const selection = {
      ...judgement,
      target: { kind: 'artifact-version', ...candidate },
      note: 'Use this exact original.',
    };
    expect(JudgementRecordSchema.parse(selection)).toEqual(selection);
    expect(
      JudgementRecordReaderSchema.parse({
        ...selection,
        target: { ...selection.target, description: 'Historical target' },
        choice: { ...selection.choice, description: 'Historical choice' },
      })
    ).toEqual(selection);
    for (const choice of [
      { ...candidate, artifactId: 'ar_00000000-0000-7000-8000-000000000002' },
      secondCandidate,
      { ...candidate, contentDigest: secondCandidate.contentDigest },
    ]) {
      expect(JudgementRecordSchema.safeParse({ ...selection, choice }).success).toBe(false);
      expect(JudgementRecordReaderSchema.safeParse({ ...selection, choice }).success).toBe(false);
    }
    expect(
      JudgementRecordSchema.safeParse({
        ...selection,
        target: { ...selection.target, kind: 'latest-artifact' },
      }).success
    ).toBe(false);
  });

  it('retains UTF-16 original range and correction result without widening the target kind', () => {
    const correction = {
      ...judgement,
      requestId: 'correction-one',
      kind: 'correct',
      target: {
        kind: 'material-range',
        materialId: 'mat_00000000-0000-7000-8000-000000000001',
        revisionId: 'mrev_00000000-0000-7000-8000-000000000001',
        contentDigest: candidate.contentDigest,
        start: 1,
        end: 3,
        originalText: '😀',
      },
      choice: { replacementText: 'Done', outcome: 'reject', resultingRevision: null },
    };
    expect(
      JudgementRecordSchema.safeParse({ ...correction, target: judgement.target }).success
    ).toBe(false);
    expect(JudgementRecordSchema.parse(correction)).toEqual(correction);
    expect(JudgementRecordSchema.parse(correction).target).not.toHaveProperty('offsetUnit');
    expect(
      JudgementRecordSchema.safeParse({
        ...correction,
        choice: { ...correction.choice, outcome: 'apply' },
      }).success
    ).toBe(false);
  });

  it('bounds retained membership, history, notes and descriptive extensions at exact byte and count limits', () => {
    const candidates = Array.from({ length: 32 }, (_, index) => ({
      ...candidate,
      artifactVersion: index + 1,
    }));
    const boundedNote = 'é'.repeat(2048);
    const boundedExtensions = { k: 'x'.repeat(4088) };
    expect(new TextEncoder().encode(boundedNote).byteLength).toBe(4096);
    expect(new TextEncoder().encode(JSON.stringify(boundedExtensions)).byteLength).toBe(4096);
    const boundedJudgement = {
      ...judgement,
      note: boundedNote,
      extensions: boundedExtensions,
    };
    expect(JudgementRecordSchema.safeParse(boundedJudgement).success).toBe(true);
    expect(
      JudgementRecordSchema.safeParse({ ...boundedJudgement, note: `${boundedNote}x` }).success
    ).toBe(false);
    expect(
      JudgementRecordSchema.safeParse({
        ...boundedJudgement,
        extensions: { k: 'x'.repeat(4089) },
      }).success
    ).toBe(false);
    const judgements = Array.from({ length: 128 }, (_, index) => ({
      ...judgement,
      requestId: `bounded-history-${index}`,
    }));
    const set = {
      schemaVersion: 1,
      workspaceId,
      candidateSetId: 'comparison-one',
      createdBy: actor,
      createdAt: judgement.recordedAt,
      candidates,
      judgements,
      extensions: boundedExtensions,
    };
    expect(CandidateSetRecordSchema.safeParse(set).success).toBe(true);
    expect(CandidateSetRecordReaderSchema.safeParse(set).success).toBe(true);
    expect(
      CandidateSetRecordSchema.safeParse({
        ...set,
        candidates: [...candidates, { ...candidate, artifactVersion: 33 }],
      }).success
    ).toBe(false);
    expect(
      CandidateSetRecordSchema.safeParse({
        ...set,
        judgements: [...judgements, { ...judgement, requestId: 'bounded-history-128' }],
      }).success
    ).toBe(false);
    expect(
      CandidateSetRecordReaderSchema.safeParse({
        ...set,
        judgements: [...judgements, { ...judgement, requestId: 'bounded-history-128' }],
      }).success
    ).toBe(false);
    expect(
      CandidateSetRecordReaderSchema.safeParse({
        ...set,
        candidates: [...candidates, { ...candidate, artifactVersion: 33 }],
      }).success
    ).toBe(false);
    expect(
      CandidateSetRecordSchema.safeParse({
        ...set,
        extensions: { k: 'x'.repeat(4089) },
      }).success
    ).toBe(false);
  });
});
