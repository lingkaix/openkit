#!/usr/bin/env node
/** Hosted-only real-artifact L3 proof. Only the external model is scripted. */
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { selectReviewedWriteReadSet } from '../../packages/app-api-schemas/src/config-read-set.ts';
import {
  CAPTURE_RETRY_AFTER_HEADER,
  CAPTURE_RETRY_CONTEXT_HEADER,
  fetchWithCaptureRetry,
} from '../../packages/core-client/src/capture-retry.ts';
import { PROTOCOL_VERSION } from '../../packages/protocol/src/common/version.ts';
import { loopbackAppServer } from '../../scripts/docker/loopback-app-server.mjs';
import { execute, redact, save, scan } from '../../scripts/release-safety.mjs';
import {
  answerRestoreStubPhase,
  checkRestoreContinueDeleteStage,
  isRestoreStubPhase,
  runRestoreContinueDeleteStage,
} from './golden-path-restore.mjs';
import { checkWorkerProof, createWorkerProof, VAULT_KEY_PATH } from './golden-path-worker.mjs';

const mode = process.argv[2];
const temporary = process.env.RUNNER_TEMP ?? '/tmp';
/** Each self-check has its own directory, because evidence is never overwritten. It stays after a failure. */
const selfCheckRoot = mode === 'self-check' ? await newSelfCheckRoot() : null;
const root = path.join(selfCheckRoot ?? temporary, 'golden-path');
const evidence = `${root}-evidence`;
const appPort = 18080;
const appServer = loopbackAppServer(appPort);
const appOrigin = appServer.publicBaseUrl;
const hostOrigin = 'http://127.0.0.1:18081';
const filename = 'golden-path.txt';
const marker = 'golden-path-persistent-file-v1';
const ownerUserId = 'usr_0190f4c8-0000-7000-8000-000000000603';
const worker = createWorkerProof();
const secrets = [worker.secret];
let bearer;
let ownerCookie;
let selector;
let phase = 'setup';
let calls = 0;
/** The model requests of a Worker that get no answer, because a loss is to meet them. */
let waitingRequests = 0;
const observedThreads = [];
const observedTurns = [];

/** Creates the directory of one self-check. */
async function newSelfCheckRoot() {
  await fs.mkdir(temporary, { recursive: true });
  return fs.mkdtemp(path.join(temporary, 'golden-path-self-check-'));
}

/** Fail before any host effect outside a disposable GitHub-hosted runner. */
function validate() {
  assert.equal(process.env.GITHUB_ACTIONS, 'true', 'GitHub Actions required');
  assert.equal(
    process.env.RUNNER_ENVIRONMENT,
    'github-hosted',
    'Disposable hosted runner required'
  );
  assert.ok(['amd64', 'arm64'].includes(process.env.ARCHITECTURE));
  assert.ok(['build', 'published'].includes(process.env.IMAGES));
  if (process.env.IMAGES === 'published') {
    for (const name of ['APP_DIGEST', 'WORKER_DIGEST'])
      assert.match(process.env[name] ?? '', /^sha256:[a-f0-9]{64}$/, `${name} must be exact`);
    assert.match(process.env.NANOHOST_RELEASE ?? '', /^v\d+\.\d+\.\d+(?:-[a-z0-9.]+)?$/);
  }
}

/** Capture process output through the existing release redaction owner. */
async function command(name, executable, args, options = {}) {
  const result = await execute(executable, args, { timeout: 180_000, ...options });
  await save(path.join(evidence, `${name}.json`), result, secrets, false);
  assert.equal(result.exitCode, 0, `${name} failed; inspect its redacted diagnostic`);
  return result.stdout;
}

/** Observe the filesystems the running NanoHost sees, including their available bytes. */
async function observeEpochMounts() {
  const pid = (
    await command('nanohost-main-pid', 'systemctl', [
      'show',
      '--property=MainPID',
      '--value',
      'openkit-nanohost.service',
    ])
  ).trim();
  assert.match(pid, /^[1-9]\d*$/, 'NanoHost must be running for mount evidence');
  await command('nanohost-epoch-mounts', 'nsenter', [
    '--target',
    pid,
    '--mount',
    '--',
    'df',
    '-B1',
    '--output=fstype,avail,target',
    '/run/openkit/nanohost',
    '/var/lib/openkit/nanohost',
  ]);
}

/** Retry transient release-host failures (5xx, 429, network, abort) over up to 87s; every other status fails at once (#988). */
const DOWNLOAD_BACKOFF_MS = [2_000, 5_000, 10_000, 20_000, 50_000];
/** Bounded per-attempt timeout and retry waits for the pre-Worker check of the granted Git host. */
const GRANTED_PROBE_TIMEOUT_MS = 30_000;
const GRANTED_PROBE_BACKOFF_MS = [2_000, 5_000];

/** Download only the same checksum-bound release inputs used by packaging CI. */
async function download(url, destination, digest, backoff = DOWNLOAD_BACKOFF_MS) {
  let bytes;
  for (let attempt = 0; !bytes; attempt++) {
    let retryable = true;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
      if (!response.ok) {
        retryable = response.status >= 500 || response.status === 429;
        assert.fail(`Release download failed (${response.status})`);
      }
      bytes = Buffer.from(await response.arrayBuffer());
    } catch (error) {
      if (!retryable || attempt >= backoff.length) throw error;
      await delay(backoff[attempt]);
    }
  }
  if (digest) assert.equal(createHash('sha256').update(bytes).digest('hex'), digest);
  await fs.writeFile(destination, bytes);
}

function goldenAppImage() {
  return process.env.IMAGES === 'build'
    ? 'openkit/golden-app:dev'
    : `ghcr.io/lingkaix/openkit-app@${process.env.APP_DIGEST}`;
}

/** Reuse the release packager and installer, including their input checksums. */
async function bundle() {
  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(evidence, { recursive: true, mode: 0o755 });
  if (process.env.IMAGES === 'published') {
    const tag = process.env.NANOHOST_RELEASE;
    const base = `https://github.com/lingkaix/openkit/releases/download/${tag}`;
    await download(`${base}/openkit-release-${tag}.json`, path.join(root, 'release.json'));
    const release = JSON.parse(await fs.readFile(path.join(root, 'release.json'), 'utf8'));
    const name = `openkit-nanohost-${tag}-linux-${process.env.ARCHITECTURE}.tar.gz`;
    const asset = release.assets.find((entry) => entry.name === name);
    assert.ok(asset, 'NanoHost archive must be in the published manifest');
    await download(`${base}/${name}`, path.join(root, name), asset.sha256);
    await command('extract-bundle', 'tar', ['-xzf', path.join(root, name), '-C', root]);
    await fs.rename(path.join(root, name.replace('.tar.gz', '')), path.join(root, 'bundle'));
    await save(path.join(evidence, 'published.json'), {
      tag,
      sourceCommit: release.sourceCommit,
      appDigest: process.env.APP_DIGEST,
      workerDigest: process.env.WORKER_DIGEST,
      nanohostArchive: asset,
    });
    return;
  }
  const release = JSON.parse(await fs.readFile('apps/nanohost/openshell/release.json', 'utf8'));
  const archive = release.gateway.targets[`linux/${process.env.ARCHITECTURE}`].archive;
  await download(
    `https://github.com/ai-openshell/openshell/releases/download/v${release.version}/${archive.name}`,
    path.join(root, archive.name),
    archive.sha256
  );
  for (const [key, name] of [
    ['license', 'LICENSE'],
    ['notices', 'THIRD-PARTY-NOTICES'],
  ])
    await download(
      `https://raw.githubusercontent.com/ai-openshell/openshell/${release.source.commit}/${name}`,
      path.join(root, name),
      release.redistribution[key].sha256
    );
  const { packageReleaseAssets } = await import('../../scripts/package-release-assets.mjs');
  const packaged = packageReleaseAssets({
    repoRoot: process.cwd(),
    tag: 'v0.0.0-golden-path',
    outputDir: root,
    nanohost: [
      {
        target: `linux/${process.env.ARCHITECTURE}`,
        binaryPath: 'apps/nanohost/target/release/nanohost',
        gatewayArchivePath: path.join(root, archive.name),
        openshellLicensePath: path.join(root, 'LICENSE'),
        openshellNoticesPath: path.join(root, 'THIRD-PARTY-NOTICES'),
      },
    ],
  });
  await command('extract-bundle', 'tar', ['-xzf', packaged.nanohostArchivePaths[0], '-C', root]);
  await fs.rename(
    path.join(root, `openkit-nanohost-v0.0.0-golden-path-linux-${process.env.ARCHITECTURE}`),
    path.join(root, 'bundle')
  );
}

