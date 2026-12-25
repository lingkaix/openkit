// openkit-test-platform: posix
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { NANOCORE_HTTP_SERVER_OPTIONS } from '../apps/nanocore/src/http-server-options.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const caddyfile = join(repoRoot, 'Caddyfile');
const dockerfile = join(repoRoot, 'containers', 'app', 'Dockerfile');
const entrypoint = join(repoRoot, 'containers', 'app', 'entrypoint.sh');

test('retires every upstream idle connection well before configured NanoCore idle close', async () => {
  const source = await readFile(caddyfile, 'utf8');
  const transport = source.match(
    /^\(nanocore_transport\) \{\s+transport http \{\s+(?:#[^\n]*\n\s*)?keepalive (\d+)s\s+\}\s+\}/mu
  );
  // Caddy 2.6.2 defaults to two minutes when no transport is configured.
  // https://github.com/caddyserver/caddy/blob/v2.6.2/modules/caddyhttp/reverseproxy/httptransport.go
  const proxyIdleTimeoutMs = transport ? Number(transport[1]) * 1000 : 120_000;
  const server = createServer(NANOCORE_HTTP_SERVER_OPTIONS);
  assert.ok(
    proxyIdleTimeoutMs > 0 && proxyIdleTimeoutMs < server.keepAliveTimeout,
    `Caddy idle timeout ${proxyIdleTimeoutMs}ms must be below NanoCore's ${server.keepAliveTimeout}ms`
  );
  assert.ok(
    server.keepAliveTimeout + server.keepAliveTimeoutBuffer - proxyIdleTimeoutMs >= 30_000,
    'NanoCore idle close must leave Caddy at least 30 seconds of stall margin'
  );
  assert.equal([...source.matchAll(/^\s*keepalive /gmu)].length, 1, source);
  const proxies = [...source.matchAll(/reverse_proxy 127\.0\.0\.1:\{\$OPENKIT_HTTP_PORT:4317\}/gu)];
  assert.ok(proxies.length > 0, source);
  const configuredProxies = [
    ...source.matchAll(
      /reverse_proxy 127\.0\.0\.1:\{\$OPENKIT_HTTP_PORT:4317\} \{\s+import nanocore_transport(?:\s+flush_interval -1)?\s+\}/gu
    ),
  ];
  assert.equal(configuredProxies.length, proxies.length, source);
});

test('preserves exact Artifact download length by excluding downloads from compression', async () => {
  const source = await readFile(caddyfile, 'utf8');
  assert.match(
    source,
    /@compressed \{\s+(?:#[^\n]*\n\s*)?not path \/api\/workspaces\/\*\/threads\/\*\/events \/api\/app\/operations\/artifact\.download\s+\}\s+encode @compressed gzip/u
  );
});

test('uses the App HTTP upstream without publishing NanoHost transport', async () => {
  const source = await readFile(caddyfile, 'utf8');
  const privateTransport = source.indexOf('handle /api/nanohost/transport/*');
  const publicApi = source.indexOf('handle /api/*');

  assert.ok(privateTransport >= 0 && privateTransport < publicApi, source);
  assert.match(source.slice(privateTransport, publicApi), /respond 404/u);
  assert.doesNotMatch(source, /h2c:\/\//u);
});

test('proxies the exact remote MCP path to the App before the Web catch-all', async () => {
  const source = await readFile(caddyfile, 'utf8');
  const remoteMcp = source.indexOf('handle /mcp {');
  const webCatchAll = source.indexOf('handle {');

  assert.ok(remoteMcp >= 0 && remoteMcp < webCatchAll, source);
  assert.match(
    source.slice(remoteMcp, webCatchAll),
    /^handle \/mcp \{\s+reverse_proxy 127\.0\.0\.1:\{\$OPENKIT_HTTP_PORT:4317\} \{\s+import nanocore_transport\s+\}\s+\}/u
  );
  assert.doesNotMatch(source, /handle \/mcp\*/u);
  assert.doesNotMatch(source, /handle \/mcp\//u);
});

test('writes App release identity from build arguments and does not publish it as ENV', async () => {
  const source = await readFile(dockerfile, 'utf8');
  assert.match(source, /ARG OPENKIT_RELEASE_TAG\nARG OPENKIT_SOURCE_COMMIT\n/u);
  assert.match(source, /\/usr\/local\/lib\/openkit\/release-identity\.json/u);
  assert.match(source, /Config\.Env/u);
  assert.match(source, /releaseTag===null&&sourceCommit===null/u);
  assert.doesNotMatch(source, /ENV OPENKIT_RELEASE_TAG/u);
  assert.doesNotMatch(source, /ENV OPENKIT_SOURCE_COMMIT/u);

  const root = await mkdtemp(join(tmpdir(), 'openkit-app-build-identity-'));
  try {
    const script = source.match(/^RUN node -e '(.*release-identity\.json.*)'$/mu)?.[1];
    assert.ok(script, 'the build identity must be written by the image build');
    const isolated = script.replaceAll('/usr/local/lib/openkit', root);
    const sourceCommit = 'c'.repeat(40);
    for (const releaseTag of ['', 'v0.1.0-rc.10']) {
      const result = spawnSync(process.execPath, ['-e', isolated], {
        env: {
          ...process.env,
          OPENKIT_SOURCE_COMMIT: sourceCommit,
          OPENKIT_RELEASE_TAG: releaseTag,
        },
        encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(await readFile(join(root, 'release-identity.json'), 'utf8')), {
        sourceCommit,
        releaseTag: releaseTag || null,
      });
    }
    const digest = (character) => `sha256:${character.repeat(64)}`;
    const reference = `ghcr.io/example/openkit-worker-runtimes@${digest('e')}`;
    const released = spawnSync(process.execPath, ['-e', isolated], {
      env: {
        ...process.env,
        OPENKIT_SOURCE_COMMIT: sourceCommit,
        OPENKIT_RELEASE_TAG: 'v0.1.0-rc.10',
        OPENKIT_WORKER_IMAGE: reference,
        OPENKIT_WORKER_IMAGE_PLATFORMS: `linux/amd64=${digest('1')} linux/arm64=${digest('2')}`,
      },
      encoding: 'utf8',
    });
    assert.equal(released.status, 0, released.stderr);
    assert.deepEqual(JSON.parse(await readFile(join(root, 'release-identity.json'), 'utf8')), {
      sourceCommit,
      releaseTag: 'v0.1.0-rc.10',
      workerImage: {
        reference,
        platforms: [
          { platform: 'linux/amd64', digest: digest('1') },
          { platform: 'linux/arm64', digest: digest('2') },
        ],
      },
    });
    await rm(join(root, 'release-identity.json'));
    const uninjected = spawnSync(process.execPath, ['-e', isolated], {
      env: { ...process.env, OPENKIT_SOURCE_COMMIT: '', OPENKIT_RELEASE_TAG: '' },
      encoding: 'utf8',
    });
    assert.equal(uninjected.status, 0, uninjected.stderr);
    await assert.rejects(readFile(join(root, 'release-identity.json')), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('routes container signals through the supervising entrypoint exactly once', async () => {
  const source = await readFile(dockerfile, 'utf8');
  assert.match(source, /ENTRYPOINT \["tini", "--", "\/usr\/local\/bin\/openkit-app-entrypoint"\]/u);
  assert.doesNotMatch(source, /ENTRYPOINT \["tini", "-g"/u);
});

test('image healthcheck requires both the Web root and healthy API through the configured port', async () => {
  const source = await readFile(dockerfile, 'utf8');
  const command = JSON.parse(source.match(/^HEALTHCHECK .* CMD (\[.*\])$/mu)?.[1] ?? 'null');
  assert.ok(Array.isArray(command), 'Image healthcheck must provide an executable command');
  let scenario = 'healthy';
  const server = createServer((req, res) => {
    const api = req.url === '/api/health';
    if (scenario === (api ? 'api-down' : 'web-down') || (api && scenario === 'api-starting')) {
      res.statusCode = 503;
    }
    res.end(
      api
        ? JSON.stringify({
            status:
              scenario === 'api-bad' ? 'failed' : scenario === 'api-starting' ? 'starting' : 'ok',
            service: 'nanocore',
          })
        : scenario === 'web-bad'
          ? 'missing Web app'
          : '<div id="root">Starting OpenKit...</div>'
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    for (scenario of ['healthy', 'api-down', 'api-starting', 'web-down', 'api-bad', 'web-bad']) {
      const result = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, command.slice(1), {
          env: { ...process.env, CADDY_HTTP_PORT: String(server.address().port) },
          stdio: 'ignore',
        });
        child.on('error', reject);
        child.on('exit', (code) => resolve(code));
      });
      assert.equal(result, scenario === 'healthy' ? 0 : 1, scenario);
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('starts the App image in server mode with a public frontend when no mode is selected', async () => {
  const image = await readFile(dockerfile, 'utf8');
  const imageMode = image.match(/^ENV\s+OPENKIT_CORE_MODE=["']?([^"'\s]+)/mu)?.[1];
  assert.equal(imageMode, 'server', 'the runtime image must supply the server-mode default');
  const result = await runEntrypoint({
    coreMode: imageMode,
    caddyBindHost: '127.0.0.1',
    readiness: 'immediate',
    signal: 'SIGTERM',
  });
  assert.equal(result.coreMode, 'server\n', result.output);
  assert.equal(result.caddyBindHost, '0.0.0.0\n', result.output);
});

test('forces the local image frontend to loopback despite a supplied public bind', async () => {
  const result = await runEntrypoint({
    caddyBindHost: '0.0.0.0',
    coreMode: 'local',
    readiness: 'immediate',
    signal: 'SIGTERM',
  });
  assert.equal(result.coreMode, 'local\n', result.output);
  assert.equal(result.caddyBindHost, '127.0.0.1\n', result.output);
});

test('uses the mode-derived frontend bind with a loopback fallback in Caddy configuration', async () => {
  const source = await readFile(caddyfile, 'utf8');
  // Configuration evidence only: the process fixture does not start a real Caddy listener.
  assert.match(
    source,
    /:\{\$CADDY_HTTP_PORT:8080\}\s*\{\s*bind\s+\{\$CADDY_BIND_HOST:127\.0\.0\.1\}/u
  );
});

test('waits for NanoCore through the App health endpoint and stops both processes on INT', async () => {
  const result = await runEntrypoint({
    readiness: 'after-30',
    signal: 'SIGINT',
    signalAt: 'caddy',
  });
  assert.equal(result.close?.code, 130, result.output);
  assert.equal(result.curlCount, '31\n');
  assert.ok(!result.curlArguments.includes('--http2-prior-knowledge'), result.output);
  assert.ok(result.curlArguments.includes(result.healthUrl), result.output);
  assert.equal(result.nodeStop, 'stopped\n', result.output);
  assert.equal(result.caddyStop, 'stopped\n', result.output);
  assert.deepEqual(result.caddyArguments, [
    'run',
    '--config',
    '/etc/caddy/Caddyfile',
    '--adapter',
    'caddyfile',
  ]);
});

test('terminates during readiness without starting Caddy', async () => {
  const result = await runEntrypoint({
    readiness: 'blocking',
    signal: 'SIGTERM',
    signalAt: 'curl',
  });
  assert.equal(result.close?.code, 143, result.output);
  assert.equal(result.nodeStop, 'stopped\n', result.output);
  assert.equal(result.caddyArguments, null, result.output);
});

test('preserves a nonzero Caddy exit and stops NanoCore', async () => {
  const result = await runEntrypoint({ caddyExit: '17', readiness: 'immediate', signal: null });
  assert.equal(result.close?.code, 17, result.output);
  assert.equal(result.nodeStop, 'stopped\n', result.output);
});

test('exits 1 and stops NanoCore when Caddy exits 0', async () => {
  const result = await runEntrypoint({ caddyExit: '0', readiness: 'immediate', signal: null });
  assert.equal(result.close?.code, 1, result.output);
  assert.equal(result.nodeStop, 'stopped\n', result.output);
});

for (const nodeExit of ['0', '19']) {
  test(`exits nonzero and stops Caddy when NanoCore exits ${nodeExit} after readiness`, async () => {
    const result = await runEntrypoint({ nodeExit, readiness: 'immediate', signal: null });
    assert.notEqual(result.close, null, result.output);
    assert.equal(result.close.code, nodeExit === '0' ? 1 : Number(nodeExit), result.output);
    assert.equal(result.caddyStop, 'stopped\n', result.output);
  });
}

test('entrypoint health probe distinguishes ok, starting, and other failures', async () => {
  const source = await readFile(entrypoint, 'utf8');
  const script = source.match(
    /node -e '([^']+)' "http:\/\/127\.0\.0\.1:\$\{OPENKIT_HTTP_PORT\}\/api\/health"/u
  )?.[1];
  assert.ok(script, 'entrypoint must probe NanoCore health with inline node -e');
  let scenario = 'ok';
  const server = createServer((_req, res) => {
    if (scenario === 'ok') {
      res.statusCode = 200;
      res.end(JSON.stringify({ status: 'ok', service: 'nanocore' }));
      return;
    }
    if (scenario === 'starting') {
      res.statusCode = 503;
      res.end(JSON.stringify({ status: 'starting', service: 'nanocore' }));
      return;
    }
    if (scenario === 'starting-200') {
      res.statusCode = 200;
      res.end(JSON.stringify({ status: 'starting', service: 'nanocore' }));
      return;
    }
    res.statusCode = 503;
    res.end(JSON.stringify({ status: 'failed', service: 'nanocore' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/health`;
  try {
    for (const [name, expected] of [
      ['ok', 0],
      ['starting', 2],
      ['starting-200', 1],
      ['failed', 1],
    ]) {
      scenario = name;
      const status = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', script, url], { stdio: 'ignore' });
        child.on('error', reject);
        child.on('exit', (code) => resolve(code));
      });
      assert.equal(status, expected, name);
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('waits past 120 attempts while NanoCore answers starting, logs progress, and starts Caddy on ok', async () => {
  const result = await runEntrypoint({
    readiness: 'starting-125',
    signal: 'SIGTERM',
    signalAt: 'caddy',
  });
  assert.equal(result.close?.code, 143, result.output);
  assert.equal(result.curlCount, '126\n', result.output);
  assert.match(result.output, /still starting/i);
  assert.deepEqual(result.caddyArguments, [
    'run',
    '--config',
    '/etc/caddy/Caddyfile',
    '--adapter',
    'caddyfile',
  ]);
});

test('ends nonzero without starting Caddy when NanoCore dies before becoming ready', async () => {
  const result = await runEntrypoint({
    nodeExitBeforeReady: '23',
    readiness: 'never-ready',
    signal: null,
    signalAt: 'none',
  });
  assert.equal(result.close?.code, 23, result.output);
  assert.equal(result.caddyArguments, null, result.output);
});

test('ends nonzero without starting Caddy after 120 unanswered health checks', async () => {
  const result = await runEntrypoint({
    readiness: 'never-ready',
    signal: null,
    signalAt: 'none',
  });
  assert.equal(result.close?.code, 1, result.output);
  assert.equal(result.curlCount, '120\n', result.output);
  assert.equal(result.caddyArguments, null, result.output);
});

/** Runs one isolated entrypoint lifecycle. */
async function runEntrypoint({
  caddyExit = '',
  caddyBindHost = '',
  coreMode = '',
  nodeExit = '',
  nodeExitBeforeReady = '',
  readiness,
  signal,
  signalAt = 'caddy',
}) {
  const fixtureRoot = await mkdtemp(join(tmpdir(), 'openkit-app-entrypoint-'));
  const binRoot = join(fixtureRoot, 'bin');
  const caddyRecord = join(fixtureRoot, 'caddy-argv.txt');
  const caddyBindRecord = join(fixtureRoot, 'caddy-bind.txt');
  const caddyStopRecord = join(fixtureRoot, 'caddy-stop.txt');
  const curlCount = join(fixtureRoot, 'curl-count.txt');
  const curlRecord = join(fixtureRoot, 'curl-argv.txt');
  const curlStarted = join(fixtureRoot, 'curl-started.txt');
  const nodeReadyRecord = join(fixtureRoot, 'node-ready.txt');
  const nodeStopRecord = join(fixtureRoot, 'node-stop.txt');
  const coreModeRecord = join(fixtureRoot, 'core-mode.txt');
  const httpPort = '44321';
  const healthUrl = `http://127.0.0.1:${httpPort}/api/health`;
  await mkdir(binRoot);
  await Promise.all([
    writeExecutable(
      join(binRoot, 'node'),
      `#!/bin/sh
# Route the moved readiness command to the same readiness fault fixture.
if [ "$1" = '-e' ]; then
  shift 2
  exec "$(dirname "$0")/curl" "$@"
fi
printf '%s\n' "$OPENKIT_CORE_MODE" > "$OPENKIT_TEST_CORE_MODE_RECORD"
trap 'printf "stopped\\n" > "$OPENKIT_TEST_NODE_STOP_RECORD"; exit 0' TERM INT
printf 'ready\n' > "$OPENKIT_TEST_NODE_READY_RECORD"
if [ -n "$OPENKIT_TEST_NODE_EXIT_BEFORE_READY" ]; then
  exit "$OPENKIT_TEST_NODE_EXIT_BEFORE_READY"
fi
if [ -n "$OPENKIT_TEST_NODE_EXIT" ]; then
  while [ ! -f "$OPENKIT_TEST_CADDY_RECORD" ]; do /bin/sleep 0.01; done
  /bin/sleep 0.1
  exit "$OPENKIT_TEST_NODE_EXIT"
fi
while :; do
  /bin/sleep 1
done
`
    ),
    writeExecutable(
      join(binRoot, 'curl'),
      `#!/bin/sh
# NanoCore installs signal handlers before boot can expose its health endpoint.
while [ ! -f "$OPENKIT_TEST_NODE_READY_RECORD" ]; do /bin/sleep 0.01; done
printf 'started\n' > "$OPENKIT_TEST_CURL_STARTED"
if [ "$OPENKIT_TEST_READINESS" = 'blocking' ]; then
  /bin/sleep 0.2
  exit 0
fi
count=0
if [ -f "$OPENKIT_TEST_CURL_COUNT" ]; then
  count=$(cat "$OPENKIT_TEST_CURL_COUNT")
fi
count=$((count + 1))
printf '%s\n' "$count" > "$OPENKIT_TEST_CURL_COUNT"
printf '%s\n' "$@" > "$OPENKIT_TEST_CURL_RECORD"
saw_health=0
for argument in "$@"; do
  if [ "$argument" = "$OPENKIT_TEST_HEALTH_URL" ]; then
    saw_health=1
  fi
done
[ "$OPENKIT_TEST_READINESS" = 'immediate' ] && exit 0
if [ "$OPENKIT_TEST_READINESS" = 'starting-125' ]; then
  if [ "$count" -le 125 ]; then
    exit 2
  fi
  [ "$saw_health" -eq 1 ] && exit 0
  exit 1
fi
if [ "$OPENKIT_TEST_READINESS" = 'never-ready' ]; then
  exit 1
fi
[ "$count" -ge 31 ] && [ "$saw_health" -eq 1 ]
`
    ),
    writeExecutable(join(binRoot, 'sleep'), '#!/bin/sh\nexit 0\n'),
    writeExecutable(
      join(binRoot, 'caddy'),
      `#!/bin/sh
# Publish startup only after the process can handle the test's shutdown signal.
trap 'printf "stopped\n" > "$OPENKIT_TEST_CADDY_STOP_RECORD"; exit 0' TERM INT
printf '%s\n' "$CADDY_BIND_HOST" > "$OPENKIT_TEST_CADDY_BIND_RECORD"
printf '%s\n' "$@" > "$OPENKIT_TEST_CADDY_RECORD"
if [ -n "$OPENKIT_TEST_CADDY_EXIT" ]; then
  exit "$OPENKIT_TEST_CADDY_EXIT"
fi
while :; do
  /bin/sleep 1
done
`
    ),
  ]);

  const child = spawn('/bin/bash', [entrypoint], {
    detached: true,
    env: {
      ...process.env,
      CADDY_BIND_HOST: caddyBindHost,
      CADDY_HTTP_PORT: '8080',
      OPENKIT_CORE_MODE: coreMode,
      OPENKIT_DATA_ROOT: join(fixtureRoot, 'data'),
      OPENKIT_TEST_CORE_MODE_RECORD: coreModeRecord,
      OPENKIT_HTTP_PORT: httpPort,
      OPENKIT_TEST_CADDY_BIND_RECORD: caddyBindRecord,
      OPENKIT_TEST_CADDY_RECORD: caddyRecord,
      OPENKIT_TEST_CADDY_STOP_RECORD: caddyStopRecord,
      OPENKIT_TEST_CADDY_EXIT: caddyExit,
      OPENKIT_TEST_CURL_COUNT: curlCount,
      OPENKIT_TEST_CURL_RECORD: curlRecord,
      OPENKIT_TEST_CURL_STARTED: curlStarted,
      OPENKIT_TEST_HEALTH_URL: healthUrl,
      OPENKIT_TEST_NODE_READY_RECORD: nodeReadyRecord,
      OPENKIT_TEST_NODE_STOP_RECORD: nodeStopRecord,
      OPENKIT_TEST_NODE_EXIT: nodeExit,
      OPENKIT_TEST_NODE_EXIT_BEFORE_READY: nodeExitBeforeReady,
      OPENKIT_TEST_READINESS: readiness,
      PATH: `${binRoot}:/usr/bin:/bin`,
      PORT: httpPort,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output = collectOutput(child);
  let close = null;

  try {
    if (signalAt !== 'none') {
      await waitForFile(signalAt === 'curl' ? curlStarted : caddyRecord);
    }
    if (signal !== null) {
      child.kill(signal);
    }
    close = await Promise.race([onceClosed(child), delay(5_000).then(() => null)]);
  } finally {
    if (close === null) {
      terminateProcessGroup(child.pid, 'SIGKILL');
      await Promise.race([onceClosed(child), delay(750)]);
    }
  }

  try {
    return {
      coreMode: await readFile(coreModeRecord, 'utf8').catch(() => null),
      caddyBindHost: await readFile(caddyBindRecord, 'utf8').catch(() => null),
      caddyArguments: await readLines(caddyRecord),
      caddyStop: await readFile(caddyStopRecord, 'utf8').catch(() => null),
      close,
      curlArguments: (await readFile(curlRecord, 'utf8').catch(() => '')).trim().split('\n'),
      curlCount: await readFile(curlCount, 'utf8').catch(() => null),
      healthUrl,
      nodeStop: await readFile(nodeStopRecord, 'utf8').catch(() => null),
      output: output(),
    };
  } finally {
    await rm(fixtureRoot, { force: true, recursive: true });
  }
}

/** Reads one line-oriented record when present. */
async function readLines(target) {
  const contents = await readFile(target, 'utf8').catch(() => null);
  return contents === null ? null : contents.trim().split('\n');
}

/** Waits for one test-double record. */
async function waitForFile(target) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    try {
      await readFile(target);
      return;
    } catch {}
    await delay(20);
  }
  throw new Error(`Timed out waiting for ${target}`);
}

/** Writes one executable test double. */
async function writeExecutable(target, source) {
  await writeFile(target, source, 'utf8');
  await chmod(target, 0o755);
}

/** Resolves when one child closes, including when it already closed. */
function onceClosed(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolveClose) =>
    child.once('close', (code, signal) => resolveClose({ code, signal }))
  );
}

/** Collects bounded test-double output for assertion diagnostics. */
function collectOutput(child) {
  const chunks = [];
  child.stdout.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
  child.stderr.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
  return () => Buffer.concat(chunks).toString('utf8');
}

/** Stops the entrypoint and every fake process in its isolated process group. */
function terminateProcessGroup(processId, signal) {
  if (processId === undefined) {
    return;
  }
  try {
    process.kill(-processId, signal);
  } catch (error) {
    if (error?.code !== 'ESRCH') {
      throw error;
    }
  }
}

/** Resolves after a short test-only bound. */
function delay(milliseconds) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}
