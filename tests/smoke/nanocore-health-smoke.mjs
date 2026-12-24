import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:http2';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * Runs the NanoCore built-artifact health smoke check.
 *
 * @returns {Promise<void>} Resolves after the smoke check passes.
 */
async function main() {
  const appPort = await findOpenPort();
  const nanoHostPort = await findOpenPort();
  const dataRoot = await mkdtemp(join(tmpdir(), 'openkit-nano-smoke-'));
  await writeNanoHostConfig(dataRoot, nanoHostPort);
  let child = spawnCore(dataRoot, appPort);
  const output = captureOutput(child);
  let nanoHostClient;

  try {
    const baseUrl = `http://127.0.0.1:${appPort}`;
    await waitForHttp(`${baseUrl}/api/health`, child, output).catch((error) => {
      throw new Error(`NanoCore startup failed: ${error.message}\n${output()}`, { cause: error });
    });
    await assertOkJson(`${baseUrl}/api/health`, 'health');
    await assertOkJson(`${baseUrl}/api/meta`, 'meta');
    const deletion = await beginWorkspaceDeletion(baseUrl);
    await stopProcess(child);
    child = spawnCore(dataRoot, appPort);
    output.reset(child);
    await waitForHttp(`${baseUrl}/api/health`, child, output).catch((error) => {
      throw new Error(`NanoCore restart failed: ${error.message}\n${output()}`, { cause: error });
    });
    const fencedRead = await postOperation(baseUrl, 'workspace.dashboard', {
      workspaceId: deletion.workspaceId,
    });
    if (fencedRead.status !== 403 || fencedRead.body.code !== 'workspace_access_denied') {
      throw new Error(
        `Deletion fence after restart returned ${fencedRead.status}: ${JSON.stringify(fencedRead.body)}.`
      );
    }
    const continuedDeletion = await postOperation(
      baseUrl,
      'workspace.delete',
      {
        workspaceId: deletion.workspaceId,
        confirmation: deletion.request.confirmation,
        expectedRegistryRevision: deletion.request.expectedRegistryRevision,
      },
      deletion.request.requestId
    );
    const continuedDeletionBody = continuedDeletion.body;
    if (
      continuedDeletion.status !== 200 ||
      continuedDeletionBody.deletion?.phase !== 'cleaned' ||
      continuedDeletionBody.deletion?.requestId !== deletion.request.requestId ||
      continuedDeletionBody.deletion?.status !== 'deleted'
    ) {
      throw new Error(
        `Same-request deletion continuation failed with ${continuedDeletion.status}: ${JSON.stringify(continuedDeletionBody)}`
      );
    }
    const privateOnApp = await fetch(`${baseUrl}/api/nanohost/transport/session/admit`, {
      body: '{}',
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    });
    if (privateOnApp.status !== 404) {
      throw new Error(`App listener exposed NanoHost transport with ${privateOnApp.status}.`);
    }
    const harnessOnApp = await fetch(`${baseUrl}/worker-control/harness/poll`, {
      body: '{"nextExpectedSequence":0,"schemaVersion":1}',
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    });
    if (harnessOnApp.status !== 404) {
      throw new Error(`App listener exposed NanoHost Harness routes with ${harnessOnApp.status}.`);
    }

    nanoHostClient = connect(`http://127.0.0.1:${nanoHostPort}`);
    const appOnNanoHost = await requestHttp2(nanoHostClient, 'GET', '/api/health');
    if (appOnNanoHost.status !== 404) {
      throw new Error(`NanoHost listener exposed App health with ${appOnNanoHost.status}.`);
    }
    const privateAdmission = await requestHttp2(
      nanoHostClient,
      'POST',
      '/api/nanohost/transport/session/admit',
      '{}'
    );
    if (privateAdmission.status !== 401) {
      throw new Error(
        `NanoHost listener did not reach private admission: ${privateAdmission.status}.`
      );
    }
    const privateHarness = await requestHttp2(
      nanoHostClient,
      'POST',
      '/worker-control/harness/poll',
      '{"nextExpectedSequence":0,"schemaVersion":1}'
    );
    if (privateHarness.status !== 401) {
      throw new Error(`NanoHost listener did not reach private Harness: ${privateHarness.status}.`);
    }
    nanoHostClient.close();
    nanoHostClient = undefined;
    await stopProcess(child);
    console.log('OpenKit NanoCore dual-listener and deletion-recovery built-artifact smoke PASS');
  } finally {
    nanoHostClient?.destroy();
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise((resolveExit) => {
        child.once('exit', resolveExit);
        child.kill('SIGKILL');
      });
    }
    await rm(dataRoot, { force: true, recursive: true });
  }
}

