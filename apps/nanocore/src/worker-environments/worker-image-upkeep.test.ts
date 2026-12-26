import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthoredAgentConfigSchema } from '@openkit/config-schema';
import { afterEach, expect, it, vi } from 'vitest';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import type { AsyncRuntimeConfigFileService } from '../config/runtime-config-files.js';
import type { PairedWorkerImage } from '../diagnostics/release-identity.js';
import * as policy from '../policy/worker-environment-maintenance.js';
import * as defaults from '../storage/nanohost-desired-objects-storage-ops.js';
import { activeWorkerDigest, planWorkerImageSelection } from './worker-environment-activation.js';
import * as storage from './worker-environment-storage-ops.js';
import { maintainWorkerImage } from './worker-image-maintenance.js';
import { createWorkerImageUpkeep } from './worker-image-upkeep.js';

const digest = (digit: string) => `sha256:${digit.repeat(64)}`;
const repository = 'ghcr.io/example/openkit-worker-runtimes';
const old = digest('1');
const target = digest('2');
const release: PairedWorkerImage = {
  reference: `${repository}@${digest('3')}`,
  releaseTag: 'v0.2.0-rc.10',
  platforms: [
    { platform: 'linux/amd64', digest: target },
    { platform: 'linux/arm64', digest: digest('4') },
  ],
};
function agentWithImage(ref: string) {
  const source = new URL('../../data-templates/config/agents/codex.agent.jsonc', import.meta.url);
  const agent = AuthoredAgentConfigSchema.parse(JSON.parse(readFileSync(source, 'utf8')));
  agent.runtime.image = { kind: 'reference', ref, pullPolicy: 'never' };
  return agent;
}

afterEach(() => {
  vi.restoreAllMocks();
});

const platform = { os: 'linux', architecture: 'amd64' };
function configured(ref: string, app: PairedWorkerImage = release) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-image-'));
  const runtimeConfig = createRuntimeConfigManager({ dataRoot });
  const snapshot = runtimeConfig.current();
  const current = vi.spyOn(runtimeConfig, 'current');
  function publish(image: string) {
    const agent = agentWithImage(image);
    current.mockReturnValue({ ...snapshot, agentManifests: [agent] });
    return agent;
  }
  const agent = publish(ref);
  const record = vi.fn();
  vi.spyOn(storage, 'workerImageSelections').mockReturnValue({
    record,
    has: async () => false,
    sources: async () => [`${repository}@${old}`],
    audit: vi.fn(),
  });
  const read = vi
    .spyOn(defaults, 'readWorkerImageEnvironmentOffMain')
    .mockResolvedValue({ defaults: null, rows: [] });
  const notice = vi.fn();
  const exchange = { waitForSessionReady: vi.fn(async () => {}), runImageObject: vi.fn() };
  const effects = { inspectImage: vi.fn() };
  const upkeep = createWorkerImageUpkeep({
    dataRoot,
    runtimeConfig,
    release: app,
    shutdown: new AbortController().signal,
    files: vi.fn(),
    exchange,
    effects,
    notice,
  });
  return {
    dataRoot,
    agent,
    publish,
    record,
    read,
    notice,
    exchange,
    effects,
    upkeep,
    close: () => rmSync(dataRoot, { recursive: true, force: true }),
  };
}

it.each([release.reference, digest('3')])(
  'uses only a proved platform for the release index %s',
  async (ref) => {
    const f = configured(ref);
    try {
      // Manual activation can use the platform of the Host that inspected the new image.
      expect(await activeWorkerDigest(f.dataRoot, f.agent.runtime.image, release, platform)).toBe(
        target
      );
      expect(
        await activeWorkerDigest(f.dataRoot, f.agent.runtime.image, release, {
          ...platform,
          architecture: 'arm64',
        })
      ).toBe(digest('4'));
      f.read.mockRejectedValue(new Error('Host history read failed'));
      await f.upkeep.recordActive();
      await f.upkeep.select();
      expect(f.record).not.toHaveBeenCalled();
      expect(f.effects.inspectImage).not.toHaveBeenCalled();
      expect(f.notice).toHaveBeenCalledWith(
        f.agent,
        expect.objectContaining({ code: 'worker_image_update_history_unavailable' })
      );
    } finally {
      f.close();
    }
  }
);