// Match Protocol's entityIdPattern('ws') in the dependency-free harness.
const workspaceIdPattern =
  /^ws_[0-9a-f]{8}-[0-9a-f]{4}-[57][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/;

/** Recognizes the public capture refusal for this Turn's selected Workspace. */
async function confirmTurnCaptureRefusal(response, workspaceId) {
  const body = await response.json();
  return (
    typeof workspaceId === 'string' &&
    workspaceIdPattern.test(workspaceId) &&
    body?.protocolVersion === PROTOCOL_VERSION &&
    body.code === 'workspace_frozen' &&
    typeof body.message === 'string' &&
    body.message.length > 0 &&
    (body.requestId === undefined ||
      (typeof body.requestId === 'string' && body.requestId.length > 0)) &&
    (body.path === undefined ||
      (Array.isArray(body.path) && body.path.every((part) => typeof part === 'string' && part))) &&
    isDeepStrictEqual(body.details, {
      workspaceId,
      operation: 'capture',
      retryable: true,
      blockers: [
        { kind: 'publication', reason: 'frozen', reference: { workspaceId }, actions: [] },
      ],
    })
  );
}

/** Keeps retry observations to marker presence and HTTP outcome. */
async function submitTurn(url, request, workspaceId, evidenceNumber) {
  const attempts = [];
  try {
    return await fetchWithCaptureRetry(url, request, {
      fetch: async (url, init) => {
        const attempt = {
          retryAfterPresent: false,
          retryContextPresent: false,
          outcome: 'no_response',
        };
        attempts.push(attempt);
        const response = await fetch(url, init);
        attempt.retryAfterPresent = response.headers.has(CAPTURE_RETRY_AFTER_HEADER);
        attempt.retryContextPresent = response.headers.has(CAPTURE_RETRY_CONTEXT_HEADER);
        attempt.outcome = response.status;
        return response;
      },
      signal: request.signal,
      confirmRefusal: (response) => confirmTurnCaptureRefusal(response, workspaceId),
    });
  } finally {
    if (evidenceNumber !== null)
      await save(path.join(evidence, `${evidenceNumber}-turn.start-retry.json`), attempts, secrets);
  }
}

// Follow Web's same-origin email sign-in. Never save the sign-in body or response headers.
async function signInOwner(email, password) {
  const response = await fetch(`${appOrigin}/api/auth/sign-in/email`, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(120_000),
    headers: { 'content-type': 'application/json', origin: appOrigin },
    body: JSON.stringify({ email, password }),
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error(`Owner sign-in failed with HTTP ${response.status}`);
  const cookies = response.headers.getSetCookie().map((header) => header.split(';', 1)[0]);
  assert.ok(cookies.length, 'Owner sign-in must set a session cookie');
  for (const pair of cookies) secrets.push(pair.slice(pair.indexOf('=') + 1));
  return cookies.join('; ');
}

/** Only the owner session can confirm the prepared Worker environment. */
function operationCredentials(id) {
  if (id === 'worker-environment.activate') {
    assert.ok(ownerCookie, 'Activation requires the signed-in owner');
    return { cookie: ownerCookie, origin: appOrigin };
  }
  return bearer ? { authorization: `Bearer ${bearer}` } : {};
}

/** What Core says about a refusal, with the fields that it names and without any secret. */
function refusalOf({ message, details }) {
  const fields = details?.fields ? ` [${details.fields.join(', ')}]` : '';
  return secrets.reduce((text, secret) => text.replaceAll(secret, '***'), `${message}${fields}`);
}

/** Invokes one logical JSON operation and retains its public response. */
async function operation(
  id,
  input = {},
  retain = true,
  credentials = operationCredentials(id),
  requestId = input.requestId
) {
  const evidenceNumber = retain ? ++calls : null;
  const url = `${appOrigin}/api/app/operations/${id}`;
  const request = {
    method: 'POST',
    signal: AbortSignal.timeout(120_000),
    headers: {
      'content-type': 'application/json',
      ...credentials,
      ...(requestId ? { 'x-openkit-request-id': requestId } : {}),
    },
    body: JSON.stringify(input),
  };
  const response =
    id === 'turn.start'
      ? await submitTurn(url, request, input.workspaceId, evidenceNumber)
      : await fetch(url, request);
  const data = await response.json();
  if (retain)
    await save(
      path.join(evidence, `${evidenceNumber}-${id}.json`),
      { input, status: response.status, data },
      secrets
    );
  if (!response.ok)
    throw Object.assign(
      new Error(`${id}: HTTP ${response.status} (${data.code ?? 'unknown'}): ${refusalOf(data)}`),
      { status: response.status, code: data.code }
    );
  if (id === 'worker-environment.prepare') assert.equal(response.status, 202);
  return data;
}

/** Observe one original request; no observation can issue another prepare. */
async function observePreparation(accepted, threadId, requestId, retain = true) {
  assert.deepEqual(Object.keys(accepted).sort(), ['turnId', 'workspaceId']);
  const selector = { ...accepted, threadId };
  const turn = await until(
    'Worker image preparation',
    () => operation('turn.read', selector, retain),
    (value) => value.preparation?.state !== 'pending',
    15 * 60 * 1000
  );
  assert.equal(turn.id, accepted.turnId);
  assert.equal(turn.threadId, threadId);
  assert.equal(turn.owner?.workspaceId, accepted.workspaceId);
  assert.equal(turn.preparation?.state, 'resolved');
  assert.equal(turn.status, 'completed');
  assert.equal(turn.preparation.result.requestId, requestId);
  return turn.preparation.result;
}

/** Poll only read operations under a finite observation deadline. */
async function until(name, read, accepts, milliseconds = 120_000) {
  const deadline = Date.now() + milliseconds;
  while (Date.now() < deadline) {
    const value = await read();
    if (accepts(value)) return value;
    await delay(1000);
  }
  throw Error(`${name} was not observed before its deadline`);
}

/** A real provider endpoint. Tool results, not a scripted answer, prove file access. */
async function stub() {
  let step = 0;
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/v1/chat/completions');
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (phase === 'lost-turn') {
        waitingRequests++;
        await once(response, 'close');
        return;
      }
      const tools = body.tools?.map((tool) => tool.function.name) ?? [];
      let tool;
      let text;
      let toolResult;
      if (phase === 'administration') text = 'Golden path setup ready.';
      else if (worker.isMine(phase)) {
        ({ tool, text, toolResult } = worker.answer(phase, step, body));
      } else if (isRestoreStubPhase(phase)) {
        ({ tool, text, toolResult } = answerRestoreStubPhase(phase, step, body, {
          filename,
          marker,
        }));
      } else {
        const result = body.messages.findLast((message) => message.role === 'tool');
        if (step > 0) {
          assert.ok(result, 'A real tool result must precede the next step');
          toolResult = result;
        }
        if (phase === 'second-turn') {
          if (step === 0) tool = { name: 'read', arguments: { path: filename } };
          else {
            assert.ok(
              JSON.stringify(result.content).includes(marker),
              'Read must see the retained first file'
            );
            text = 'GOLDEN SECOND OK';
          }
        } else if (step === 0) {
          tool = { name: 'write', arguments: { path: filename, content: marker } };
        } else if (step === 1 || step === 2) {
          if (step === 1)
            assert.match(JSON.stringify(result.content), /success|wrote/i, 'Write must succeed');
          const submit = body.tools.find((entry) =>
            entry.function.name.endsWith('__work_artifact_submit')
          )?.function;
          assert.ok(submit, 'The real Artifact submission tool must be advertised');
          const outputRoot = submit.description.match(
            /\/openkit\/sessions\/launch_[a-z0-9-]+\/outputs\b/
          )?.[0];
          assert.ok(outputRoot, 'Use the output root advertised to the Worker');
          if (step === 1)
            tool = {
              name: 'bash',
              arguments: {
                command: `cp ${filename} ${outputRoot}/${filename} && printf ${marker}`,
              },
            };
          else {
            assert.ok(
              JSON.stringify(result.content).includes(marker),
              'Copy the actual retained file into the admitted output root'
            );
            tool = {
              name: submit.name,
              arguments: {
                requestId: randomUUID(),
                path: `${outputRoot}/${filename}`,
                kind: 'file',
                title: filename,
                mediaType: 'text/plain',
              },
            };
          }
        } else {
          assert.match(
            JSON.stringify(result.content),
            /ar_[a-z0-9-]+/,
            'Submission must acknowledge a durable Artifact'
          );
          text = 'GOLDEN FIRST OK';
        }
      }
      if (tool) {
        assert.ok(tools.includes(tool.name), `Real Pi ${tool.name} tool must be advertised`);
        step++;
      } else step = 0;
      await save(
        path.join(evidence, `stub-${randomUUID()}.json`),
        { phase, tools, tool: tool?.name, toolResult, text },
        secrets
      );
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const base = {
        id: `golden-${randomUUID()}`,
        object: 'chat.completion.chunk',
        created: 1,
        model: body.model,
      };
      const send = (delta, finish_reason = null) =>
        response.write(
          `data: ${JSON.stringify({
            ...base,
            choices: [{ index: 0, delta, finish_reason }],
            ...(finish_reason
              ? { usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } }
              : {}),
          })}\n\n`
        );
      send(
        tool
          ? {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: `call_${randomUUID()}`,
                  type: 'function',
                  function: { name: tool.name, arguments: JSON.stringify(tool.arguments) },
                },
              ],
            }
          : { role: 'assistant', content: text }
      );
      send({}, tool ? 'tool_calls' : 'stop');
      response.end('data: [DONE]\n\n');
    } catch (error) {
      await save(
        path.join(evidence, `stub-error-${randomUUID()}.json`),
        { error: error.message },
        secrets
      );
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'Golden path stub assertion failed' } }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