/** Starts the built Core on one Data Root. */
function spawnCore(dataRoot, appPort) {
  return spawn(process.execPath, [join(repoRoot, 'apps/nanocore/dist/index.js')], {
    cwd: join(repoRoot, 'apps/nanocore'),
    env: {
      ...process.env,
      OPENKIT_CORE_MODE: 'local',
      OPENKIT_BIND_HOST: '127.0.0.1',
      OPENKIT_DATA_ROOT: dataRoot,
      PORT: String(appPort),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** Posts one public operation. A Workspace still being copied answers 409 workspace_frozen. */
async function postOperation(
  baseUrl,
  operation,
  input,
  requestId = input.requestId ?? randomUUID()
) {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const response = await fetch(`${baseUrl}/api/app/operations/${operation}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-openkit-request-id': requestId },
      body: JSON.stringify(input),
    });
    const text = await response.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = { text };
    }
    const retryable =
      response.status === 409 &&
      body?.code === 'workspace_frozen' &&
      body?.details?.retryable === true;
    if (!retryable || Date.now() >= deadline) {
      return { status: response.status, body };
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** Archives one Workspace through public operations and starts its deletion. */
async function beginWorkspaceDeletion(baseUrl) {
  const created = await postOperation(baseUrl, 'workspace.create', {
    name: 'Deletion recovery smoke',
    requestId: randomUUID(),
  });
  if (created.status !== 200 && created.status !== 201) {
    throw new Error(`workspace.create returned ${created.status}: ${JSON.stringify(created.body)}`);
  }
  const workspaceId = created.body.id ?? created.body.workspace?.id;
  if (!workspaceId)
    throw new Error(`workspace.create named no Workspace: ${JSON.stringify(created.body)}`);
  const archived = await postOperation(baseUrl, 'workspace.archive', { workspaceId });
  if (archived.status !== 200) {
    throw new Error(
      `workspace.archive returned ${archived.status}: ${JSON.stringify(archived.body)}`
    );
  }
  const listed = await postOperation(baseUrl, 'workspace.list', {});
  const summary = listed.body.items?.find(
    (item) => item.workspace?.id === workspaceId || item.id === workspaceId
  );
  const revision = summary?.registryRevision ?? summary?.workspace?.registryRevision;
  if (revision == null) {
    throw new Error(`Archived Workspace has no public revision: ${JSON.stringify(listed.body)}`);
  }
  const requestId = '00000000-0000-4000-8000-000000000001';
  const request = {
    confirmation: `permanently-delete-workspace:${workspaceId}:${revision}`,
    expectedRegistryRevision: revision,
    requestId,
  };
  const deleted = await postOperation(
    baseUrl,
    'workspace.delete',
    { workspaceId, ...request },
    requestId
  );
  if (deleted.status !== 200 && deleted.status !== 202) {
    throw new Error(`workspace.delete returned ${deleted.status}: ${JSON.stringify(deleted.body)}`);
  }
  return { request, workspaceId };
}

/** Retains bounded startup output for a deciding smoke failure. */
function captureOutput(child) {
  let output = '';
  const append = (chunk) => {
    output = `${output}${chunk}`.slice(-4096);
  };
  const attach = (current) => {
    current.stdout.on('data', append);
    current.stderr.on('data', append);
  };
  attach(child);
  return Object.assign(() => output, {
    reset(next) {
      output = '';
      attach(next);
    },
  });
}

/** Writes one secret-free dual-listener NanoHost deployment config. */
async function writeNanoHostConfig(dataRoot, nanoHostPort) {
  const configRoot = join(dataRoot, 'config');
  await mkdir(configRoot, { recursive: true });
  await mkdir(join(dataRoot, 'host-slots'), { recursive: true });
  await writeFile(
    join(configRoot, 'server.jsonc'),
    `${JSON.stringify(
      {
        nanohost: {
          bind: { host: '127.0.0.1', port: nanoHostPort },
          credentialRef: 'nanohost-transport:smoke',
          credentialSlots: {
            A: {
              companionPath: join(dataRoot, 'host-slots', 'A.meta'),
              secretPath: join(dataRoot, 'host-slots', 'A.token'),
            },
            B: {
              companionPath: join(dataRoot, 'host-slots', 'B.meta'),
              secretPath: join(dataRoot, 'host-slots', 'B.token'),
            },
          },
          deploymentId: 'dep_0190f4c8-0000-7000-8000-000000000601',
          identityId: 'nanohost-smoke',
          rendezvousUrl: `http://127.0.0.1:${nanoHostPort}`,
        },
        schemaVersion: 1,
      },
      null,
      2
    )}\n`
  );
}

/** Sends one bounded request over the dedicated native HTTP/2 listener. */
function requestHttp2(client, method, path, body = '') {
  return new Promise((resolve, reject) => {
    const request = client.request(
      {
        ':method': method,
        ':path': path,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      { endStream: false }
    );
    let status = 0;
    request.on('response', (headers) => {
      status = Number(headers[':status']);
    });
    request.on('error', reject);
    request.on('data', () => {});
    request.on('end', () => resolve({ status }));
    request.end(body);
  });
}

/**
 * Verifies that one URL responds with successful JSON.
 *
 * @param {string} url URL to fetch.
 * @param {string} label Human-readable assertion label.
 * @returns {Promise<Record<string, unknown>>} Parsed JSON response.
 * @throws {Error} When the endpoint fails or returns non-JSON.
 */
async function assertOkJson(url, label) {
  const response = await fetch(url);

  if (!response.ok) {
    throw new Error(`${label} endpoint returned ${response.status}: ${await response.text()}`);
  }

  return await response.json();
}

/**
 * Waits until an HTTP URL returns a successful status.
 *
 * @param {string} url URL to poll.
 * @param {import('node:child_process').ChildProcessWithoutNullStreams} child Process to monitor.
 * @returns {Promise<void>} Resolves once the URL is reachable.
 * @throws {Error} When the process exits or the deadline is reached.
 */
async function waitForHttp(url, child, output, deadline = Date.now() + 30_000) {
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `Process exited before ${url} became ready: code=${child.exitCode}, signal=${child.signalCode}.\n${output()}`
      );
    }

    try {
      const response = await fetch(url);

      if (response.ok) {
        return;
      }
    } catch {
      await sleep(100);
    }
  }

  throw new Error(`Timed out waiting for ${url}.`);
}

/**
 * Stops one spawned child process.
 *
 * @param {import('node:child_process').ChildProcessWithoutNullStreams} child Process to stop.
 * @returns {Promise<void>} Resolves only after an orderly zero-code exit.
 * @throws {Error} When the process misses the shutdown deadline or exits unsuccessfully.
 */
async function stopProcess(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    if (child.exitCode !== 0 || child.signalCode !== null) {
      throw new Error(
        `NanoCore exited before shutdown: code=${child.exitCode}, signal=${child.signalCode}.`
      );
    }
    return;
  }

  const exit = new Promise((resolveExit) => {
    child.once('exit', (code, signal) => resolveExit({ code, signal }));
  });
  child.kill('SIGTERM');
  const result = await Promise.race([exit, sleep(2_000).then(() => null)]);

  if (result === null) {
    child.kill('SIGKILL');
    await exit;
    throw new Error('NanoCore did not exit cleanly within 2000ms after SIGTERM.');
  }

  if (result.code !== 0) {
    throw new Error(
      `NanoCore exited unsuccessfully after SIGTERM: code=${result.code}, signal=${result.signal}.`
    );
  }
}

/**
 * Finds one available localhost TCP port.
 *
 * @returns {Promise<number>} Available port.
 */
async function findOpenPort() {
  return await new Promise((resolvePort, reject) => {
    const server = createServer();

    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();

      if (typeof address !== 'object' || address === null) {
        server.close(() => reject(new Error('Could not allocate a TCP port.')));
        return;
      }

      server.close(() => resolvePort(address.port));
    });
  });
}

/**
 * Resolves after a delay.
 *
 * @param {number} ms Delay in milliseconds.
 * @returns {Promise<void>} Resolves after the delay.
 */
async function sleep(ms) {
  await new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

await main();
