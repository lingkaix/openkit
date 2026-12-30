import { randomUUID } from 'node:crypto';
import { deriveEntityId } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { NativeEnvironmentRecordSchema } from '@openkit/worker-protocol';
import type { OperationsAgentStartResult } from '../administration/operations-agent.js';
import type { AgentManifest } from '../agents/manifest.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import type { PairedWorkerImage } from '../diagnostics/release-identity.js';
import {
  admitWorkerImageEnvironmentOffMain,
  readWorkerImageEnvironmentOffMain,
} from '../hosts/nanohost-desired-objects-storage-ops.js';
import type { NanoHostObjectExchange } from '../hosts/nanohost-object-exchange.js';
import { currentWorkerMaintenance } from '../policy/worker-environment-maintenance.js';
import type {
  PreparedWorkerEnvironmentImage,
  WorkerEnvironmentRuntimeEffects,
} from '../runtime/worker-environment-runtime-effects.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { activeWorkerDigest, planWorkerImageSelection } from './worker-environment-activation.js';
import {
  materializeRuntimeImage,
  type ReadSelectedAgentConfiguration,
} from './worker-environment-preparation.js';
import { workerImageSelections } from './worker-environment-storage-ops.js';
import { workerImageChoice } from './worker-image-choice.js';
import {
  imageNotice,
  maintainWorkerImage,
  type WorkerImageJudgment,
  type WorkerImageNotice,
} from './worker-image-maintenance.js';

export type WorkerImageOutcomeHandler = (
  judgment: WorkerImageJudgment
) => Promise<OperationsAgentStartResult>;

interface Upkeep {
  onJudgment?: WorkerImageOutcomeHandler;
  dataRoot: string;
  runtimeConfig: RuntimeConfigManager;
  release: PairedWorkerImage | null;
  shutdown: AbortSignal;
  readSelectedAgentConfig: ReadSelectedAgentConfiguration;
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
  async function remember(agent: AgentManifest) {
    try {
      const digest = await activeWorkerDigest(dataRoot, agent.runtime.image, release);
      if (digest) await history.record(agent.id, digest);
    } catch {
      unreadable.set(agent.id, choiceOf(agent).key);
    }
  }
  async function recordActive() {
    for (const agent of runtimeConfig.current().agentManifests) {
      if (shutdown.aborted) return;
      await remember(agent);
      const live = current(agent);
      if (live && unreadable.get(agent.id) === choiceOf(agent).key)
        input.notice(live, imageNotice('history_unavailable'));
    }
  }
  async function select() {
    if (!release || shutdown.aborted) return;
    if (!runtimeConfig.current().agentManifests.length) return;
    let online = true;
    try {
      await exchange.waitForSessionReady(AbortSignal.any([shutdown, AbortSignal.timeout(300_000)]));
    } catch {
      online = false;
    }
    const notices = new Map<AgentManifest, WorkerImageNotice>();
    for (const initial of runtimeConfig.current().agentManifests) {
      if (shutdown.aborted) return;
      const agent = current(initial);
      if (!agent) continue;
      const choice = choiceOf(agent);
      // A fresh installation can start before the Host settles the release index.
      if (online && choice.kind === 'index' && unreadable.get(agent.id) !== choice.key)
        await remember(agent);
      if (unreadable.get(agent.id) === choice.key) {
        notices.set(agent, imageNotice('history_unavailable'));
        continue;
      }
      const image = agent.runtime.image;
      const signal = AbortSignal.any([shutdown, AbortSignal.timeout(300_000)]);
      let judgment: WorkerImageJudgment | null = null;
      const notice = await maintainWorkerImage({
        onOutcome: (outcome) => {
          judgment = outcome;
        },
        agentId: agent.id,
        reference: choice.ref,
        release,
        history,
        authorize: async (requested) => {
          signal.throwIfAborted();
          return currentWorkerMaintenance({ dataRoot, runtimeConfig }, agent.id, requested);
        },
        selected: async () => {
          const live = current(agent);
          return live ? activeWorkerDigest(dataRoot, live.runtime.image, release) : null;
        },
        active: !online
          ? null
          : async (digest) => {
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
        plan: (_author, digest, permission) =>
          planWorkerImageSelection({
            dataRoot,
            readSelectedAgentConfig: input.readSelectedAgentConfig,
            agent,
            digest,
            permission,
            signal,
          }),
        reload: async () => {
          const selected = await input.readSelectedAgentConfig(agent.id, signal);
          if (!selected) return false;
          runtimeConfig.publishCommittedConfigRevision(
            { scopeKind: 'server', ownerId: 'server', kind: 'agent', instanceId: agent.id },
            selected.document,
            false,
            {
              revisionId: selected.readSet.expectedRevision,
              documentDigest: selected.documentDigest,
            }
          );
          return true;
        },
      });
      if (!notice) continue;
      notices.set(agent, notice);
      if (judgment && input.onJudgment && !shutdown.aborted) {
        try {
          const result = await input.onJudgment(judgment);
          if (result.kind === 'started' || result.kind === 'already-handled') {
            notices.set(agent, {
              code: notice.code,
              message: `${notice.message} Review the recommendation in Server administration Thread ${result.threadId}.`,
            });
          }
        } catch (error) {
          // A failed handoff leaves the mechanical notice intact for this Agent.
          if (!shutdown.aborted)
            logRedactedErrorCause('worker_image_judgment_failed', error, { agentId: agent.id });
        }
      }
    }
    for (const [agent, notice] of notices) {
      const live = current(agent);
      if (live) input.notice(live, notice);
    }
  }
  return { recordActive, select };
}