/** Install and configure only fresh runner-owned state, as in the operator procedure. */
async function install(providerPort) {
  for (const location of [
    '/var/lib/openkit/nanohost',
    '/var/lib/openkit/nanohost-images',
    '/etc/openkit/nanohost.env',
  ])
    await assert.rejects(fs.stat(location), { code: 'ENOENT' }, 'Hosted storage must start fresh');
  await command('install-check', 'sh', [path.join(root, 'bundle/install.sh'), '--check']);
  await command('install', 'sh', [path.join(root, 'bundle/install.sh')]);
  const data = path.join(root, 'data');
  const slots = path.join(root, 'slots');
  const vaultKey = path.join(root, 'vault.key');
  await fs.writeFile(vaultKey, randomBytes(32), { mode: 0o600 });
  await fs.mkdir(path.join(data, 'config'), { recursive: true });
  await fs.mkdir(slots, { mode: 0o700 });
  const slot = (name) => ({
    secretPath: path.join(slots, `${name}.token`),
    companionPath: path.join(slots, `${name}.json`),
  });
  // The Boot file carries only what Core needs before its database opens; everything else is
  // published through Core's configuration operations once the operator holds a token.
  await fs.writeFile(
    path.join(data, 'config/boot.jsonc'),
    JSON.stringify({
      schemaVersion: 1,
      mode: 'server',
      vault: { encryptedFile: { keyFilePath: VAULT_KEY_PATH } },
      nanohost: {
        bind: { host: '127.0.0.1', port: 18081 },
        credentialRef: 'nanohost-transport:golden-path',
        credentialSlots: { A: slot('A'), B: slot('B') },
        identityId: 'golden-path',
        rendezvousUrl: hostOrigin,
      },
    })
  );
  const authSecret = randomBytes(32).toString('hex');
  secrets.push(authSecret);
  await command(
    'app-start',
    'docker',
    [
      'run',
      '-d',
      '--name',
      'golden-path-app',
      '--network',
      'host',
      '--mount',
      `type=bind,src=${data},dst=/data/openkit`,
      '--mount',
      `type=bind,src=${slots},dst=${slots}`,
      '--mount',
      `type=bind,src=${vaultKey},dst=${VAULT_KEY_PATH},readonly`,
      '--env',
      'OPENKIT_CORE_MODE=server',
      '--env',
      `CADDY_HTTP_PORT=${appPort}`,
      '--env',
      'BETTER_AUTH_SECRET',
      goldenAppImage(),
    ],
    { env: { ...process.env, BETTER_AUTH_SECRET: authSecret } }
  );
  await health();
  // The first boot mints the authority shared by the RuntimeTarget and Core's epoch journal.
  const { deploymentId } = JSON.parse(
    await fs.readFile(path.join(data, 'server/layout.json'), 'utf8')
  );
  assert.match(deploymentId ?? '', /^dep_[0-9a-f-]{36}$/, 'Core must mint its deployment identity');
  await fs.mkdir('/etc/openkit', { recursive: true });
  await fs.writeFile(
    '/etc/openkit/nanohost.env',
    [
      'OPENKIT_NANOHOST_IDENTITY_ID=golden-path',
      `OPENKIT_NANOHOST_DEPLOYMENT_ID=${deploymentId}`,
      `OPENKIT_NANOHOST_NANOCORE_RENDEZVOUS_URL=${hostOrigin}`,
      ...['A', 'B'].flatMap((name) => [
        `OPENKIT_NANOHOST_TOKEN_SLOT_${name}_SECRET_FILE=${slot(name).secretPath}`,
        `OPENKIT_NANOHOST_TOKEN_SLOT_${name}_COMPANION_FILE=${slot(name).companionPath}`,
      ]),
      '',
    ].join('\n'),
    { mode: 0o600 }
  );
  // One failure must stay observable; a manager retry cannot conceal a seed failure.
  await fs.mkdir('/etc/systemd/system/openkit-nanohost.service.d', { recursive: true });
  await fs.writeFile(
    '/etc/systemd/system/openkit-nanohost.service.d/golden-path.conf',
    '[Service]\nRestart=no\n'
  );
  await command('daemon-reload', 'systemctl', ['daemon-reload']);
  const bootstrap = await fs.readFile(
    path.join(data, 'server/files/auth/bootstrap-token.txt'),
    'utf8'
  );
  const token = bootstrap.match(/Token: (okt_\S+)/)?.[1];
  assert.ok(token, 'Bootstrap delivered to the operator sink');
  // Follow the landed stopped-server operator flow to configure the exact initial browser origin
  // before first administrator bootstrap so owner sign-in succeeds without relaxing origin checks.
  await command('app-stop-for-origin', 'docker', ['stop', 'golden-path-app']);
  const originOutput = await command('set-browser-origin', 'docker', [
    'run',
    '--rm',
    '--entrypoint',
    'openkit-operator',
    '--env',
    'OPENKIT_CORE_MODE=server',
    '--mount',
    `type=bind,src=${data},dst=/data/openkit`,
    goldenAppImage(),
    'bootstrap',
    'set-browser-origin',
    '--data-root',
    '/data/openkit',
    '--origin',
    appOrigin,
    '--request-id',
    randomUUID(),
  ]);
  const originSummary = JSON.parse(originOutput);
  assert.equal(originSummary.status, 'completed', 'Initial browser origin must commit');
  assert.equal(originSummary.origin, appOrigin, 'Initial browser origin must match appOrigin');
  await command('app-start-after-origin', 'docker', ['start', 'golden-path-app']);
  await health();
  const email = 'golden-path@example.invalid';
  const password = randomBytes(24).toString('hex');
  secrets.push(token, password);
  const admin = await operation(
    'bootstrap.consume',
    {
      token,
      ownerUserId,
      displayName: 'Golden path operator',
      email,
      password,
      tokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    },
    false
  );
  bearer = admin.token;
  assert.match(bearer ?? '', /^okt_/);
  secrets.push(bearer);
  ownerCookie = await signInOwner(email, password);
  await publishSetup(providerPort, { cookie: ownerCookie, origin: appOrigin });
  await operation('nanohost.enroll', {
    hostId: 'golden-path',
    targetSlot: 'A',
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  });
  if (process.env.IMAGES === 'build') {
    const archive = path.join(process.env.RUNNER_TEMP, 'golden-worker.oci.tar');
    const index = JSON.parse(await command('worker-index', 'tar', ['-xOf', archive, 'index.json']));
    const digest = index.manifests[0].digest;
    assert.match(digest, /^sha256:[a-f0-9]{64}$/);
    await command('worker-import', '/usr/lib/openkit/nanohost', [
      'image',
      'import',
      archive,
      digest,
    ]);
    process.env.WORKER_DIGEST = digest;
  }
  await command('host-start', 'systemctl', ['start', 'openkit-nanohost.service']);
  await readiness();
}

/** Publishes one standing configuration document through Core over its current head using the shared readSet selector. */
async function applyConfig(key, change, reason, credentials) {
  const current = await operation('config.read', { key }, true, credentials);
  assert.equal(
    typeof current.targetGeneration,
    'string',
    `config.read must return targetGeneration for ${key.kind}`
  );
  assert.ok(
    current.targetGeneration.length > 0,
    `targetGeneration must be non-empty for ${key.kind}`
  );
  const text = JSON.stringify(change(current.document));
  const checked = await operation(
    'config.validate',
    {
      key,
      expectedRevisionId: current.currentRevisionId,
      text,
      remove: false,
    },
    true,
    credentials
  );
  const expectedReadSet = selectReviewedWriteReadSet(current.readSet, checked);
  return operation(
    'config.apply',
    {
      requestId: randomUUID(),
      key,
      expectedReadSet,
      text,
      remove: false,
      reason,
    },
    true,
    credentials
  );
}

const serverKey = (kind, instanceId = 'default') => ({
  scopeKind: 'server',
  ownerId: 'server',
  kind,
  instanceId,
});

/** The App origin, the default Agent and the runner model stub, as an operator publishes them. */
async function publishSetup(providerPort, credentials) {
  await applyConfig(
    serverKey('server.runtime'),
    (document) => ({
      ...document,
      schemaVersion: 1,
      server: { ...document?.server, publicBaseUrl: appServer.publicBaseUrl },
      defaults: { ...document?.defaults, defaultAgentId: 'agent_pi' },
    }),
    'Golden path App origin and default Agent',
    credentials
  );
  await applyConfig(
    serverKey('provider', 'golden'),
    () => ({
      schemaVersion: 2,
      id: 'golden',
      displayName: 'Runner model stub',
      kind: 'local',
      baseUrl: `http://127.0.0.1:${providerPort}/v1`,
      models: ['golden'],
      modelMetadata: {
        golden: {
          limit: { context: 32000, output: 4096 },
          tool_call: true,
          modalities: { input: ['text'], output: ['text'] },
        },
      },
      credentialSource: { kind: 'none' },
    }),
    'Golden path runner model stub',
    credentials
  );
  await applyConfig(
    serverKey('gateway'),
    () => ({
      schemaVersion: 1,
      enabled: true,
      defaultLogicalModelId: 'core',
      requiredFeatures: ['gateway.routing.v1'],
      logicalModels: [
        {
          id: 'core',
          displayName: 'Runner model stub',
          contextManagement: [{ type: 'compaction', compactThreshold: 8000 }],
          routes: [{ id: 'stub', providerProfileId: 'golden', providerModel: 'golden' }],
        },
      ],
    }),
    'Golden path routes the core model to the stub',
    credentials
  );
}

/** Wait for App boot without treating an unavailable boot response as product success. */
async function health() {
  await until(
    'App health',
    async () => {
      try {
        return (await fetch(`${appOrigin}/api/health`, { signal: AbortSignal.timeout(2000) })).ok;
      } catch {
        return false;
      }
    },
    Boolean
  );
}

/** Require the authenticated configured RuntimeTarget, including fresh epoch acknowledgement. */
async function readiness() {
  return until(
    'NanoHost readiness',
    async () => {
      try {
        return await operation('nanohost.runtime-target');
      } catch (error) {
        if (error.status === 404 && error.code === 'nanohost_runtime_target_not_found') return null;
        throw error;
      }
    },
    (value) => value?.ready && value.freshEmpty && value.predecessorFenced
  );
}

const fileMessage = (label) =>
  label === 'first-turn'
    ? `Write ${filename} with ${marker} in the retained Workspace. Copy that actual file to your admitted default output root and submit it with work_artifact_submit as kind file, media type text/plain and title ${filename}. Wait for its acknowledged Artifact id, then answer.`
    : `Read the existing ${filename} without rewriting it, then answer.`;

