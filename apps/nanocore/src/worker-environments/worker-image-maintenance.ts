import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import type { PairedWorkerImage } from '../diagnostics/release-identity.js';
import type { WorkerMaintenanceDecision } from '../policy/worker-environment-maintenance.js';
import type { workerImageSelections } from './worker-environment-storage-ops.js';

type Permission = Extract<WorkerMaintenanceDecision, { effect: 'allow' }>;
interface ImageFacts {
  digest: string;
  defaultsDigest: string;
  layoutDigest: string;
  platform: string;
  releaseTag: string | null;
}

export interface MaintenanceInput {
  agentId: string;
  reference: string | null;
  release: PairedWorkerImage;
  history: ReturnType<typeof workerImageSelections>;
  selected: () => Promise<string | null>;
  active: (digest: string) => Promise<ImageFacts | null>;
  authorize: () => Promise<WorkerMaintenanceDecision>;
  prepare: (
    reference: string,
    authorize: () => Promise<boolean>
  ) => Promise<ImageFacts & { admit: () => Promise<void> }>;
  plan: (author: string, digest: string) => Promise<() => Promise<void>>;
  reload: () => Promise<boolean>;
}

const messages = {
  custom_image:
    'This Agent uses its own Worker image. Core does not replace it. Prepare and activate a new image manually.',
  no_permission:
    'A newer Worker image is available. Server Policy does not permit this update. Select it manually or grant permission.',
  permission_expired:
    'The permission to select a newer Worker image has expired. Renew it or select the image manually.',
  permission_author_inactive:
    'The person who gave permission to select the newer Worker image is no longer an administrator. Ask an administrator to grant permission.',
  already_selected_previously:
    'This Agent used this Worker image before. Core does not select it again. Select it manually if you want it.',
  history_unavailable:
    'Core could not verify the record of previously selected Worker images. Check the record before selecting another image.',
  defaults_or_layout_changed:
    'The newer Worker image changes the default settings or storage layout. Check it and select it manually.',
};

export interface WorkerImageNotice {
  code: string;
  message: string;
}
export function imageNotice(reason: keyof typeof messages): WorkerImageNotice {
  return { code: `worker_image_update_${reason}`, message: messages[reason] };
}
export function imageFailure(present: string): WorkerImageNotice {
  return {
    code: 'worker_image_update_apply_failed',
    message: `Core could not finish the Worker image update. Present image: ${present}. Check the selection before restarting Core.`,
  };
}

/** The release path publishes stable versions and numbered release candidates only. */
function isNewer(target: string, current: string | null) {
  const parts = (tag: string) =>
    /^v(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?$/
      .exec(tag)
      ?.slice(1)
      .map((n) => (n === undefined ? Infinity : Number(n)));
  const newer = parts(target);
  const older = current && parts(current);
  if (!newer || !older) return false;
  const at = newer.findIndex((value, i) => value !== older[i]);
  return at >= 0 && newer[at]! > older[at]!;
}

/** One selection attempt, without stopping or replacing any running Worker. */
export async function maintainWorkerImage(
  input: MaintenanceInput
): Promise<WorkerImageNotice | null> {
  const { agentId, reference, release, history } = input;
  if (!reference) return imageNotice('custom_image');
  const [repository, index] = release.reference.split('@');
  if (
    reference === release.reference ||
    reference === index ||
    release.platforms.some((p) => p.digest === reference)
  )
    return null;
  const fromDistribution = (ref: string) =>
    ref.startsWith(`${repository}@sha256:`) || ref.startsWith(`${repository}:`);
  if (!/^sha256:[a-f0-9]{64}$/.test(reference) && !fromDistribution(reference))
    return imageNotice('custom_image');
  let present = reference;
  let refusal: WorkerImageNotice | undefined;
  try {
    const selected = await input.selected();
    if (!selected) return imageNotice('custom_image');
    present = selected;
    const sources = await history.sources(selected);
    if (!sources.length || !sources.every(fromDistribution)) return imageNotice('custom_image');
    const active = await input.active(selected);
    if (!active) return imageNotice('custom_image');
    if (active.digest !== selected) return imageFailure(present);
    const target = release.platforms.find((p) => p.platform === active.platform);
    if (!target) return imageFailure(present);
    const { digest } = target;
    if (present === digest || present === index) return null;
    if (!isNewer(release.releaseTag, active.releaseTag)) return null;
    try {
      if (await history.has(agentId, digest)) return imageNotice('already_selected_previously');
    } catch {
      return imageNotice('history_unavailable');
    }
    const permission = await input.authorize();
    if (permission.effect === 'deny') return imageNotice(permission.reason);
    const check = async (): Promise<WorkerMaintenanceDecision> => {
      const current = await input.authorize();
      if (current.effect === 'deny') return current;
      return current.statementDigest === permission.statementDigest &&
        current.responsibleUserId === permission.responsibleUserId
        ? current
        : { effect: 'deny', reason: 'no_permission' };
    };
    const prepared = await input.prepare(`${repository}@${digest}`, async () => {
      const current = await check();
      if (current.effect === 'allow') return true;
      refusal = imageNotice(current.reason);
      return false;
    });
    if (refusal) return refusal;
    if (prepared.digest !== digest || prepared.platform !== active.platform)
      return imageFailure(present);
    if (
      prepared.defaultsDigest !== active.defaultsDigest ||
      prepared.layoutDigest !== active.layoutDigest
    )
      return imageNotice('defaults_or_layout_changed');
    const write = await input.plan(permission.responsibleUserId, digest);
    try {
      await history.record(agentId, present);
    } catch {
      return imageNotice('history_unavailable');
    }
    const beforeDefaults = await check();
    if (beforeDefaults.effect === 'deny') return imageNotice(beforeDefaults.reason);
    const previous = present;
    let outcome: 'failed' | 'succeeded' = 'failed';
    let decision: Permission = beforeDefaults;
    try {
      await prepared.admit();
      const final = await check();
      if (final.effect === 'deny') return imageNotice(final.reason);
      decision = final;
      await write();
      present = digest;
      await history.record(agentId, digest);
      if (!(await input.reload())) return imageFailure(present);
      outcome = 'succeeded';
      return null;
    } finally {
      await history.audit({ agentId, previous, digest, decision, outcome });
    }
  } catch (error) {
    if (refusal) return refusal;
    logRedactedErrorCause('worker_image_selection_failed', error, { agentId });
    return imageFailure(present);
  }
}
