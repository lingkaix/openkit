// openkit-test-container-subject
// openkit-test-platform: posix
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const image = process.env.OPENKIT_APP_IMAGE ?? 'openkit/app:dev';
const enabled = process.env.OPENKIT_TEST_APP_IMAGE_RECOVERY === '1';
const temporaryDirectories = [];
const temporaryContainers = [];
const recoveryOwner = {
  displayName: 'Image Recovery User',
  email: 'image-recovery@example.com',
  userId: 'usr_00000000-0000-7000-8000-000000000091',
};

/** Runs one Docker command and retains both output streams in memory. */
function runDocker(args, options = {}) {
  const result = spawnSync('docker', args, {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (options.redactOutput) {
      throw new Error(`docker exited with status ${result.status ?? 'unknown'}; output suppressed`);
    }
    const output = [
      `docker exited with status ${result.status ?? 'unknown'}`,
      result.stderr.trim(),
      result.stdout.trim(),
    ]
      .filter(Boolean)
      .join('\n');
    throw new Error(output);
  }
  return {
    stderr: result.stderr.trim(),
    stdout: result.stdout.trim(),
  };
}

/** Builds the one-shot command prefix for disposable bind mounts. */
function operatorArgs(dataRoot, outputRoot) {
  return [
    'run',
    '--rm',
    '--user',
    `${process.getuid()}:${process.getgid()}`,
    '--mount',
    `type=bind,source=${dataRoot},target=/data/openkit`,
    '--mount',
    `type=bind,source=${outputRoot},target=/recovery`,
    image,
    'openkit-operator',
  ];
}

/** Parses the exact secret-free completion projection. */
function parseRecoverySummary(text, expiresAt) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('Recovery completion output was not valid JSON.');
  }
  assert.deepEqual(Object.keys(value).sort(), [
    'auditEventId',
    'expiresAt',
    'ownerUserId',
    'status',
    'tokenId',
  ]);
  assert.equal(value.expiresAt, expiresAt);
  assert.equal(value.ownerUserId, recoveryOwner.userId);
  assert.equal(value.status, 'completed');
  assert.equal(typeof value.auditEventId, 'string');
  assert.equal(typeof value.tokenId, 'string');
  return value;
}

before(() => {
  if (!enabled) return;
  runDocker(['version', '--format', '{{.Server.Version}}']);
  assert.throws(
    () => runDocker(['image', 'inspect', 'openkit-harness-self-check@@invalid']),
    /status [1-9][0-9]*/u
  );
  process.stdout.write(
    'App-image smoke harness self-check PASS (success=version failure=invalid-reference)\n'
  );
});

after(() => {
  for (const container of temporaryContainers) {
    spawnSync('docker', ['rm', '-f', container], { encoding: 'utf8' });
  }
  for (const directory of temporaryDirectories) rmSync(directory, { force: true, recursive: true });
});

/** Boots the image in server mode and creates the owner through bootstrap.consume, leaving Core running. */
async function bootServerContainerWithOwner(dataRoot, user) {
  const container = `openkit-app-recovery-${randomUUID()}`;
  temporaryContainers.push(container);
  const secret = randomBytes(32).toString('hex');
  runDocker([
    'run',
    '-d',
    '--name',
    container,
    '--user',
    user,
    '--mount',
    `type=bind,source=${dataRoot},target=/data/openkit`,
    '--publish',
    '127.0.0.1::8080',
    '--env',
    'OPENKIT_CORE_MODE=server',
    '--env',
    `BETTER_AUTH_SECRET=${secret}`,
    image,
  ]);
  const published = runDocker(['port', container, '8080/tcp']).stdout;
  const port = published.split(':').at(-1);
  if (!port) throw new Error(`App image published no host port: ${published}`);
  const origin = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 120_000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const health = await fetch(`${origin}/api/health`);
      if (health.ok) {
        ready = true;
        break;
      }
    } catch {
      // The container is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (!ready) {
    const logs = spawnSync('docker', ['logs', container], { encoding: 'utf8' });
    throw new Error(`App image did not become ready.\n${logs.stdout}\n${logs.stderr}`);
  }
  const emission = readFileSync(
    join(dataRoot, 'server', 'files', 'auth', 'bootstrap-token.txt'),
    'utf8'
  );
  const token = /^Token: (\S+)$/m.exec(emission)?.[1];
  if (!token) throw new Error('The running App image wrote no bootstrap Token.');
  const consumed = await fetch(`${origin}/api/app/operations/bootstrap.consume`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      token,
      ownerUserId: recoveryOwner.userId,
      displayName: recoveryOwner.displayName,
      email: recoveryOwner.email,
      password: 'image-recovery-password',
      tokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    }),
  });
  if (consumed.status !== 201) {
    throw new Error(`Public bootstrap returned HTTP ${consumed.status}: ${await consumed.text()}`);
  }
  const created = await consumed.json();
  if (typeof created?.token !== 'string' || typeof created?.record?.tokenId !== 'string') {
    throw new Error('Public bootstrap returned no administrator token.');
  }
  return { adminToken: created.token, adminTokenId: created.record.tokenId, container, origin };
}