/** Start one ordinary Turn with the configured default Worker. */
async function startTurn(label, input) {
  phase = label;
  const admitted = await operation('turn.start', { ...selector, requestId: randomUUID(), input });
  const observed = { ...selector, turnId: admitted.id };
  observedTurns.push(observed);
  return observed;
}

/** Start one Task Mode Turn with optional explicit storage selection and credentials. */
async function startTask(
  label,
  input,
  extra = {},
  credentials = operationCredentials('task.start')
) {
  phase = label;
  const admitted = await operation(
    'task.start',
    { ...selector, requestId: randomUUID(), input, ...extra },
    true,
    credentials
  );
  const observed = { ...selector, turnId: admitted.turn.id };
  observedTurns.push(observed);
  return observed;
}

/** Wait for the public end of one Turn. */
async function endOfTurn(label, observed, credentials = operationCredentials('turn.read')) {
  const { workspaceId, threadId, turnId } = observed;
  const turn = await until(
    label,
    () => operation('turn.read', { workspaceId, threadId, turnId }, true, credentials),
    (value) => ['completed', 'failed', 'cancelled', 'interrupted'].includes(value.status),
    180_000
  );
  observed.turnError = turn.error ?? null;
  return turn;
}

/** Assert exact completed Worker outcome and publicly readable assistant reply for one Turn. */
async function assertCompletedTurnReply(
  label,
  completedTurn,
  expected,
  credentials = operationCredentials('thread.items')
) {
  assert.equal(completedTurn.status, 'completed', `${label} must complete`);
  assert.equal(completedTurn.agentId, 'agent_pi', 'The configured default Worker must execute');
  const items = await operation('thread.items', { ...selector, limit: 200 }, true, credentials);
  assert.equal(items.nextCursor, null, 'The complete small Thread must be observed');
  assert.ok(
    items.items.some(
      (item) =>
        item.turnId === completedTurn.id &&
        item.type === 'assistant-message' &&
        item.status === 'completed' &&
        item.text === expected
    ),
    'Exact assistant reply must be publicly readable'
  );
  return completedTurn;
}

/** Run exactly one ordinary Turn using the configured default Worker and retain its public records. */
async function turn(label, expected, input = fileMessage(label)) {
  const completedTurn = await endOfTurn(label, await startTurn(label, input));
  return assertCompletedTurnReply(label, completedTurn, expected);
}

/**
 * Lose one process while a Worker waits for its model. The Turn ends and names the loss, and the next
 * Turn of the same Thread works on the same retained file: nothing stays taken.
 */
async function lostTurn(name, reason, lose) {
  waitingRequests = 0;
  const observed = await startTurn('lost-turn', 'Wait for the model.');
  await until(
    `${name}: the model request of the Worker`,
    async () => waitingRequests,
    (requests) => requests > 0,
    180_000
  );
  await lose();
  const lost = await endOfTurn(name, observed);
  assert.equal(lost.status, 'interrupted', `${name} must end the Turn as interrupted`);
  assert.equal(lost.error?.code, 'worker_outcome_unknown');
  assert.match(lost.error.message, reason, 'The end must name what was lost');
  await until(
    'NanoHost return',
    () => operation('nanohost.runtime-target'),
    (value) => value.ready
  );
  await turn('second-turn', 'GOLDEN SECOND OK');
}

/** Create one ordinary public Workspace and Thread, without a configuration reload. */
async function workspace(name) {
  const workspace = await operation('workspace.create', { requestId: randomUUID(), name });
  const thread = await operation('thread.create', {
    requestId: randomUUID(),
    workspaceId: workspace.id,
    name: 'Persistent Worker',
    visibility: 'workspace',
  });
  const selected = { workspaceId: workspace.id, threadId: thread.id };
  observedThreads.push(selected);
  assert.equal(
    (await operation('worker-environment.list', { workspaceId: workspace.id })).items.length,
    0,
    'No preseeded association'
  );
  return selected;
}

/** Require exact Worker-produced bytes and Turn provenance through the public Artifact operation. */
async function fileObservation(turn) {
  const items = await operation('thread.items', { ...selector, limit: 200 });
  assert.equal(items.nextCursor, null);
  const reference = items.items.find(
    (item) => item.type === 'artifact-reference' && item.turnId === turn.id
  );
  assert.ok(reference, 'A public Artifact reference must name this Turn');
  const artifact = await operation('artifact.read', {
    workspaceId: selector.workspaceId,
    artifactId: reference.artifactId,
  });
  assert.equal(artifact.title, filename);
  assert.equal(artifact.kind, 'file');
  assert.equal(artifact.content.format, 'file');
  assert.equal(artifact.content.mediaType, 'text/plain');
  assert.equal(artifact.content.byteLength, Buffer.byteLength(marker));
  const query = new URLSearchParams({
    workspaceId: selector.workspaceId,
    artifactId: reference.artifactId,
    artifactVersion: String(reference.artifactVersion),
  });
  const response = await fetch(`${appOrigin}/api/app/operations/artifact.download?${query}`, {
    headers: { authorization: `Bearer ${bearer}` },
    signal: AbortSignal.timeout(120_000),
  });
  assert.equal(response.status, 200, 'The public Artifact download must succeed');
  const bytes = Buffer.from(await response.arrayBuffer());
  await save(
    path.join(evidence, `${++calls}-artifact.download.json`),
    { artifactId: reference.artifactId, byteLength: bytes.length, text: bytes.toString('utf8') },
    secrets
  );
  assert.deepEqual(bytes, Buffer.from(marker), 'Public Artifact bytes must equal the written file');
  assert.equal(response.headers.get('x-openkit-content-digest'), artifact.contentDigest);
  assert.equal(
    artifact.contentDigest,
    `sha256:${createHash('sha256').update(marker).digest('hex')}`
  );
  assert.equal(artifact.origin.kind, 'turn-output');
  assert.equal(artifact.origin.threadId, selector.threadId);
  assert.equal(artifact.origin.turnId, turn.id);
}

/** Extract concise curl/git lines from a failed `git ls-remote` trace. */
function extractGitDiagnostic(result, timeoutMs = GRANTED_PROBE_TIMEOUT_MS) {
  const lines = String(result.stderr ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const picked = [];
  for (const line of lines) {
    // Real GIT_TRACE_CURL lines start with a timestamp and source location (`HH:MM:SS.ffffff http.c:953 `).
    const stripped = line.replace(/^\d{2}:\d{2}:\d{2}\.\d+\s+\S+:\d+\s+/, '');
    if (/^(?:fatal:|error:)/i.test(stripped)) {
      picked.push(stripped);
    } else if (/^<= Recv header:\s+HTTP\//i.test(stripped)) {
      picked.push(stripped.replace(/^<= Recv header:\s+/i, ''));
    } else if (
      /^== Info:\s+(?:connect to |Failed to connect |Could not resolve host:|Operation timed out|Connection timed out|SSL )/i.test(
        stripped
      )
    ) {
      picked.push(stripped.replace(/^== Info:\s+/i, ''));
    }
  }
  const kept = picked.slice(-2);
  const detail =
    kept.length > 0
      ? kept.join(' ')
      : (lines.at(-1) ?? `exit ${result.exitCode ?? result.signal ?? 'unknown'}`);
  return result.timedOut ? `timed out after ${timeoutMs}ms (${detail})` : detail;
}

/** Missing or refused repository answers prove the host answered and will not clear on backoff retry. */
function isMissingOrRefusedRepository(result) {
  return /requested URL returned error: (?:401|403|404|410)\b|Recv header:\s+HTTP\/\S+\s+(?:401|403|404|410)\b|repository .* not found/i.test(
    String(result.stderr ?? '')
  );
}

/** Probe the granted Git repository outside the Sandbox with bounded per-attempt timeout and waits. */
async function probeGrantedDestination(
  url,
  {
    run = execute,
    backoff = GRANTED_PROBE_BACKOFF_MS,
    timeoutMs = GRANTED_PROBE_TIMEOUT_MS,
    evidenceName = 'granted-destination',
    saveEvidence = true,
  } = {}
) {
  const host = new URL(url).host;
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_TRACE_CURL: '1',
    GIT_TRACE_CURL_NO_DATA: '1',
  };
  let result;
  let attempts = 0;
  let repositoryUnavailable = false;
  for (let attempt = 0; attempt <= backoff.length; attempt++) {
    attempts = attempt + 1;
    result = await run('git', ['ls-remote', url, 'HEAD'], { env, timeout: timeoutMs });
    if (result.exitCode === 0) break;
    repositoryUnavailable = isMissingOrRefusedRepository(result);
    if (repositoryUnavailable || attempt >= backoff.length) break;
    await delay(backoff[attempt]);
  }
  if (saveEvidence)
    await save(
      path.join(evidence, `${evidenceName}.json`),
      { host, url, attempts, ...result },
      secrets,
      false
    );
  if (result.exitCode === 0) return { ok: true, host, url, attempts, result };
  return {
    ok: false,
    host,
    url,
    attempts,
    repositoryUnavailable,
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: Boolean(result.timedOut),
    diagnostic: extractGitDiagnostic(result, timeoutMs),
    result,
  };
}

