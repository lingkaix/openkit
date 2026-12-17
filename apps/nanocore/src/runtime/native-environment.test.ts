import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthoredAgentConfigSchema } from '@openkit/config-schema';
import { canonicalNativeEnvironment } from '@openkit/worker-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { type CoreDb, openCoreDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { readNativeImageEnvironmentForFixture } from '../storage/test-support/native-environment.fixture.js';
import { mutateAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import {
  admitTestNativeImageEnvironment,
  seedTestNativeImageSettlement,
} from '../test-support/native-environment.js';
import { disposeTestStore } from '../test-support/store.js';
import { readImageEnvironment, resolvePublicNativeEnvironment } from './native-environment.js';
import { TurnStartValidationError } from './orchestrator.js';

const imageDigest = `sha256:${'d'.repeat(64)}`;
const roots: string[] = [];
const dbs: CoreDb[] = [];
afterEach(async () => {
  const databases = dbs.splice(0);
  for (const root of roots.splice(0)) {
    await disposeTestStore(root, ...databases.filter((db) => db.dataRoot === root));
  }
});

/** One actual authored manifest, not an environment-specific parallel setup format. */
function nativeEnvironmentManifest(environment: Record<string, string | null> = {}) {
  return AuthoredAgentConfigSchema.parse({
    schemaVersion: 1,
    id: 'agent_native',
    displayName: 'Native',
    models: { preferredLogicalModelId: 'reasoning', allowedLogicalModelIds: ['reasoning'] },
    runtime: {
      adapter: 'pi',
      kind: 'pi',
      image: { kind: 'reference', pullPolicy: 'never', ref: imageDigest },
      environment,
      binaries: [
        { id: 'shim', path: '/usr/local/bin/openkit-worker-shim' },
        { id: 'pi', path: '/usr/local/bin/pi' },
      ],
    },
    sandbox: { network: [] },
  });
}

/** Admits synthetic non-secret defaults through the production settlement path. */
async function fixture(
  values: Record<string, string> = { DEFAULT: 'from-image', EMPTY: '', HOME: '/image/home' }
) {
  const root = mkdtempSync(join(tmpdir(), 'openkit-native-resolution-'));
  roots.push(root);
  const db = openCoreDb(root);
  dbs.push(db);
  applyMigrations(db);
  const candidate = {
    authoredArtifactId: 'ar_00000000-0000-7b55-8ddd-fe0fdfdd5f21',
    authoredArtifactVersion: 1 as const,
    authoredContentDigest: `sha256:${'a'.repeat(64)}`,
    inputDigest: `sha256:${'b'.repeat(64)}`,
  };
  const defaultsDigest = `sha256:${createHash('sha256').update(canonicalNativeEnvironment(values)).digest('hex')}`;
  // The retired Core image writer has no product caller; seed the admitted NanoHost file of this root.
  await seedTestNativeImageSettlement(db, {
    ...candidate,
    requestId: '1'.repeat(64),
    operation: 'image.acquire',
    outcome: { kind: 'success', imageDigest },
  });
  return { db, candidate, defaults: { imageDigest, defaultsDigest, values } };
}

/** Reads off-Main image defaults and resolves the public native environment through the current two-step seam. */
async function resolveFromAdmitted(
  db: CoreDb | undefined,
  manifest: ReturnType<typeof nativeEnvironmentManifest>
) {
  const { defaults } = await readImageEnvironment(db, manifest, 'defaults');
  return resolvePublicNativeEnvironment(manifest, defaults);
}

describe('public native environment resolution', () => {
  it('blocks absent or merely acquired defaults without dispatching any image effect', async () => {
    const f = await fixture();
    await expect(resolveFromAdmitted(undefined, nativeEnvironmentManifest())).rejects.toThrow(
      new TurnStartValidationError(
        'operation_storage_unavailable',
        'NanoHost environment storage is unavailable.',
        503
      )
    );
    await expect(resolveFromAdmitted(f.db, nativeEnvironmentManifest())).rejects.toThrow(
      new TurnStartValidationError(
        'worker_environment_preparation_required',
        'Agent "agent_native" requires Worker environment preparation and activation before starting work; verified image defaults are unavailable.',
        409
      )
    );
  });
  it('keeps corrupt admitted defaults distinct from missing preparation', async () => {
    const f = await fixture();
    await mutateAdmittedTestNanoHost(f.db, (sqlite) =>
      sqlite
        .prepare('UPDATE worker_image_settlements SET native_environment_json = ?')
        .run('{invalid-json')
    );
    expect(() => readNativeImageEnvironmentForFixture(f.db.dataRoot, imageDigest)).toThrow(
      SyntaxError
    );
    await expect(resolveFromAdmitted(f.db, nativeEnvironmentManifest())).rejects.toThrow(
      expect.objectContaining({ code: 'operation_storage_unavailable', status: 503 })
    );
  });
  it('inherits, overrides, suppresses and restores empty/literal values while excluding managed defaults', async () => {
    const f = await fixture();
    await admitTestNativeImageEnvironment(f.db, f.candidate, f.defaults);
    expect(
      await resolveFromAdmitted(
        f.db,
        nativeEnvironmentManifest({ DEFAULT: null, NEW_SETTING: 'x=y\n', EMPTY: '' })
      )
    ).toEqual({
      imageDigest,
      defaultsDigest: f.defaults.defaultsDigest,
      values: { EMPTY: '', NEW_SETTING: 'x=y\n' },
    });
    expect(
      await resolveFromAdmitted(f.db, nativeEnvironmentManifest({ DEFAULT: 'from-image' }))
    ).toEqual(await resolveFromAdmitted(f.db, nativeEnvironmentManifest()));
    expect((await resolveFromAdmitted(f.db, nativeEnvironmentManifest())).values).toEqual({
      DEFAULT: 'from-image',
      EMPTY: '',
    });
  });
  it('refuses protected overrides and credential collisions, including null removals', async () => {
    const f = await fixture();
    await admitTestNativeImageEnvironment(f.db, f.candidate, f.defaults);
    expect(() => nativeEnvironmentManifest({ HOME: null })).toThrow();
    const protectedManifest = nativeEnvironmentManifest();
    protectedManifest.runtime.environment = { HOME: null };
    await expect(resolveFromAdmitted(f.db, protectedManifest)).rejects.toThrow(
      'authority conflict'
    );
    const manifest = nativeEnvironmentManifest({ DEFAULT: null });
    manifest.sandbox.credentialDeclarations = [
      {
        id: 'credential',
        visibility: 'runtime-env',
        targetEnvVarName: 'DEFAULT',
        grantRef: 'grant',
      },
    ];
    await expect(resolveFromAdmitted(f.db, manifest)).rejects.toThrow('authority conflict');
    manifest.runtime.environment = {};
    await expect(resolveFromAdmitted(f.db, manifest)).rejects.toThrow('credential collision');
  });
  it.each(['DSH_HOME', 'DSH_PERMISSION_MODE', 'DSH_TELEMETRY_MODE', 'DSH_TELEMETRY_OTLP_URL'])(
    'refuses DeepSeek public override or removal of %s at resolution',
    async (name) => {
      const f = await fixture();
      await admitTestNativeImageEnvironment(f.db, f.candidate, f.defaults);
      const manifest = nativeEnvironmentManifest();
      manifest.runtime.adapter = 'deepseek';
      for (const value of ['literal-canary', null]) {
        manifest.runtime.environment = { [name]: value };
        await expect(resolveFromAdmitted(f.db, manifest)).rejects.toThrow('authority conflict');
      }
    }
  );
  it('filters DeepSeek managed image defaults while resolving ordinary public settings', async () => {
    const f = await fixture({
      DSH_HOME: 'image-home',
      DSH_PERMISSION_MODE: 'image-mode',
      DSH_TELEMETRY_MODE: 'image-telemetry',
      DSH_TELEMETRY_OTLP_URL: 'image-url',
      DSH_PUBLIC_SETTING: 'from-image',
    });
    await admitTestNativeImageEnvironment(f.db, f.candidate, f.defaults);
    const manifest = nativeEnvironmentManifest({ DSH_PUBLIC_SETTING: 'public-canary' });
    manifest.runtime.adapter = 'deepseek';
    expect(await resolveFromAdmitted(f.db, manifest)).toEqual({
      imageDigest,
      defaultsDigest: f.defaults.defaultsDigest,
      values: { DSH_PUBLIC_SETTING: 'public-canary' },
    });
  });
  it('resolves prototype-looking names literally instead of assigning object authority', async () => {
    const f = await fixture();
    await admitTestNativeImageEnvironment(f.db, f.candidate, f.defaults);
    const overrides = JSON.parse('{"__proto__":"literal","constructor":"own"}');
    expect(
      (await resolveFromAdmitted(f.db, nativeEnvironmentManifest(overrides))).values
    ).toMatchObject(overrides);
  });
  it('refuses a combined map outside the final bound even when both inputs fit separately', async () => {
    const f = await fixture(
      Object.fromEntries(Array.from({ length: 128 }, (_, i) => [`DEFAULT_${i}`, '']))
    );
    await admitTestNativeImageEnvironment(f.db, f.candidate, f.defaults);
    await expect(
      resolveFromAdmitted(f.db, nativeEnvironmentManifest({ EXTRA: 'x' }))
    ).rejects.toThrow();
  });
});
