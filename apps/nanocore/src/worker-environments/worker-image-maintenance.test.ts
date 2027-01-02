import { describe, expect, it, vi } from 'vitest';
import type { PairedWorkerImage } from '../diagnostics/release-identity.js';
import type { WorkerMaintenanceDecision } from '../policy/worker-environment-maintenance.js';
import { type MaintenanceInput, maintainWorkerImage } from './worker-image-maintenance.js';

const sha = (digit: string) => `sha256:${digit.repeat(64)}`;
const old = sha('1');
const next = sha('2');
const repository = 'ghcr.io/example/openkit-worker-runtimes';
const release: PairedWorkerImage = {
  reference: `${repository}@${sha('3')}`,
  releaseTag: 'v0.2.0-rc.10',
  platforms: [
    { platform: 'linux/amd64', digest: next },
    { platform: 'linux/arm64', digest: sha('4') },
  ],
};
const allow = {
  effect: 'allow' as const,
  responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
  reason: 'association-grant',
  statementId: 'worker-a',
  statementDigest: sha('a'),
  policyRevision: sha('b'),
};
function fixture() {
  let decision: WorkerMaintenanceDecision = allow;
  let current = old;
  const selections = new Set<string>();
  const changes: string[] = [];
  const active = {
    digest: old,
    defaultsDigest: sha('5'),
    layoutDigest: sha('6'),
    platform: 'linux/amd64',
    releaseTag: 'v0.2.0-rc.9',
  };
  const prepared = {
    ...active,
    digest: next,
    releaseTag: release.releaseTag,
    admit: vi.fn(async () => {}),
  };
  const history = {
    has: vi.fn(async (_id: string, digest: string) => selections.has(digest)),
    record: vi.fn(async (_id: string, digest: string) => {
      changes.push(`remember:${digest}`);
      selections.add(digest);
    }),
    sources: vi
      .fn<MaintenanceInput['history']['sources']>()
      .mockResolvedValue([`${repository}@${old}`]),
    audit: vi
      .fn<MaintenanceInput['history']['audit']>()
      .mockResolvedValue('aud_00000000-0000-7000-8000-000000000001'),
  };
  const write = vi.fn(async (targetDigest: string) => {
    current = targetDigest;
    changes.push(`pin:${targetDigest}`);
  });
  const input: MaintenanceInput = {
    agentId: 'worker-a',
    reference: old,
    release,
    history,
    selected: async () => old,
    active: vi.fn(async () => active),
    authorize: async () => decision,
    prepare: vi.fn(async () => prepared),
    plan: async (_author, targetDigest) => () => write(targetDigest),
    reload: async () => true,
  };
  return {
    input,
    active,
    prepared,
    history,
    changes,
    write,
    selections,
    changePolicy(value: WorkerMaintenanceDecision) {
      decision = value;
    },
    current: () => current,
  };
}