/** Fail loudly with explicit classification when the granted repository cannot be read outside the Sandbox. */
async function requireGrantedDestination(url, options = {}) {
  const probe = await probeGrantedDestination(url, options);
  if (probe.ok) return probe;
  if (probe.repositoryUnavailable) {
    const error = new Error(
      `Granted Git repository ${probe.url} on ${probe.host} is missing or refused outside the Sandbox (${probe.diagnostic}); the host answered, so check whether the fixture repository moved or changed access.`
    );
    error.classification = {
      kind: 'external-repository-unavailable',
      stage: 'preflight',
      host: probe.host,
      url: probe.url,
      attempts: probe.attempts,
      exitCode: probe.exitCode,
      diagnostic: probe.diagnostic,
    };
    throw error;
  }
  const error = new Error(
    `External Git host ${probe.host} is unreachable outside the Sandbox after ${probe.attempts} attempt(s) (${probe.diagnostic}); golden path cannot prove the granted network rule while it is down.`
  );
  error.classification = {
    kind: 'external-host-outage',
    stage: 'preflight',
    host: probe.host,
    url: probe.url,
    attempts: probe.attempts,
    exitCode: probe.exitCode,
    diagnostic: probe.diagnostic,
  };
  throw error;
}

/**
 * When `worker-first` fails with `granted=failed`, probe the granted repository once outside the Sandbox
 * so the failure reports what the outside check observed without overclaiming a single cause.
 */
async function classifyWorkerFirstFailure(error, observation, url, options = {}) {
  if (observation?.status !== 'failed') return error;
  const probe = await probeGrantedDestination(url, {
    ...options,
    backoff: [],
    evidenceName: options.evidenceName ?? 'granted-destination-post-failure',
  });
  if (!probe.ok && probe.repositoryUnavailable) {
    const classified = new Error(
      `Granted Git repository ${probe.url} on ${probe.host} is missing or refused outside the Sandbox after worker-first failed (${probe.diagnostic}; inside Sandbox: ${observation.detail}); the host answered, so check whether the fixture repository moved or changed access.`,
      { cause: error }
    );
    classified.classification = {
      kind: 'external-repository-unavailable',
      stage: 'worker-first',
      host: probe.host,
      url: probe.url,
      attempts: probe.attempts,
      exitCode: probe.exitCode,
      diagnostic: probe.diagnostic,
      sandboxDiagnostic: observation.detail,
    };
    return classified;
  }
  if (!probe.ok) {
    const classified = new Error(
      `External Git host ${probe.host} is unreachable outside the Sandbox after worker-first failed (${probe.diagnostic}; inside Sandbox: ${observation.detail}); golden path cannot prove the granted network rule while it is down.`,
      { cause: error }
    );
    classified.classification = {
      kind: 'external-host-outage',
      stage: 'worker-first',
      host: probe.host,
      url: probe.url,
      attempts: probe.attempts,
      exitCode: probe.exitCode,
      diagnostic: probe.diagnostic,
      sandboxDiagnostic: observation.detail,
    };
    return classified;
  }
  const classified = new Error(
    `Granted Git host ${probe.host} failed inside the Sandbox during worker-first (${observation.detail}), then answered outside the Sandbox in a later check; either the outside host had a brief interruption or Sandbox egress failed.`,
    { cause: error }
  );
  classified.classification = {
    kind: 'granted-host-failed-inside-sandbox',
    stage: 'worker-first',
    host: probe.host,
    url: probe.url,
    outsideCheck: 'answered',
    diagnostic: observation.detail,
  };
  return classified;
}

/** Format the top-level `failure.json` record, retaining structured classification when present. */
function failureRecord(currentPhase, error) {
  return {
    phase: currentPhase,
    error: error.message,
    ...(error?.classification ? error.classification : {}),
  };
}

/** Prove what a Worker with the whole setup of its Agent gets, does and leaves behind. */
async function workerSetup() {
  phase = 'worker-setup';
  await requireGrantedDestination(worker.granted);
  selector = await workspace('Golden path W3 with a whole setup');
  const place = {
    data: path.join(root, 'data'),
    workspaceId: selector.workspaceId,
    operation,
    ownerCredentials: { cookie: ownerCookie, origin: appOrigin },
  };
  await worker.setUp({
    ...place,
    ownerUserId,
    hide: (value) => secrets.push(value),
  });
  const turnIds = [];
  for (const label of ['worker-first', 'worker-second']) {
    try {
      turnIds.push((await turn(label, worker.answerOf(label), worker.messageOf(label))).id);
    } catch (error) {
      if (label === 'worker-first')
        throw await classifyWorkerFirstFailure(error, worker.grantedObservation(), worker.granted);
      throw error;
    }
  }
  const logs = [];
  for (const [executable, ...args] of [
    ['docker', 'logs', 'golden-path-app'],
    ['journalctl', '-u', 'openkit-nanohost.service', '--no-pager', '-o', 'short-iso'],
  ]) {
    const { exitCode, stdout, stderr } = await execute(executable, args, { timeout: 180_000 });
    assert.equal(exitCode, 0, 'The logs of both processes must be readable');
    logs.push(stdout, stderr);
  }
  const proof = await worker.prove({ ...place, threadId: selector.threadId, turnIds, logs });
  await save(path.join(evidence, 'worker-setup.json'), { status: 'passed', ...proof }, secrets);
}

/** Shared dependency bundle passed into the final restore/continue/delete stage. */
function restoreStageDeps() {
  return {
    operation,
    turn,
    startTask,
    endOfTurn,
    assertCompletedTurnReply,
    until,
    setPhase: (nextPhase) => {
      phase = nextPhase;
    },
    setSelector: (nextSelector) => {
      selector = nextSelector;
    },
    save,
    evidence,
    secrets,
    ownerCookie,
    appOrigin,
    filename,
    marker,
  };
}

/** Prove the fresh path and then real retained association reuse across both process restarts. */
async function run() {
  const server = await stub();
  let failure;
  let restoreStageDurationMs = null;
  try {
    await command('disk-before', 'df', ['-B1', root, '/var/lib']);
    await install(server.address().port);
    await observeEpochMounts();
    phase = 'administration';
    const administration = await operation('administration.conversation-submit', {
      requestId: randomUUID(),
      input: 'Reply with Golden path setup ready.',
    });
    const administrationObserved = {
      workspaceId: administration.receivingWorkspaceId,
      threadId: administration.receivingThreadId,
      turnId: administration.turn.id,
    };
    observedTurns.push(administrationObserved);
    const administrationTurn = await endOfTurn('administration', administrationObserved);
    assert.equal(administrationTurn.status, 'completed', 'administration must complete');
    const w1 = await workspace('Golden path W1 before activation');
    const agentConfig = await operation('config.read', { key: serverKey('agent', 'agent_pi') });
    assert.equal(
      typeof agentConfig.currentRevisionId,
      'string',
      'config.read must return currentRevisionId for agent_pi'
    );
    assert.equal(
      typeof agentConfig.targetGeneration,
      'string',
      'config.read must return targetGeneration for agent_pi'
    );
    const preparationRequestId = randomUUID();
    const accepted = await operation('worker-environment.prepare', {
      administrationThreadId: administration.receivingThreadId,
      requestId: preparationRequestId,
      target: { kind: 'agent', agentId: 'agent_pi' },
      configuration: agentConfig.readSet,
      declaration: {
        kind: 'reference',
        ref: `ghcr.io/lingkaix/openkit-worker-runtimes@${process.env.WORKER_DIGEST}`,
        pullPolicy: 'if-not-present',
      },
    });
    const prepared = await observePreparation(
      accepted,
      administration.receivingThreadId,
      preparationRequestId
    );
    await operation('worker-environment.activate', {
      requestId: randomUUID(),
      confirmation: prepared.activationConfirmation,
      ...Object.fromEntries(
        ['affectedStorage', 'configuration', 'replaceNow', 'resolvedCandidate', 'target'].map(
          (name) => [name, prepared[name]]
        )
      ),
    });
    const w2 = await workspace('Golden path W2 after activation');
    selector = w1;
    const w1FirstTurn = await turn('first-turn', 'GOLDEN FIRST OK');
    await fileObservation(w1FirstTurn);
    const before = (await operation('worker-environment.list', { workspaceId: w1.workspaceId }))
      .items;
    assert.equal(before.length, 1, 'One fresh persistent association for W1');
    assert.match(
      before[0].storageRef,
      /^wst_[a-f0-9-]+$/,
      'A positive persistent association identity is required'
    );
    await save(path.join(evidence, 'w1-first.json'), { status: 'passed', ...w1 }, secrets);
    selector = w2;
    await fileObservation(await turn('first-turn', 'GOLDEN FIRST OK'));
    const w2Before = (await operation('worker-environment.list', { workspaceId: w2.workspaceId }))
      .items;
    assert.equal(w2Before.length, 1, 'One fresh persistent association for W2');
    await save(path.join(evidence, 'w2-first.json'), { status: 'passed', ...w2 }, secrets);
    selector = w1;
    await command('host-stop', 'systemctl', ['stop', 'openkit-nanohost.service']);
    await command('app-restart', 'docker', ['restart', 'golden-path-app']);
    await health();
    await command('host-restart', 'systemctl', ['start', 'openkit-nanohost.service']);
    await readiness();
    await turn('second-turn', 'GOLDEN SECOND OK');
    await lostTurn('core-loss', /^Core restarted while the Worker was running/, async () => {
      await command('app-kill', 'docker', ['kill', '--signal', 'KILL', 'golden-path-app']);
      await command('app-start-after-kill', 'docker', ['start', 'golden-path-app']);
      await health();
    });
    await lostTurn('host-loss', /^The Host restarted while the Worker was running/, async () => {
      const service = 'openkit-nanohost.service';
      await command('host-kill', 'systemctl', [
        'kill',
        '--signal=KILL',
        '--kill-whom=main',
        service,
      ]);
      await command('host-start-after-kill', 'systemctl', ['restart', service]);
    });
    const after = (await operation('worker-environment.list', { workspaceId: w1.workspaceId }))
      .items;
    assert.equal(after.length, 1);
    assert.equal(
      after[0].storageRef,
      before[0].storageRef,
      'Restart must reuse the same association'
    );
    await workerSetup();
    await save(
      path.join(evidence, 'result.json'),
      { status: 'passed', before: before[0].storageRef, after: after[0].storageRef },
      secrets
    );
    const restoreSummary = await runRestoreContinueDeleteStage(restoreStageDeps(), {
      w1,
      w1FirstTurnId: w1FirstTurn.id,
      w1StorageRef: after[0].storageRef,
      w2,
      w2StorageRef: w2Before[0].storageRef,
    });
    restoreStageDurationMs = restoreSummary.durationMs;
  } catch (error) {
    failure = error;
    await save(path.join(evidence, 'failure.json'), failureRecord(phase, error), secrets);
  } finally {
    if (bearer) {
      for (const [id, input] of [
        ['diagnostics.app', {}],
        ...observedThreads.flatMap((thread) => [
          ['worker.list', { workspaceId: thread.workspaceId }],
          ['thread.dashboard', thread],
        ]),
      ])
        if (input) await operation(id, input).catch(() => {});
    }
    for (const [name, exe, args] of [
      [
        'host-journal',
        'journalctl',
        ['-u', 'openkit-nanohost.service', '--no-pager', '-o', 'short-iso'],
      ],
      ['app-logs', 'docker', ['logs', 'golden-path-app']],
      ['disk-after', 'df', ['-B1', root, '/var/lib']],
      ['cleanup-host', 'systemctl', ['stop', 'openkit-nanohost.service']],
      ['cleanup-app', 'docker', ['rm', '-f', 'golden-path-app']],
    ])
      await command(name, exe, args).catch(() => {});
    await save(path.join(evidence, 'observed-turns.json'), observedTurns, secrets);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await scan(evidence, secrets);
    await fs.chmod(evidence, 0o755);
    for (const name of await fs.readdir(evidence)) await fs.chmod(path.join(evidence, name), 0o644);
  }
  if (failure) throw failure;
  console.log(
    `Golden path PASS: fresh Worker Turn, same-association restart Turn, a killed Core and a killed Host during a Turn, Worker with a whole setup, restore/continue/delete (${restoreStageDurationMs}ms)`
  );
}

