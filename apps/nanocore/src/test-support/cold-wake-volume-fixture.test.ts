import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  admittedSlotDirectory,
  apiByteClaim,
  COLD_WAKE_DIRTY_PATH,
  COLD_WAKE_IGNORED_PATH,
  COLD_WAKE_OTHER_SLOT,
  COLD_WAKE_UNTRACKED_PATH,
  type ColdWakeAdmission,
  type ColdWakeAuthority,
  type ColdWakeOracleCode,
  judgeColdWake,
  readLaterTurn,
  stageColdWakeVolume,
} from './cold-wake-volume-fixture.js';
import { seedWritableGitRepository } from './git-repository.js';

/**
 * Gate 6 fixture oracle. Each case removes one admitted fact and expects that refusal.
 * The API claim stays at the pre-mutation digests unless a case says otherwise.
 */

function withVolume(run: (admission: ColdWakeAdmission) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'cold-wake-volume-'));
  try {
    run(stageColdWakeVolume(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function expectMissing(relativePath: string, code: ColdWakeOracleCode): void {
  withVolume((admission) => {
    const api = apiByteClaim(admission);
    writeFileSync(join(admittedSlotDirectory(admission), relativePath), 'replaced byte\n');
    expect(judgeColdWake(admission, readLaterTurn(admission), api)).toEqual({ ok: false, code });
  });
}

it('fails on a missing dirty byte', () => {
  expectMissing(COLD_WAKE_DIRTY_PATH, 'missing_dirty');
});

it('fails on a missing ignored byte', () => {
  expectMissing(COLD_WAKE_IGNORED_PATH, 'missing_ignored');
});

it('fails on a missing untracked byte', () => {
  expectMissing(COLD_WAKE_UNTRACKED_PATH, 'missing_untracked');
});

it('fails on a wrong slot', () => {
  withVolume((admission) => {
    const from = admittedSlotDirectory(admission);
    const to = join(admission.volumeRoot, 'slots', COLD_WAKE_OTHER_SLOT);
    mkdirSync(to, { recursive: true });
    for (const name of [COLD_WAKE_DIRTY_PATH, COLD_WAKE_IGNORED_PATH, COLD_WAKE_UNTRACKED_PATH]) {
      writeFileSync(join(to, name), readFileSync(join(from, name)));
    }
    const turn = readLaterTurn(admission, { slot: COLD_WAKE_OTHER_SLOT });
    expect(Buffer.from(turn.usedDirty)).toEqual(readFileSync(join(from, COLD_WAKE_DIRTY_PATH)));
    expect(Buffer.from(turn.usedIgnored)).toEqual(readFileSync(join(from, COLD_WAKE_IGNORED_PATH)));
    expect(Buffer.from(turn.usedUntracked)).toEqual(
      readFileSync(join(from, COLD_WAKE_UNTRACKED_PATH))
    );
    expect(judgeColdWake(admission, turn, apiByteClaim(admission))).toEqual({
      ok: false,
      code: 'wrong_slot',
    });
  });
});

it('fails on reused authority', () => {
  withVolume((admission) => {
    const turn = readLaterTurn(admission);
    const api = apiByteClaim(admission);
    const fields = ['incarnation', 'writerGeneration', 'grant'] as const;
    for (const field of fields) {
      const authority: ColdWakeAuthority = {
        ...turn.authority,
        [field]: admission.predecessor[field],
      };
      expect(judgeColdWake(admission, { ...turn, authority }, api)).toEqual({
        ok: false,
        code: 'reused_authority',
      });
    }
  });
});

it('fails when the predecessor process is reused', () => {
  withVolume((admission) => {
    const turn = readLaterTurn(admission);
    const authority: ColdWakeAuthority = {
      ...turn.authority,
      process: admission.predecessor.process,
    };
    expect(judgeColdWake(admission, { ...turn, authority }, apiByteClaim(admission))).toEqual({
      ok: false,
      code: 'old_process',
    });
  });
});

it('fails on an empty reseed', () => {
  withVolume((admission) => {
    const dir = admittedSlotDirectory(admission);
    const dirty = readFileSync(join(dir, COLD_WAKE_DIRTY_PATH));
    const ignored = readFileSync(join(dir, COLD_WAKE_IGNORED_PATH));
    const untracked = readFileSync(join(dir, COLD_WAKE_UNTRACKED_PATH));
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    seedWritableGitRepository(dir);
    writeFileSync(join(dir, COLD_WAKE_DIRTY_PATH), dirty);
    writeFileSync(join(dir, COLD_WAKE_IGNORED_PATH), ignored);
    writeFileSync(join(dir, COLD_WAKE_UNTRACKED_PATH), untracked);
    const turn = readLaterTurn(admission);
    expect(Buffer.from(turn.usedDirty)).toEqual(dirty);
    expect(Buffer.from(turn.usedIgnored)).toEqual(ignored);
    expect(Buffer.from(turn.usedUntracked)).toEqual(untracked);
    expect(judgeColdWake(admission, turn, apiByteClaim(admission))).toEqual({
      ok: false,
      code: 'empty_reseed',
    });
  });
});

it('fails on an injected receipt', () => {
  withVolume((admission) => {
    const turn = readLaterTurn(admission);
    expect(
      judgeColdWake(admission, { ...turn, kind: 'injected_receipt' }, apiByteClaim(admission))
    ).toEqual({ ok: false, code: 'injected_receipt' });
  });
});

it('fails when the turn does not use the retained bytes', () => {
  withVolume((admission) => {
    const turn = readLaterTurn(admission);
    expect(
      judgeColdWake(
        admission,
        { ...turn, usedDirty: Buffer.from('different dirty byte\n') },
        apiByteClaim(admission)
      )
    ).toEqual({ ok: false, code: 'unused_retained_bytes' });
  });
});

it('passes on a later real turn that uses the retained bytes', () => {
  withVolume((admission) => {
    const dir = admittedSlotDirectory(admission);
    const turn = readLaterTurn(admission);
    expect(Buffer.from(turn.usedDirty)).toEqual(readFileSync(join(dir, COLD_WAKE_DIRTY_PATH)));
    expect(Buffer.from(turn.usedIgnored)).toEqual(readFileSync(join(dir, COLD_WAKE_IGNORED_PATH)));
    expect(Buffer.from(turn.usedUntracked)).toEqual(
      readFileSync(join(dir, COLD_WAKE_UNTRACKED_PATH))
    );
    expect(turn.slot).toBe(admission.slot);
    expect(turn.authority).toEqual(admission.successor);
    expect(turn.authority.incarnation).not.toBe(admission.predecessor.incarnation);
    expect(turn.authority.writerGeneration).not.toBe(admission.predecessor.writerGeneration);
    expect(turn.authority.grant).not.toBe(admission.predecessor.grant);
    expect(turn.authority.process).toBeNull();
    const api = apiByteClaim(admission, {
      ok: false,
      dirtySha256: 'api-denied',
      ignoredSha256: 'api-denied',
      untrackedSha256: 'api-denied',
    });
    expect(judgeColdWake(admission, turn, api)).toEqual({ ok: true });
  });
});
