import { randomUUID } from 'node:crypto';
import { deriveEntityId } from '@openkit/protocol';
import { NativeEnvironmentRecordSchema } from '@openkit/worker-protocol';
import type { AgentManifest } from '../agents/manifest.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import type { AsyncRuntimeConfigFileService } from '../config/runtime-config-files.js';
import type { PairedWorkerImage } from '../diagnostics/release-identity.js';
import { currentWorkerMaintenance } from '../policy/worker-environment-maintenance.js';
import type { NanoHostObjectExchange } from '../runtime/nanohost-object-exchange.js';
import type {
  PreparedWorkerEnvironmentImage,
  WorkerEnvironmentRuntimeEffects,
} from '../runtime/worker-environment-runtime-effects.js';
import { commandInputHash } from '../storage/control-store-input.js';
import {
  admitWorkerImageEnvironmentOffMain,
  readWorkerImageEnvironmentOffMain,
} from '../storage/nanohost-desired-objects-storage-ops.js';
import { activeWorkerDigest, planWorkerImageSelection } from './worker-environment-activation.js';
import { materializeRuntimeImage } from './worker-environment-preparation.js';
import { workerImageSelections } from './worker-environment-storage-ops.js';
import { workerImageChoice } from './worker-image-choice.js';
import {
  imageFailure,
  imageNotice,
  maintainWorkerImage,
  type WorkerImageNotice,
} from './worker-image-maintenance.js';

interface Upkeep {
  dataRoot: string;
  runtimeConfig: RuntimeConfigManager;
  release: PairedWorkerImage | null;
  shutdown: AbortSignal;
  files: (author: string) => AsyncRuntimeConfigFileService;
  exchange: Pick<NanoHostObjectExchange, 'waitForSessionReady' | 'runImageObject'>;
  effects: Pick<WorkerEnvironmentRuntimeEffects, 'inspectImage'>;
  notice: (agent: AgentManifest, notice: WorkerImageNotice) => void;
}

function facts(image: PreparedWorkerEnvironmentImage, defaultsDigest: string) {
  const { os, architecture } = image.layout.platform;
  return {
    digest: image.imageDigest,
    defaultsDigest,
    layoutDigest: image.layoutDigest,
    platform: `${os}/${architecture}`,
    releaseTag: image.releaseIdentity?.releaseTag ?? null,
  };
}