/** Prove the release download retry policy against a scripted fetch, without waiting on real backoff. */
async function checkDownloadRetry() {
  const realFetch = globalThis.fetch;
  const destination = path.join(root, 'download-retry-fixture');
  await fs.mkdir(root, { recursive: true });
  const body = Buffer.from('release bytes');
  const digest = createHash('sha256').update(body).digest('hex');
  const totalBackoffMs = DOWNLOAD_BACKOFF_MS.reduce((sum, wait) => sum + wait, 0);
  assert.ok(
    totalBackoffMs >= 60_000 && totalBackoffMs <= 90_000,
    `Release download retry budget must span 60-90s (got ${totalBackoffMs}ms)`
  );
  const zeroBackoff = DOWNLOAD_BACKOFF_MS.map(() => 0);
  const run = async (outcomes, expected, sha = digest, backoff = [0, 0]) => {
    let calls = 0;
    globalThis.fetch = async () => {
      const outcome = outcomes[Math.min(calls++, outcomes.length - 1)];
      if (outcome instanceof Error) throw outcome;
      return outcome === 200 ? new Response(body) : new Response('', { status: outcome });
    };
    try {
      if (expected === 'ok') await download('http://fixture/asset', destination, sha, backoff);
      else
        await assert.rejects(download('http://fixture/asset', destination, sha, backoff), expected);
    } finally {
      globalThis.fetch = realFetch;
    }
    return calls;
  };
  assert.equal(await run([503, 429, 200], 'ok'), 3, 'A 5xx then 429 must be retried to success');
  assert.equal(
    await run([503, 503, 503, 503, 503, 200], 'ok', digest, zeroBackoff),
    DOWNLOAD_BACKOFF_MS.length + 1,
    'Transient 5xx responses must be retried through the full default schedule'
  );
  assert.equal(
    await run([new TypeError('fetch failed'), 200], 'ok'),
    2,
    'A network error must be retried'
  );
  assert.equal(await run([503, 503, 503, 200], /\(503\)/), 3, 'At most 3 attempts');
  assert.equal(
    await run(
      [...Array(DOWNLOAD_BACKOFF_MS.length + 1).fill(503), 200],
      /\(503\)/,
      digest,
      zeroBackoff
    ),
    DOWNLOAD_BACKOFF_MS.length + 1,
    'Default retry cap stops after the configured schedule'
  );
  assert.equal(await run([404], /\(404\)/), 1, 'A 404 must fail without retry');
  assert.equal(await run([403, 200], /\(403\)/), 1, 'A 403 must fail without retry');
  assert.equal(
    await run([200], /strictly equal/, 'f'.repeat(64)),
    1,
    'A digest mismatch must not be retried'
  );
  console.log(
    'Golden path download retry self-check PASS: 5xx, 429, network error, attempt cap, 4xx, digest'
  );
}