describe('Worker image selection', () => {
  it('recognizes a human digest pin by acquisition and records both choices around the file change', async () => {
    const f = fixture();
    const runningTurn = f.current();
    expect(await maintainWorkerImage(f.input)).toBeNull();
    expect(f.changes).toEqual([`remember:${old}`, `pin:${next}`, `remember:${next}`]);
    expect(f.current()).toBe(next);
    expect(runningTurn).toBe(old);
    expect(f.history.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        previous: old,
        digest: next,
        outcome: 'succeeded',
        decision: structuredClone(allow),
      })
    );
    expect(await maintainWorkerImage(f.input)).toMatchObject({
      code: 'worker_image_update_already_selected_previously',
    });
    expect(f.write).toHaveBeenCalledTimes(1);
  });

  it.each([
    [],
    ['ghcr.io/example/derived:current'],
    ['ghcr.io/elsewhere/openkit-worker-runtimes:current'],
  ])('keeps custom images even with matching labels', async (...sources) => {
    const f = fixture();
    f.history.sources.mockResolvedValue(sources);
    expect(await maintainWorkerImage(f.input)).toMatchObject({
      code: 'worker_image_update_custom_image',
    });
    expect(f.input.active).not.toHaveBeenCalled();
    expect(f.input.prepare).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
  });

  it('does not ask for permission for a matching index or platform image, or an older App', async () => {
    const f = fixture();
    const unexpectedAuthorize = async (): Promise<WorkerMaintenanceDecision> => {
      throw new Error('Unexpected permission check');
    };
    for (const reference of [release.reference, next])
      expect(
        await maintainWorkerImage({ ...f.input, reference, authorize: unexpectedAuthorize })
      ).toBeNull();
    f.active.releaseTag = 'v0.2.0-rc.11';
    expect(await maintainWorkerImage({ ...f.input, authorize: unexpectedAuthorize })).toBeNull();
    f.changePolicy({
      effect: 'deny',
      reason: 'no_permission',
      policyRevision: allow.policyRevision,
    });
    f.active.releaseTag = 'v0.2.0-rc.9';
    expect(await maintainWorkerImage(f.input)).toMatchObject({
      code: 'worker_image_update_no_permission',
    });
    expect(f.history.audit).not.toHaveBeenCalled();
  });

  it.each(['defaultsDigest', 'layoutDigest'] as const)('requires unchanged %s', async (field) => {
    const f = fixture();
    f.prepared[field] = sha('7');
    expect(await maintainWorkerImage(f.input)).toMatchObject({
      code: 'worker_image_update_defaults_or_layout_changed',
    });
    expect(f.prepared.admit).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
  });

  it.each(['permission_author_inactive', 'permission_expired', 'no_permission'] as const)(
    'stops at a live %s decision before either write',
    async (reason) => {
      const f = fixture();
      const plan: MaintenanceInput['plan'] = async (_author, targetDigest) => {
        f.changePolicy({ effect: 'deny', reason, policyRevision: allow.policyRevision });
        return () => f.write(targetDigest);
      };
      const notice = await maintainWorkerImage({ ...f.input, plan });
      expect(notice?.code).toBe(`worker_image_update_${reason}`);
      if (reason === 'permission_expired') expect(notice?.message).not.toMatch(/administrator/);
      expect(f.prepared.admit).not.toHaveBeenCalled();
      expect(f.write).not.toHaveBeenCalled();
      expect(f.history.audit).not.toHaveBeenCalled();
    }
  );

  it('rechecks permission after defaults admission and before changing the Agent file', async () => {
    const f = fixture();
    f.prepared.admit.mockImplementation(async () =>
      f.changePolicy({
        effect: 'deny',
        reason: 'no_permission',
        policyRevision: allow.policyRevision,
      })
    );
    const onOutcome = vi.fn();
    expect(await maintainWorkerImage({ ...f.input, onOutcome })).toMatchObject({
      code: 'worker_image_update_no_permission',
    });
    expect(f.write).not.toHaveBeenCalled();
    expect(f.history.audit).toHaveBeenCalledExactlyOnceWith({
      agentId: f.input.agentId,
      previous: old,
      digest: next,
      outcome: 'denied',
      decision: { ...allow, effect: 'deny', reason: 'no_permission' },
    });
    expect(onOutcome).toHaveBeenCalledExactlyOnceWith(null);
  });

  it('reports a permission that expired while acquiring the paired image', async () => {
    const f = fixture();
    let authorizedDuringAcquire: boolean | undefined;
    const notice = await maintainWorkerImage({
      ...f.input,
      prepare: async (_reference, authorize) => {
        f.changePolicy({
          effect: 'deny',
          reason: 'permission_expired',
          policyRevision: allow.policyRevision,
        });
        authorizedDuringAcquire = await authorize();
        if (!authorizedDuringAcquire) throw new Error('Denied');
        return f.prepared;
      },
    });
    expect(authorizedDuringAcquire).toBe(false);
    expect(notice?.code).toBe('worker_image_update_permission_expired');
    expect(f.write).not.toHaveBeenCalled();
    expect(f.history.audit).not.toHaveBeenCalled();
  });

  it('keeps the file unchanged when the post-plan history check cannot complete', async () => {
    const f = fixture();
    f.history.has.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('unavailable'));
    expect(await maintainWorkerImage(f.input)).toMatchObject({
      code: 'worker_image_update_history_unavailable',
    });
    expect(f.prepared.admit).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
    expect(f.history.audit).not.toHaveBeenCalled();
  });

  it('does not report a history read failure as a previous selection', async () => {
    const f = fixture();
    f.history.has.mockRejectedValue(new Error('unknown version'));
    expect(await maintainWorkerImage(f.input)).toMatchObject({
      code: 'worker_image_update_history_unavailable',
    });
    expect(f.write).not.toHaveBeenCalled();
  });

  it.each(['defaults_or_layout_changed', 'apply_failed_audited'] as const)(
    'identifies the decision that needs judgment: %s',
    async (reason) => {
      const f = fixture();
      if (reason === 'defaults_or_layout_changed') f.prepared.layoutDigest = sha('7');
      else f.write.mockRejectedValue(new Error('changed revision'));
      const onOutcome = vi.fn();
      await maintainWorkerImage({ ...f.input, onOutcome });
      expect(onOutcome).toHaveBeenCalledExactlyOnceWith({
        agentId: f.input.agentId,
        currentDigest: old,
        targetDigest: next,
        reason,
        auditEventId:
          reason === 'apply_failed_audited' ? 'aud_00000000-0000-7000-8000-000000000001' : null,
        statementId: allow.statementId,
        statementDigest: allow.statementDigest,
        responsibleUserId: allow.responsibleUserId,
      });
    }
  );

  it('does not ask for judgment on a successful selection or when Audit could not commit', async () => {
    for (const fails of [false, true]) {
      const f = fixture();
      let audited = false;
      f.history.audit.mockImplementation(async () => {
        audited = true;
        if (fails) throw new Error('Audit unavailable');
        return 'aud_00000000-0000-7000-8000-000000000001';
      });
      if (fails) {
        f.write.mockRejectedValue(new Error('changed revision'));
      }
      const onOutcome = vi.fn();
      const notice = await maintainWorkerImage({ ...f.input, onOutcome });
      if (fails) {
        expect(notice).toMatchObject({ code: 'worker_image_update_apply_failed' });
        expect(f.current()).toBe(old);
      } else {
        expect(notice).toBeNull();
        expect(f.current()).toBe(next);
      }
      expect(audited).toBe(true);
      expect(onOutcome).toHaveBeenCalledExactlyOnceWith(null);
    }
  });

  it('names the current image and audits a failed configuration write', async () => {
    const f = fixture();
    f.write.mockRejectedValue(new Error('changed revision'));
    const notice = await maintainWorkerImage(f.input);
    expect(notice?.code).toBe('worker_image_update_apply_failed');
    expect(notice?.message).toContain(old);
    expect(f.history.audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failed' }));
  });
});