/** Boots the image in server mode, creates the owner through bootstrap.consume, then stops Core. */
async function seedOwnerThroughPublicBootstrap(dataRoot, user) {
  const { container } = await bootServerContainerWithOwner(dataRoot, user);
  runDocker(['stop', container]);
  runDocker(['rm', container]);
  temporaryContainers.pop();
}

test('app image runs stopped-server administrator recovery through disposable mounts', {
  skip: process.env.OPENKIT_TEST_APP_IMAGE_RECOVERY !== '1',
}, async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-app-recovery-data-'));
  const outputRoot = mkdtempSync(join(tmpdir(), 'openkit-app-recovery-output-'));
  temporaryDirectories.push(dataRoot, outputRoot);
  const user = `${process.getuid()}:${process.getgid()}`;

  runDocker(['run', '--rm', image, 'openkit-app-smoke']);
  await seedOwnerThroughPublicBootstrap(dataRoot, user);

  const discovered = JSON.parse(
    runDocker([
      ...operatorArgs(dataRoot, outputRoot),
      'admin',
      'recovery-users',
      '--data-root',
      '/data/openkit',
    ]).stdout
  );
  assert.deepEqual(discovered, [recoveryOwner]);

  const expiresAt = new Date(Date.now() + 60 * 60 * 1_000).toISOString();
  const recoveryCommand = [
    ...operatorArgs(dataRoot, outputRoot),
    'admin',
    'recover-access',
    '--data-root',
    '/data/openkit',
    '--owner-user-id',
    recoveryOwner.userId,
    '--expires-at',
    expiresAt,
    '--output',
    '/recovery/admin-recovery.json',
    '--confirm',
    `issue-server-admin-token:${recoveryOwner.userId}:${expiresAt}`,
  ];
  const firstRun = runDocker(recoveryCommand, { redactOutput: true });
  const envelopePath = join(outputRoot, 'admin-recovery.json');
  let envelope;
  try {
    envelope = JSON.parse(readFileSync(envelopePath, 'utf8'));
  } catch {
    throw new Error('Recovery envelope was not valid JSON.');
  }
  if (typeof envelope.token !== 'string' || !/^okt_[A-Za-z0-9_-]+$/u.test(envelope.token)) {
    throw new Error('Recovery envelope did not contain one valid token.');
  }
  if (firstRun.stdout.includes(envelope.token) || firstRun.stderr.includes(envelope.token)) {
    throw new Error('Recovery command exposed credential material.');
  }
  const first = parseRecoverySummary(firstRun.stdout, expiresAt);
  assert.equal(statSync(envelopePath).mode & 0o777, 0o600);
  const retryRun = runDocker(recoveryCommand, { redactOutput: true });
  if (retryRun.stdout.includes(envelope.token) || retryRun.stderr.includes(envelope.token)) {
    throw new Error('Recovery retry exposed credential material.');
  }
  const retry = parseRecoverySummary(retryRun.stdout, expiresAt);
  assert.deepEqual(retry, first);
  process.stdout.write('OpenKit app image administrator recovery smoke PASS\n');
});