/** Prove preflight bounded waits and failure classification against real git trace format and loopback HTTP. */
async function checkGrantedHostProbe() {
  const url = worker.granted;
  assert.equal(new URL(url).host, 'gitlab.com', 'gitlab.com stays the granted Git host');
  const script = (outcomes) => {
    const seen = [];
    const run = async (executable, args, options) => {
      assert.equal(executable, 'git');
      assert.deepEqual(args, ['ls-remote', url, 'HEAD']);
      assert.equal(options.env.GIT_TERMINAL_PROMPT, '0');
      assert.equal(options.env.GIT_TRACE_CURL, '1');
      assert.equal(options.env.GIT_TRACE_CURL_NO_DATA, '1');
      assert.equal(options.timeout, GRANTED_PROBE_TIMEOUT_MS);
      seen.push(options);
      return outcomes[Math.min(seen.length - 1, outcomes.length - 1)];
    };
    return { run, seen };
  };
  const ok = { exitCode: 0, signal: null, timedOut: false, stdout: 'abc\tHEAD\n', stderr: '' };
  const err503 = {
    exitCode: 128,
    signal: null,
    timedOut: false,
    stdout: '',
    stderr: [
      '11:24:37.801627 http.c:941              <= Recv header, 0000000013 bytes (0x0000000d)',
      '11:24:37.801643 http.c:953              <= Recv header: HTTP/2 503',
      '11:24:37.801770 http.c:994              == Info: Connection #0 to host gitlab.com left intact',
      `fatal: unable to access '${url}/': The requested URL returned error: 503`,
    ].join('\n'),
  };
  const errTimeout = {
    exitCode: null,
    signal: 'SIGKILL',
    timedOut: true,
    stdout: '',
    stderr:
      '11:24:37.796346 http.c:994              == Info: connect to 172.65.251.78 port 443 failed: Connection timed out\n',
  };
  const err404 = {
    exitCode: 128,
    signal: null,
    timedOut: false,
    stdout: '',
    stderr: [
      '11:24:37.834607 http.c:953              <= Recv header: HTTP/2 404',
      `fatal: repository '${url}/' not found`,
    ].join('\n'),
  };

  // 1. Immediate preflight success on attempt 1.
  const first = script([ok]);
  const passed = await requireGrantedDestination(url, {
    run: first.run,
    backoff: [0, 0],
    saveEvidence: false,
  });
  assert.equal(passed.attempts, 1);
  assert.equal(first.seen.length, 1);

  // 2. Transient 503 then timeout recovers on attempt 3.
  const recovered = script([err503, errTimeout, ok]);
  const recoveredResult = await requireGrantedDestination(url, {
    run: recovered.run,
    backoff: [0, 0],
    saveEvidence: false,
  });
  assert.equal(recoveredResult.attempts, 3);
  assert.equal(recovered.seen.length, 3);

  // 3. Persistent outage caps at 3 attempts, saves redacted probe evidence, and emits external-host-outage.
  const outage = script([err503, err503, err503, ok]);
  let outageError;
  try {
    await requireGrantedDestination(url, {
      run: outage.run,
      backoff: [0, 0],
    });
    assert.fail('Persistent outage must fail');
  } catch (error) {
    outageError = error;
  }
  const savedOutage = JSON.parse(
    await fs.readFile(path.join(evidence, 'granted-destination.json'), 'utf8')
  );
  assert.equal(savedOutage.host, 'gitlab.com');
  assert.equal(savedOutage.attempts, 3);
  assert.equal(savedOutage.exitCode, 128);
  assert.equal(outage.seen.length, 3, 'At most 3 preflight attempts');
  assert.match(
    outageError.message,
    /External Git host gitlab\.com is unreachable outside the Sandbox/
  );
  assert.match(outageError.message, /HTTP\/2 503/);
  assert.deepEqual(failureRecord('worker-setup', outageError), {
    phase: 'worker-setup',
    error: outageError.message,
    kind: 'external-host-outage',
    stage: 'preflight',
    host: 'gitlab.com',
    url,
    attempts: 3,
    exitCode: 128,
    diagnostic: `HTTP/2 503 fatal: unable to access '${url}/': The requested URL returned error: 503`,
  });

  // 4. Missing repository (404) fails on attempt 1 as external-repository-unavailable, never as an outage.
  const missing = script([err404, ok]);
  await assert.rejects(
    requireGrantedDestination(url, { run: missing.run, backoff: [0, 0], saveEvidence: false }),
    (error) =>
      error.classification?.kind === 'external-repository-unavailable' &&
      error.classification?.attempts === 1 &&
      error.classification?.diagnostic === `HTTP/2 404 fatal: repository '${url}/' not found` &&
      /missing or refused outside the Sandbox/.test(error.message) &&
      /the host answered/.test(error.message)
  );
  assert.equal(missing.seen.length, 1, 'Missing repository must not be retried');

  // 5. Mid-turn granted=failed with failed outside probe -> external-host-outage (or external-repository-unavailable on 404).
  const turnFailure = new Error('worker-first must complete');
  const midOutage = script([errTimeout]);
  const midOutageResult = await classifyWorkerFirstFailure(
    turnFailure,
    { status: 'failed', detail: '124 ' },
    url,
    { run: midOutage.run }
  );
  const savedPostFailure = JSON.parse(
    await fs.readFile(path.join(evidence, 'granted-destination-post-failure.json'), 'utf8')
  );
  assert.equal(savedPostFailure.attempts, 1);
  assert.equal(savedPostFailure.timedOut, true);
  assert.equal(midOutage.seen.length, 1);
  assert.equal(midOutageResult.classification?.kind, 'external-host-outage');
  assert.equal(midOutageResult.classification?.stage, 'worker-first');
  assert.match(midOutageResult.message, /External Git host gitlab\.com is unreachable/);
  assert.match(midOutageResult.message, /timed out after 30000ms/);
  assert.match(midOutageResult.message, /connect to 172\.65\.251\.78 port 443 failed/);
  assert.match(midOutageResult.message, /inside Sandbox: 124/);

  const midMissing = script([err404]);
  const midMissingResult = await classifyWorkerFirstFailure(
    turnFailure,
    { status: 'failed', detail: '128 fatal: repository not found' },
    url,
    { run: midMissing.run, saveEvidence: false }
  );
  assert.equal(midMissingResult.classification?.kind, 'external-repository-unavailable');
  assert.equal(midMissingResult.classification?.stage, 'worker-first');
  assert.match(midMissingResult.message, /missing or refused outside the Sandbox/);

  // 6. Mid-turn granted=failed with healthy later outside probe reports both possibilities without overclaiming.
  const laterAnswered = script([ok]);
  const laterAnsweredResult = await classifyWorkerFirstFailure(
    turnFailure,
    { status: 'failed', detail: '128 fatal: Failed to connect' },
    url,
    { run: laterAnswered.run, saveEvidence: false }
  );
  assert.equal(laterAnswered.seen.length, 1);
  assert.equal(laterAnsweredResult.classification?.kind, 'granted-host-failed-inside-sandbox');
  assert.equal(laterAnsweredResult.classification?.stage, 'worker-first');
  assert.equal(laterAnsweredResult.classification?.outsideCheck, 'answered');
  assert.match(laterAnsweredResult.message, /failed inside the Sandbox during worker-first/);
  assert.match(laterAnsweredResult.message, /answered outside the Sandbox in a later check/);
  assert.match(
    laterAnsweredResult.message,
    /either the outside host had a brief interruption or Sandbox egress failed/
  );

  // 7. Non-failed observations (policy refusal or absent observation) never trigger classification.
  for (const observation of [
    null,
    { status: 'answers', detail: '0 ' },
    { status: 'refused-request', detail: '128 403' },
    { status: 'refused-connection', detail: '128 Permission denied' },
  ]) {
    const unused = script([err503]);
    const passthrough = await classifyWorkerFirstFailure(turnFailure, observation, url, {
      run: unused.run,
      saveEvidence: false,
    });
    assert.equal(passthrough, turnFailure);
    assert.equal(unused.seen.length, 0);
  }

  // 8. Real `git ls-remote` with `GIT_TRACE_CURL=1` against a local loopback server proves trace parsing and 503 vs 404 classification.
  let hits503 = 0;
  let hits404 = 0;
  const gitServer = createServer((req, res) => {
    if (req.url?.startsWith('/missing.git')) {
      hits404 += 1;
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
      return;
    }
    hits503 += 1;
    res.writeHead(503, { 'Content-Type': 'text/plain' });
    res.end('service unavailable');
  });
  await new Promise((resolve) => gitServer.listen(0, '127.0.0.1', resolve));
  try {
    const port = gitServer.address().port;
    const outageUrl = `http://127.0.0.1:${port}/outage.git`;
    await assert.rejects(
      requireGrantedDestination(outageUrl, { backoff: [0, 0], saveEvidence: false }),
      (error) =>
        error.classification?.kind === 'external-host-outage' &&
        error.classification?.attempts === 3 &&
        /HTTP\/\S+\s+503/.test(error.classification?.diagnostic) &&
        /fatal:/.test(error.classification?.diagnostic)
    );
    assert.equal(hits503, 3, 'Real git 503 must retry up to the 3-attempt cap');

    const missingUrl = `http://127.0.0.1:${port}/missing.git`;
    await assert.rejects(
      requireGrantedDestination(missingUrl, { backoff: [0, 0], saveEvidence: false }),
      (error) =>
        error.classification?.kind === 'external-repository-unavailable' &&
        error.classification?.attempts === 1 &&
        /HTTP\/\S+\s+404/.test(error.classification?.diagnostic) &&
        /not found/i.test(error.classification?.diagnostic)
    );
    assert.equal(hits404, 1, 'Real git 404 must fail on attempt 1 without retry');
  } finally {
    await new Promise((resolve) => gitServer.close(resolve));
  }
  console.log(
    'Golden path granted-host probe self-check PASS: real git trace parsing, bounded waits, recovery, cap, 404 missing-repo, external-host-outage, later-outside-answered, passthrough'
  );
}

/** Exercise the original Turn submission and its redacted retry evidence. */
async function checkTurnCaptureRetry() {
  const realFetch = globalThis.fetch;
  const oldBearer = bearer;
  bearer = 'fixture-capture-authorization';
  const input = {
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    threadId: 'th_00000000-0000-7000-8000-000000000002',
    requestId: '00000000-0000-7000-8000-000000000003',
    input: 'Fixture Turn behind a held capture',
  };
  const context = 'a'.repeat(64);
  const headers = { 'Retry-After': '1', 'x-openkit-retry-context': context };
  const refusal = (options = {}) => {
    const workspaceId = options.workspaceId ?? input.workspaceId;
    return Response.json(
      {
        protocolVersion: PROTOCOL_VERSION,
        code: 'workspace_frozen',
        message: 'Workspace is temporarily frozen.',
        details: {
          workspaceId,
          operation: 'capture',
          retryable: true,
          blockers: [
            { kind: 'publication', reason: 'frozen', reference: { workspaceId }, actions: [] },
          ],
        },
      },
      { status: 409, headers: options.headers ?? headers }
    );
  };
  const readTrace = async (number) =>
    JSON.parse(await fs.readFile(path.join(evidence, `${number}-turn.start-retry.json`), 'utf8'));
  const marked = { retryAfterPresent: true, retryContextPresent: true };
  const unmarked = { retryAfterPresent: false, retryContextPresent: false };
  try {
    const firstResponse = Promise.withResolvers();
    const firstAttempt = Promise.withResolvers();
    const requests = [];
    let admitted = 0;
    globalThis.fetch = async (_url, request) => {
      requests.push(request);
      if (requests.length === 1) {
        firstAttempt.resolve();
        return firstResponse.promise;
      }
      admitted += 1;
      return Response.json({ id: 'fixture-admitted-turn' }, { status: 202 });
    };
    const traceNumber = calls + 1;
    const submission = operation('turn.start', input);
    await Promise.race([firstAttempt.promise, submission]);
    assert.equal(admitted, 0, 'The held capture admits no Turn');
    firstResponse.resolve(refusal());
    assert.deepEqual(await submission, { id: 'fixture-admitted-turn' });
    assert.equal(admitted, 1, 'One logical Turn is admitted');
    assert.equal(requests.length, 2, 'One capture refusal permits one resend');
    const [first, resend] = requests;
    assert.equal(first.body, JSON.stringify(input));
    assert.equal(resend.body, first.body, 'The resend preserves the request bytes');
    const firstHeaders = new Headers(first.headers);
    const resendHeaders = new Headers(resend.headers);
    assert.equal(firstHeaders.get('x-openkit-request-id'), input.requestId);
    assert.equal(resendHeaders.get('x-openkit-request-id'), input.requestId);
    assert.ok(
      firstHeaders.get('authorization') === `Bearer ${bearer}` &&
        resendHeaders.get('authorization') === firstHeaders.get('authorization'),
      'The resend uses the original authorization'
    );
    assert.ok(!firstHeaders.has('x-openkit-retry-context'));
    assert.ok(
      resendHeaders.get('x-openkit-retry-context') === context,
      'The resend binds the context'
    );
    assert.deepEqual(await readTrace(traceNumber), [
      { ...marked, outcome: 409 },
      { ...unmarked, outcome: 202 },
    ]);

    for (const [respond, expectedError, expectedTrace, workspaceId = input.workspaceId] of [
      [() => refusal({ headers: {} }), { status: 409 }, { ...unmarked, outcome: 409 }],
      [
        () => refusal({ workspaceId: 'ws_00000000-0000-7000-8000-000000000009' }),
        { status: 409 },
        { ...marked, outcome: 409 },
      ],
      [
        () => refusal({ workspaceId: 'fixture-workspace' }),
        { status: 409 },
        { ...marked, outcome: 409 },
        'fixture-workspace',
      ],
      [
        () => Promise.reject(new TypeError('fixture response lost')),
        { message: 'fixture response lost' },
        { ...unmarked, outcome: 'no_response' },
      ],
    ]) {
      let sends = 0;
      globalThis.fetch = async () => {
        assert.equal(++sends, 1, 'An unproved refusal or delivery failure permits no resend');
        return respond();
      };
      const traceNumber = calls + 1;
      await assert.rejects(operation('turn.start', { ...input, workspaceId }), expectedError);
      assert.equal(sends, 1);
      assert.deepEqual(await readTrace(traceNumber), [expectedTrace]);
    }
    console.log(
      'Golden path capture retry self-check PASS: one admission, original bytes and request ID, headerless and mismatched refusals, malformed Workspace ID, lost response'
    );
  } finally {
    globalThis.fetch = realFetch;
    bearer = oldBearer;
  }
}