/** Record the file's current choice before serving human activations, including after an interrupted selection. */
export function createWorkerImageUpkeep(input: Upkeep) {
  const { dataRoot, runtimeConfig, exchange, shutdown, release } = input;
  const history = workerImageSelections(dataRoot);
  const choiceOf = (agent: AgentManifest) => {
    const image = agent.runtime.image;
    const ref = image.kind === 'reference' ? image.ref : null;
    const choice = workerImageChoice(ref, release);
    return { ...choice, ref, key: choice.key ?? commandInputHash(image) };
  };
  const current = (agent: AgentManifest) => {
    const live = runtimeConfig.current().agentManifests.find((a) => a.id === agent.id);
    return live && choiceOf(live).key === choiceOf(agent).key ? live : null;
  };
  const unreadable = new Map<string, string>();
  async function recordActive() {
    for (const agent of runtimeConfig.current().agentManifests) {
      if (shutdown.aborted) return;
      try {
        const digest = await activeWorkerDigest(dataRoot, agent.runtime.image, release);
        if (!digest && choiceOf(agent).kind === 'index')
          throw new Error('Worker platform not established.');
        if (digest) await history.record(agent.id, digest);
      } catch {
        unreadable.set(agent.id, choiceOf(agent).key);
        const live = current(agent);
        if (live) input.notice(live, imageNotice('history_unavailable'));
      }
    }
  }
  async function select() {
    if (!release || shutdown.aborted) return;
    if (!runtimeConfig.current().agentManifests.length) return;
    try {
      await exchange.waitForSessionReady(AbortSignal.any([shutdown, AbortSignal.timeout(300_000)]));
    } catch {
      if (!shutdown.aborted)
        for (const agent of runtimeConfig.current().agentManifests) {
          const choice = choiceOf(agent);
          if (unreadable.get(agent.id) === choice.key)
            input.notice(agent, imageNotice('history_unavailable'));
          else if (choice.kind === 'candidate' && choice.ref)
            input.notice(agent, imageFailure(choice.ref));
        }
      return;
    }
    const notices = new Map<AgentManifest, WorkerImageNotice>();
    for (const initial of runtimeConfig.current().agentManifests) {
      if (shutdown.aborted) return;
      const agent = current(initial);
      if (!agent) continue;
      if (unreadable.get(agent.id) === choiceOf(agent).key) {
        notices.set(agent, imageNotice('history_unavailable'));
        continue;
      }
      const image = agent.runtime.image;
      const signal = AbortSignal.any([shutdown, AbortSignal.timeout(300_000)]);
      const notice = await maintainWorkerImage({
        agentId: agent.id,
        reference: choiceOf(agent).ref,
        release,
        history,
        authorize: async () => {
          signal.throwIfAborted();
          return currentWorkerMaintenance({ dataRoot, runtimeConfig }, agent.id);
        },
        selected: async () => {
          const live = current(agent);
          return live ? activeWorkerDigest(dataRoot, live.runtime.image, release) : null;
        },
        active: async (digest) => {
          const { defaults } = await readWorkerImageEnvironmentOffMain(
            dataRoot,
            {
              imageDigest: digest,
              inputDigest: commandInputHash(materializeRuntimeImage(image)),
              mode: 'defaults',
            },
            { signal }
          );
          if (!defaults) return null;
          const inspected = await input.effects.inspectImage({
            authorize: () => !signal.aborted,
            imageDigest: digest,
            // Inspection is a new observation even when the release has not changed.
            requestId: randomUUID(),
            signal,
          });
          return facts(inspected, defaults.defaultsDigest);
        },
        prepare: async (reference, authorize) => {
          const declaration = {
            kind: 'reference',
            ref: reference,
            pullPolicy: 'if-not-present',
          } as const;
          const contentDigest = commandInputHash({ agentId: agent.id, release, declaration });
          const candidate = {
            authoredArtifactId: deriveEntityId('ar', ['worker_environment_release', contentDigest]),
            authoredArtifactVersion: 1 as const,
            authoredContentDigest: contentDigest,
            inputDigest: commandInputHash(declaration),
          };
          const objectId = commandInputHash(candidate).slice('sha256:'.length);
          if (!(await authorize())) throw new Error('Worker image permission changed.');
          const { digest } = await exchange.runImageObject({
            objectId,
            operation: 'image.acquire',
            spec: { operation: 'acquire', imageReference: reference },
            settlementMeta: { operation: 'image.acquire', ...candidate },
            signal,
          });
          if (typeof digest !== 'string' || !reference.endsWith(`@${digest}`))
            throw new Error('Unexpected Worker image digest.');
          const inspected = await input.effects.inspectImage({
            authorize,
            imageDigest: digest,
            requestId: randomUUID(),
            signal,
          });
          const environment = NativeEnvironmentRecordSchema.parse({
            imageDigest: digest,
            ...inspected.environmentDefaults,
          });
          return {
            ...facts(inspected, environment.defaultsDigest),
            admit: async () => {
              await admitWorkerImageEnvironmentOffMain(
                dataRoot,
                { candidate, environment },
                { signal }
              );
            },
          };
        },
        plan: (author, digest) => planWorkerImageSelection(input.files(author), agent, digest),
        reload: async () =>
          (await runtimeConfig.reload({ dryRun: false, mode: 'safe' })).status === 'applied',
      });
      if (notice) notices.set(agent, notice);
    }
    for (const [agent, notice] of notices) {
      const live = current(agent);
      if (live) input.notice(live, notice);
    }
  }
  return { recordActive, select };
}