test('app image runs the update-helper backup inventory script in its own working directory', {
  skip: process.env.OPENKIT_TEST_APP_IMAGE_RECOVERY !== '1',
}, () => {
  const helperText = readFileSync(new URL('./app-update-helper.py', import.meta.url), 'utf8');
  const script = /GETTING_STARTED_BACKUP_INVENTORY = r"""\n([\s\S]*?)\n"""\n/u.exec(
    helperText
  )?.[1];
  if (typeof script !== 'string') throw new Error('The update helper carries no inventory script.');
  const backupDir = /GETTING_STARTED_BACKUP_DIR = "([^"]+)"/u.exec(helperText)?.[1];
  if (typeof backupDir !== 'string')
    throw new Error('The update helper names no backup directory.');
  const backupRoot = mkdtempSync(join(tmpdir(), 'openkit-inventory-backup-'));
  temporaryDirectories.push(backupRoot);
  const inventoryArgs = (mode) => [
    'run',
    '--rm',
    '--workdir',
    '/app/nanocore',
    '--mount',
    `type=bind,source=${backupRoot},target=${backupDir}`,
    image,
    'node',
    '--input-type=module',
    '--eval',
    script,
    '--',
    backupDir,
    mode,
  ];
  const initialized = runDocker(inventoryArgs('initialize')).stdout;
  assert.match(initialized, /^[a-f0-9]{64}$/u);
  assert.equal(runDocker(inventoryArgs('verify')).stdout, initialized);
  process.stdout.write('OpenKit app image backup inventory smoke PASS\n');
});

test('app image credential.list answer passes the update-helper retained-auth identity', {
  skip: process.env.OPENKIT_TEST_APP_IMAGE_RECOVERY !== '1',
}, async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-app-credential-data-'));
  temporaryDirectories.push(dataRoot);
  const user = `${process.getuid()}:${process.getgid()}`;
  const { adminToken, adminTokenId, container, origin } = await bootServerContainerWithOwner(
    dataRoot,
    user
  );
  try {
    const listed = await fetch(`${origin}/api/app/operations/credential.list`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: '{}',
    });
    if (listed.status !== 200) {
      throw new Error(`credential.list returned HTTP ${listed.status}`);
    }
    const answer = await listed.json();
    const helperPath = fileURLToPath(new URL('./app-update-helper.py', import.meta.url));
    const driver = [
      'import importlib.util, json, sys',
      'spec = importlib.util.spec_from_file_location("update_helper", sys.argv[1])',
      'module = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(module)',
      'rows = module.AppUpdateHelper._auth_store_identity(json.load(sys.stdin))',
      'sys.stdout.write(json.dumps(rows))',
    ].join('\n');
    const projection = spawnSync('python3', ['-I', '-B', '-c', driver, helperPath], {
      encoding: 'utf8',
      input: JSON.stringify(answer),
      maxBuffer: 4 * 1024 * 1024,
    });
    if (projection.error) throw projection.error;
    assert.equal(projection.status, 0, 'update helper refused the real credential.list answer');
    const rows = JSON.parse(projection.stdout);
    const owned = rows.filter((row) => row.tokenId === adminTokenId);
    assert.equal(owned.length, 1);
    assert.equal(owned[0].ownerUserId, recoveryOwner.userId);
    assert.equal(owned[0].scope, 'server-admin');
    assert.equal(owned[0].status, 'active');
  } finally {
    runDocker(['rm', '-f', container]);
    const index = temporaryContainers.indexOf(container);
    if (index !== -1) temporaryContainers.splice(index, 1);
  }
  process.stdout.write('OpenKit app image credential inventory smoke PASS\n');
});

test('the disposable App built in CI identifies its checkout through OCI labels', {
  skip: process.env.OPENKIT_TEST_APP_IMAGE_RECOVERY !== '1' || !process.env.GITHUB_SHA,
}, () => {
  const { stdout } = runDocker(['image', 'inspect', '--format', '{{json .Config.Labels}}', image]);
  const labels = JSON.parse(stdout);
  assert.equal(labels['org.opencontainers.image.source'], 'https://github.com/lingkaix/openkit');
  assert.equal(labels['org.opencontainers.image.revision'], process.env.GITHUB_SHA);
  assert.equal(labels['org.opencontainers.image.version'], `0.0.0-local+${process.env.GITHUB_SHA}`);
});