/** Prove that the deployment client observes only the accepted Turn and stops on uncertainty. */
async function checkPreparationObservation() {
  const original = globalThis.fetch;
  const handle = { workspaceId: 'fixture-workspace', turnId: 'fixture-turn' };
  const threadId = 'fixture-thread';
  const requestId = randomUUID();
  const result = { requestId, activationConfirmation: 'fixture confirmation' };
  const states = ['pending', 'resolved', 'recovery-required'];
  const reads = [];
  try {
    globalThis.fetch = async (url, init) => {
      const id = new URL(url).pathname.split('/').at(-1);
      const input = JSON.parse(init.body);
      reads.push(id);
      if (id === 'worker-environment.prepare') {
        assert.equal(input.requestId, requestId);
        return Response.json(handle, { status: 202 });
      }
      assert.equal(id, 'turn.read');
      assert.deepEqual(input, { ...handle, threadId });
      const state = states.shift();
      return Response.json({
        id: handle.turnId,
        threadId,
        owner: { kind: 'workspace', workspaceId: handle.workspaceId },
        status: state === 'resolved' ? 'completed' : state === 'pending' ? 'running' : 'failed',
        preparation: state === 'resolved' ? { state, result } : { state },
      });
    };
    const accepted = await operation(
      'worker-environment.prepare',
      { administrationThreadId: threadId, requestId },
      false
    );
    assert.deepEqual(await observePreparation(accepted, threadId, requestId, false), result);
    await assert.rejects(
      observePreparation(accepted, threadId, requestId, false),
      /recovery-required/
    );
    assert.deepEqual(reads, ['worker-environment.prepare', 'turn.read', 'turn.read', 'turn.read']);
    console.log(
      'Golden path preparation self-check PASS: 202, original Turn, pending, resolved, recovery required'
    );
  } finally {
    globalThis.fetch = original;
  }
}

/** Admit the actual public-record oracle against stable non-product targets. */
async function selfCheck() {
  const realFetch = globalThis.fetch;
  const oldSelector = selector;
  const oldBearer = bearer;
  const oldCookie = ownerCookie;
  bearer = 'fixture-operator';
  selector = { workspaceId: 'fixture-workspace', threadId: 'fixture-thread' };
  let status = 'completed';
  let text = 'GOLDEN FIRST OK';
  let readinessReads = 0;
  let fileBytes = marker;
  const failedTurnError = {
    code: 'worker_governance_turn_failed',
    message: 'Worker execution failed. The first backend cleanup attempt failed.',
  };
  globalThis.fetch = async (url, init) => {
    const id = new URL(url).pathname.split('/').at(-1);
    const input = JSON.parse(init.body ?? '{}');
    const headers = new Headers(init.headers);
    if (url === `${appOrigin}/api/auth/sign-in/email`) {
      assert.equal(headers.get('origin'), appOrigin);
      assert.equal(headers.has('authorization'), false);
      return Response.json(
        {},
        { headers: { 'set-cookie': 'session=fixture-owner; Path=/; HttpOnly' } }
      );
    }
    if (id === 'worker-environment.activate') {
      assert.equal(headers.get('cookie'), 'session=fixture-owner');
      assert.equal(headers.get('origin'), appOrigin);
      assert.equal(headers.has('authorization'), false);
      return Response.json({});
    }
    let data;
    if (id === 'nanohost.runtime-target') {
      assert.equal(headers.has('cookie'), false);
      assert.equal(headers.get('authorization'), 'Bearer fixture-operator');
      if (readinessReads++ === 0)
        return Response.json({ code: 'nanohost_runtime_target_not_found' }, { status: 404 });
      return Response.json({ ready: true, freshEmpty: true, predecessorFenced: true });
    }
    if (id === 'turn.start') {
      assert.equal(new Headers(init.headers).get('x-openkit-request-id'), input.requestId);
      data = { id: 'fixture-turn' };
    } else if (id === 'turn.read') {
      data = {
        id: 'fixture-turn',
        status,
        agentId: 'agent_pi',
        error: status === 'failed' ? failedTurnError : null,
      };
    } else if (id === 'artifact.download') {
      return new Response(fileBytes, {
        headers: {
          'x-openkit-content-digest': `sha256:${createHash('sha256').update(marker).digest('hex')}`,
        },
      });
    } else if (id === 'artifact.read') {
      data = {
        title: filename,
        kind: 'file',
        content: { format: 'file', mediaType: 'text/plain', byteLength: Buffer.byteLength(marker) },
        contentDigest: `sha256:${createHash('sha256').update(marker).digest('hex')}`,
        origin: { kind: 'turn-output', threadId: selector.threadId, turnId: 'fixture-turn' },
      };
    } else {
      assert.equal(id, 'thread.items');
      data = {
        items: [
          { turnId: 'fixture-turn', type: 'assistant-message', status: 'completed', text },
          {
            turnId: 'fixture-turn',
            type: 'artifact-reference',
            artifactId: 'fixture-artifact',
            artifactVersion: 1,
          },
        ],
        nextCursor: null,
      };
    }
    return Response.json(data);
  };
  try {
    ownerCookie = await signInOwner('fixture@example.invalid', randomUUID());
    await operation('worker-environment.activate', {}, false);
    assert.equal(redact(ownerCookie, secrets), 'session=[redacted]');
    await readiness();
    assert.equal(
      readinessReads,
      2,
      'An absent startup target must be followed by positive readiness'
    );
    await fileObservation(await turn('first-turn', 'GOLDEN FIRST OK'));
    fileBytes = 'wrong bytes';
    await assert.rejects(fileObservation({ id: 'fixture-turn' }), /Public Artifact bytes/);
    status = 'failed';
    await assert.rejects(turn('first-turn', 'GOLDEN FIRST OK'), /must complete/);
    assert.deepEqual(observedTurns.at(-1)?.turnError, failedTurnError);
    status = 'completed';
    text = 'Wrong answer';
    await assert.rejects(turn('first-turn', 'GOLDEN FIRST OK'), /Exact assistant reply/);
    await assert.rejects(
      until(
        'fixture timeout',
        async () => 'running',
        (value) => value === 'completed',
        1
      ),
      /deadline/
    );
    // Exercise the actual SSE script against synthetic native tool results, without a product process.
    const provider = await stub();
    try {
      const tools = ['write', 'read', 'bash', 'mcp__openkit_work__work_artifact_submit'].map(
        (name) => ({
          type: 'function',
          function: {
            name,
            description:
              'Eligible roots: /openkit/sessions/launch_00000000-0000-7000-8000-000000000001/outputs.',
          },
        })
      );
      const ask = async (content) => {
        const response = await realFetch(
          `http://127.0.0.1:${provider.address().port}/v1/chat/completions`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              model: 'fixture',
              tools,
              messages: content ? [{ role: 'tool', content }] : [],
            }),
          }
        );
        assert.equal(response.status, 200);
        return response.text();
      };
      phase = 'first-turn';
      for (const [content, expected] of [
        [null, 'write'],
        ['Successfully wrote file', 'bash'],
        [marker, 'mcp__openkit_work__work_artifact_submit'],
        ['Submitted ar_fixture', 'GOLDEN FIRST OK'],
      ])
        assert.ok((await ask(content)).includes(expected), `Provider must emit ${expected}`);
      phase = 'second-turn';
      assert.ok((await ask(null)).includes('read'));
      assert.ok((await ask(marker)).includes('GOLDEN SECOND OK'));
    } finally {
      await new Promise((resolve) => provider.close(resolve));
    }
    await scan(evidence, secrets);
    console.log(
      'Golden path oracle self-check PASS: success, failed Turn, wrong reply, wrong file bytes, timeout'
    );
  } finally {
    globalThis.fetch = realFetch;
    bearer = oldBearer;
    ownerCookie = oldCookie;
    selector = oldSelector;
  }
}

if (mode === 'self-check') {
  await checkPreparationObservation();
  await checkTurnCaptureRetry();
  await checkDownloadRetry();
  await checkGrantedHostProbe();
  await checkWorkerProof();
  await checkRestoreContinueDeleteStage({
    root,
    stub,
    filename,
    marker,
    withFixtureContext: async (fn) => {
      const oldBearer = bearer;
      const oldCookie = ownerCookie;
      const oldSelector = selector;
      const oldPhase = phase;
      bearer = 'fixture-operator';
      ownerCookie = 'session=fixture-owner';
      try {
        await fn();
      } finally {
        bearer = oldBearer;
        ownerCookie = oldCookie;
        selector = oldSelector;
        phase = oldPhase;
      }
    },
    stageDeps: restoreStageDeps,
    getPhase: () => phase,
    setPhase: (nextPhase) => {
      phase = nextPhase;
    },
  });
  await selfCheck();
  await fs.rm(selfCheckRoot, { recursive: true });
} else {
  validate();
  if (mode === 'package') await bundle();
  else if (mode === 'run') await run();
  else assert.equal(mode, 'validate', 'Expected validate, package or run');
}