const later: PairedWorkerImage = {
  releaseTag: 'v0.2.0-rc.11',
  reference: `${repository}@${digest('7')}`,
  platforms: [
    { platform: 'linux/amd64', digest: digest('8') },
    { platform: 'linux/arm64', digest: digest('9') },
  ],
};
const settled = (imageDigest: string) => ({
  defaults: { imageDigest, defaultsDigest: digest('5'), values: {} },
  rows: [],
});

it.each([release.reference, digest('3')])(
  'leaves a fresh release index silent and records the platform when the Host settles %s',
  async (ref) => {
    const f = configured(ref);
    try {
      await f.upkeep.recordActive();
      expect(f.record).not.toHaveBeenCalled();
      expect(f.notice).not.toHaveBeenCalled();
      await f.upkeep.select();
      expect(f.record).not.toHaveBeenCalled();
      expect(f.notice).not.toHaveBeenCalled();
      f.read.mockResolvedValue(settled(target));
      await f.upkeep.select();
      expect(f.record).toHaveBeenCalledExactlyOnceWith(f.agent.id, target);
      expect(f.notice).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  }
);

it('reports a failed history write even when the release platform is known', async () => {
  const f = configured(target);
  try {
    f.record.mockRejectedValue(new Error('history unavailable'));
    await f.upkeep.recordActive();
    expect(f.notice).toHaveBeenCalledWith(
      f.agent,
      expect.objectContaining({ code: 'worker_image_update_history_unavailable' })
    );
  } finally {
    f.close();
  }
});

it.each([digest('3'), release.reference, target, `${repository}@${target}`])(
  'uses the stored platform after an App change for %s',
  async (ref) => {
    const f = configured(ref, later);
    try {
      const index = ref.endsWith(digest('3'));
      f.read.mockImplementation(async (_, query) => {
        if (index && query.imageDigest === null) return settled(target);
        if (!index && query.imageDigest === target) return settled(target);
        return { defaults: null, rows: [] };
      });
      await f.upkeep.recordActive();
      expect(f.record).toHaveBeenCalledExactlyOnceWith(f.agent.id, target);
      expect(await activeWorkerDigest(f.dataRoot, f.agent.runtime.image, later, platform)).toBe(
        target
      );
      expect(f.notice).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  }
);

it.each([digest('3'), release.reference])(
  'does not treat an unproved former release index as a platform: %s',
  async (ref) => {
    const f = configured(ref, later);
    try {
      await f.upkeep.recordActive();
      await f.upkeep.select();
      expect(
        await activeWorkerDigest(f.dataRoot, f.agent.runtime.image, later, platform)
      ).toBeNull();
      expect(f.record).not.toHaveBeenCalled();
      expect(f.notice).not.toHaveBeenCalled();
      expect(f.effects.inspectImage).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  }
);

it.each([release.reference, digest('3'), target])(
  'remembers the platform and not the index at startup for %s',
  async (ref) => {
    const f = configured(ref);
    try {
      f.read.mockResolvedValue({
        defaults: { imageDigest: target, defaultsDigest: digest('5'), values: {} },
        rows: [],
      });
      await f.upkeep.recordActive();
      expect(f.record).toHaveBeenCalledExactlyOnceWith(f.agent.id, target);
      expect(f.notice).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  }
);

it('a manual rollback blocks a used release, not a genuinely newer unused release', async () => {
  const f = configured(`${repository}@${digest('9')}`);
  try {
    const previous = await activeWorkerDigest(f.dataRoot, f.agent.runtime.image, release, platform);
    expect(previous).toBeNull();
    f.publish(old);
    f.read.mockResolvedValue(settled(old));
    await f.upkeep.recordActive();
    expect(f.record).toHaveBeenCalledExactlyOnceWith(f.agent.id, old);
    const active = {
      digest: old,
      platform: 'linux/amd64',
      defaultsDigest: digest('5'),
      layoutDigest: digest('6'),
      releaseTag: 'v0.2.0-rc.7',
    };
    const write = vi.fn();
    const history = storage.workerImageSelections(f.dataRoot);
    await maintainWorkerImage({
      agentId: f.agent.id,
      reference: old,
      release,
      history,
      selected: async () => old,
      active: async () => active,
      authorize: async () => ({
        effect: 'allow',
        reason: 'association-grant',
        statementId: 'upkeep',
        statementDigest: digest('7'),
        policyRevision: digest('8'),
        responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
      }),
      prepare: async () => ({ ...active, digest: target, admit: vi.fn() }),
      plan: async () => write,
      reload: async () => true,
    });
    expect(write).toHaveBeenCalledOnce();
    expect(f.record).toHaveBeenLastCalledWith(f.agent.id, target);
  } finally {
    f.close();
  }
});

it.each([true, false])(
  'reconciles a notice with the image after reload during inspection (changed: %s)',
  async (changed) => {
    const f = configured(old);
    try {
      f.read.mockResolvedValue({
        defaults: { imageDigest: old, defaultsDigest: digest('5'), values: {} },
        rows: [],
      });
      vi.spyOn(policy, 'currentWorkerMaintenance').mockResolvedValue({
        effect: 'deny',
        reason: 'no_permission',
      });
      f.effects.inspectImage.mockImplementation(async () => {
        f.publish(changed ? target : old);
        return {
          imageDigest: old,
          layout: { platform },
          layoutDigest: digest('6'),
          releaseIdentity: { releaseTag: 'v0.2.0-rc.9' },
        };
      });
      await f.upkeep.select();
      expect(f.effects.inspectImage).toHaveBeenCalledOnce();
      if (changed) expect(f.notice).not.toHaveBeenCalled();
      else {
        expect(f.notice).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ code: 'worker_image_update_no_permission' })
        );
        expect(f.notice.mock.calls[0]?.[0]).not.toBe(f.agent);
      }
    } finally {
      f.close();
    }
  }
);

it('checks the live selection after a Host wait ends offline', async () => {
  const f = configured(old);
  try {
    f.exchange.waitForSessionReady.mockImplementation(async () => {
      f.publish(release.reference);
      throw new Error('offline');
    });
    await f.upkeep.select();
    expect(f.notice).not.toHaveBeenCalled();
  } finally {
    f.close();
  }
});

it('keeps a manual rollback made during preparation even when the restored Agent file passes revision checks', async () => {
  const agent = agentWithImage(old);
  const file = {
    id: 'agents/codex.agent.jsonc',
    path: 'agents/codex.agent.jsonc',
    kind: 'agent' as const,
    exists: true,
    revision: 'initial',
    updatedAt: null,
  };
  let content = JSON.stringify(agent);
  const selected = new Set([old]);
  const updateFile = vi.fn<AsyncRuntimeConfigFileService['updateFile']>(async (input) => {
    if (input.expectedRevision !== file.revision) throw new Error('revision conflict');
    content = input.content ?? '';
    return { file, diagnostics: [] };
  });
  const files: AsyncRuntimeConfigFileService = {
    listFiles: async () => ({ files: [file] }),
    readFile: async () => ({ file, content }),
    updateFile,
    createFile: vi.fn(),
    deleteFile: vi.fn(),
    validate: vi.fn(),
    schemaCatalog: vi.fn(),
  };
  const active = {
    digest: old,
    defaultsDigest: digest('5'),
    layoutDigest: digest('6'),
    platform: 'linux/amd64',
    releaseTag: 'v0.2.0-rc.9',
  };
  const audit = vi.fn();
  const admit = vi.fn();
  const notice = await maintainWorkerImage({
    agentId: agent.id,
    reference: old,
    release,
    selected: async () => old,
    active: async () => active,
    history: {
      sources: async () => [`${repository}@${old}`],
      has: async (_, image) => selected.has(image),
      record: async (_, image) => {
        selected.add(image);
      },
      audit,
    },
    authorize: async () => ({
      effect: 'allow',
      reason: 'association-grant',
      statementId: 'upkeep',
      statementDigest: digest('7'),
      policyRevision: digest('8'),
      responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
    }),
    prepare: async () => {
      for (const image of [target, old]) {
        content = JSON.stringify(agentWithImage(image), null, 2);
        file.revision = image;
        selected.add(image);
      }
      return { ...active, digest: target, admit };
    },
    plan: (_, image) => planWorkerImageSelection(files, agent, image),
    reload: async () => true,
  });
  expect(notice?.code).toBe('worker_image_update_already_selected_previously');
  expect(JSON.parse(content).runtime.image.ref).toBe(old);
  expect(updateFile).not.toHaveBeenCalled();
  expect(admit).not.toHaveBeenCalled();
  expect(audit).not.toHaveBeenCalled();
});

it('does not report an offline update failure for an unproved or custom pin', async () => {
  const f = configured(old);
  try {
    f.exchange.waitForSessionReady.mockRejectedValue(new Error('offline'));
    await f.upkeep.select();
    expect(f.notice).not.toHaveBeenCalled();
    f.read.mockResolvedValue(settled(old));
    storage.workerImageSelections(f.dataRoot).sources = async () => [
      'ghcr.io/example/custom:latest',
    ];
    await f.upkeep.select();
    expect(f.notice).toHaveBeenCalledExactlyOnceWith(
      f.agent,
      expect.objectContaining({ code: 'worker_image_update_custom_image' })
    );
  } finally {
    f.close();
  }
});

it('reports an unavailable Host for older distribution images, not the current index or platform pins', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-image-offline-'));
  try {
    const dir = join(dataRoot, 'config', 'agents');
    mkdirSync(dir, { recursive: true });
    const refs = [
      release.reference,
      digest('3'),
      target,
      digest('4'),
      `${repository}@${target}`,
      old,
      `${repository}@${old}`,
    ];
    for (const [i, ref] of refs.entries()) {
      writeFileSync(
        join(dir, `agent${i}.agent.jsonc`),
        JSON.stringify({ ...agentWithImage(ref), id: `agent_${i}` })
      );
    }
    const runtimeConfig = createRuntimeConfigManager({ dataRoot });
    vi.spyOn(defaults, 'readWorkerImageEnvironmentOffMain').mockResolvedValue(settled(old));
    vi.spyOn(storage, 'workerImageSelections').mockReturnValue({
      sources: async () => [`${repository}@${old}`],
      has: vi.fn(),
      record: vi.fn(),
      audit: vi.fn(),
    });
    expect(runtimeConfig.current().agentManifests).toHaveLength(refs.length);
    const notice = vi.fn();
    const upkeep = createWorkerImageUpkeep({
      dataRoot,
      runtimeConfig,
      release,
      shutdown: new AbortController().signal,
      files: vi.fn(),
      exchange: {
        waitForSessionReady: async () => {
          throw new Error('offline');
        },
        runImageObject: vi.fn(),
      },
      effects: { inspectImage: vi.fn() },
      notice,
    });
    await upkeep.select();
    expect(notice).toHaveBeenCalledTimes(2);
    for (const ref of [old, `${repository}@${old}`]) {
      expect(notice).toHaveBeenCalledWith(
        expect.objectContaining({
          runtime: expect.objectContaining({ image: expect.objectContaining({ ref }) }),
        }),
        expect.objectContaining({
          code: 'worker_image_update_apply_failed',
          message: expect.stringContaining(ref),
        })
      );
    }
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
