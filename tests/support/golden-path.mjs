#!/usr/bin/env node
/** Hosted-only real-artifact L3 proof. Only the external model is scripted. */
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  CAPTURE_RETRY_AFTER_HEADER,
  CAPTURE_RETRY_CONTEXT_HEADER,
  fetchWithCaptureRetry,
} from '../../packages/core-client/src/capture-retry.ts';
import { PROTOCOL_VERSION } from '../../packages/protocol/src/common/version.ts';
import { execute, save, scan } from '../../scripts/release-safety.mjs';

const root = path.join(process.env.RUNNER_TEMP ?? '/tmp', 'golden-path');
const evidence = `${root}-evidence`;
const appOrigin = 'http://127.0.0.1:18080';
const hostOrigin = 'http://127.0.0.1:18081';
const seedRestartOverride = '/etc/systemd/system/openkit-nanohost.service.d/golden-path.conf';
const filename = 'golden-path.txt';
const marker = 'golden-path-persistent-file-v1';
const steerInput = 'Keep the reply to one line.';
const secrets = [];
let bearer;
let selector;
let phase = 'setup';
let calls = 0;
const observedThreads = [];
const observedTurns = [];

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
async function command(name, executable, args, { readAttempt, ...options } = {}) {
  let result;
  try {
    result = await execute(executable, args, { timeout: 180_000, ...options });
  } catch (error) {
    if (readAttempt && ['EAGAIN', 'EBUSY', 'ETIMEDOUT'].includes(error.code))
      throw new GoldenObservationUnknown(
        'transport_unknown',
        `${name}: read process unavailable`,
        error
      );
    throw error;
  }
  const suffix = readAttempt > 1 ? `-attempt-${readAttempt}` : '';
  await save(path.join(evidence, `${name}${suffix}.json`), result, secrets, false);
  // Retry transport loss and owner contention only for the explicitly read-only probes.
  if (
    readAttempt &&
    result.exitCode !== 0 &&
    (result.timedOut ||
      result.signal ||
      /SQLITE_BUSY|SQLITE_LOCKED|database is locked|cannot connect to the Docker daemon|connection (?:reset|refused)|container .* is (?:restarting|not running)|unexpected EOF/i.test(
        result.stderr
      ))
  )
    throw new GoldenObservationUnknown('transport_unknown', `${name}: read process unavailable`);
  assert.equal(result.exitCode, 0, `${name} failed; inspect its redacted diagnostic`);
  return result.stdout;
}

/** Observe the same read-only command under its original process deadline. */
function observeCommand(name, executable, args) {
  return retryObservation(
    name,
    (timeout, readAttempt) => command(name, executable, args, { timeout, readAttempt }),
    Date.now() + 180_000,
    'nanohost_observation_unknown'
  );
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

/** Retry transient release-host failures (5xx, 429, network, abort); every other status fails at once (#988). */
const DOWNLOAD_BACKOFF_MS = [2_000, 5_000];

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

/** The witness could not establish a read or delivery outcome. */
class GoldenObservationUnknown extends Error {
  constructor(code, message, cause, status) {
    super(message, { cause });
    this.name = 'GoldenObservationUnknown';
    this.code = code;
    this.status = status;
  }
}

// These POST-shaped operations read existing facts and never initiate work.
const boundedPublicReads = new Map([
  ['thread.items', 'turn_observation_unknown'],
  ['artifact.read', 'artifact_observation_unknown'],
  ['worker-environment.list', 'worker_environment_observation_unknown'],
  ['nanohost.runtime-target', 'nanohost_readiness_unknown'],
]);

/** Apply the bounded read policy to shared public evidence reads without retrying mutations. */
async function operation(id, input = {}, retain = true, options) {
  const outcomeCode = boundedPublicReads.get(id);
  return outcomeCode
    ? observeRead(id, input, Date.now() + 120_000, outcomeCode, retain)
    : requestOperation(id, input, retain, options);
}

/** Invoke one JSON operation and retain its public response or uncertain admission. */
async function requestOperation(id, input, retain, { signal, retryCapture = true } = {}) {
  const evidencePath = retain ? path.join(evidence, `${++calls}-${id}.json`) : null;
  const evidenceNumber = retain ? calls : null;
  const singleStart = id === 'turn.start' && !retryCapture;
  const url = `${appOrigin}/api/app/operations/${id}`;
  const request = {
    method: 'POST',
    ...(id === 'task.steer' || singleStart ? { redirect: 'error' } : {}),
    signal: signal ?? AbortSignal.timeout(id === 'worker-environment.prepare' ? 900_000 : 120_000),
    headers: {
      'content-type': 'application/json',
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      ...(input.requestId ? { 'x-openkit-request-id': input.requestId } : {}),
    },
    body: JSON.stringify(input),
  };
  let response;
  let data;
  let bodyUnavailable;
  try {
    response =
      id === 'turn.start' && retryCapture
        ? await submitTurn(url, request, input.workspaceId, evidenceNumber)
        : await fetch(url, request);
    data = await response.json();
  } catch (error) {
    // Once headers arrive, a missing diagnostic body does not erase a refusal status.
    if (response && !response.ok) bodyUnavailable = true;
    else if (
      (signal || id === 'task.steer' || singleStart) &&
      (request.signal.aborted || error instanceof TypeError || error instanceof SyntaxError)
    ) {
      // A lost single-shot admission reply cannot prove the Turn was never created.
      const code = singleStart ? 'turn_admission_unknown' : 'transport_unknown';
      if (evidencePath && (response || singleStart))
        await save(
          evidencePath,
          {
            input,
            status: response?.status ?? null,
            bodyUnavailable: response ? true : undefined,
            code,
          },
          secrets
        );
      throw new GoldenObservationUnknown(
        code,
        `${id}: no usable HTTP response`,
        error,
        response?.status
      );
    } else throw error;
  }
  const refused = response.status >= 400 && response.status < 500;
  const admissionUnknown =
    singleStart &&
    !refused &&
    (response.ok
      ? typeof data?.id !== 'string' || !data.id
      : !data?.code || transientHttpStatus(response.status));
  const code = admissionUnknown
    ? 'turn_admission_unknown'
    : refused && bodyUnavailable
      ? 'http_refusal_body_unavailable'
      : undefined;
  if (evidencePath)
    await save(
      evidencePath,
      { input, status: response.status, data, bodyUnavailable, code },
      secrets
    );
  if (admissionUnknown)
    throw new GoldenObservationUnknown(code, `${id}: no definite admission outcome`);
  if (!response.ok)
    throw Object.assign(
      new Error(
        `${id}: HTTP ${response.status} (${bodyUnavailable ? 'body unavailable' : (data?.code ?? 'unknown')})`
      ),
      {
        status: response.status,
        code: code ?? data?.code,
      }
    );
  return data;
}

/** Poll only read operations under a finite observation deadline. */
async function until(name, read, accepts, milliseconds = 120_000, outcomeCode) {
  const deadline = Date.now() + milliseconds;
  while (Date.now() < deadline) {
    const value = await read(deadline);
    if (accepts(value)) return value;
    const wait = Math.min(1000, deadline - Date.now());
    if (wait > 0) await delay(wait);
  }
  const message = `${name} was not observed before its deadline`;
  if (outcomeCode) throw new GoldenObservationUnknown(outcomeCode, message);
  throw Error(message);
}

/** Match only the relevant provider message role and text, without retaining raw history. */
function providerHasText(messages, role, matches) {
  return messages.some(
    ({ role: observedRole, content }) =>
      observedRole === role &&
      (typeof content === 'string'
        ? matches(content)
        : Array.isArray(content) &&
          content.some((part) => part.type === 'text' && matches(part.text)))
  );
}

/** A real provider endpoint. Tool results, not a scripted answer, prove file access. */
async function stub(steerGate) {
  let step = 0;
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/v1/chat/completions');
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const tools = body.tools?.map((tool) => tool.function.name) ?? [];
      let tool;
      let text;
      let toolResult;
      let providerProof;
      if (phase === 'administration') text = 'Golden path setup ready.';
      else if (phase === 'next-thread') {
        const addressed = providerHasText(body.messages, 'user', (text) =>
          text.includes(steerGate.promptMarker)
        );
        const priorHistory = providerHasText(body.messages, 'assistant', (text) =>
          ['GOLDEN FIRST OK', 'GOLDEN SECOND OK'].some((reply) => text.includes(reply))
        );
        const nativeIntake =
          addressed &&
          steerGate.steer.status === 'accepted' &&
          providerHasText(body.messages, 'user', (text) => text === steerInput);
        providerProof = { addressed, priorHistory, nativeIntake };
        if (addressed) {
          // This prompt marker binds both the held inference and steer read-back to this Turn.
          steerGate.requested = true;
          steerGate.priorHistory ||= priorHistory;
          steerGate.nativeIntake ||= nativeIntake;
          await steerGate.promise;
        }
        text = 'GOLDEN NEXT THREAD OK';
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
            /\/openkit\/sessions\/as_[a-z0-9-]+\/outputs\b/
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
        if (tool) {
          assert.ok(tools.includes(tool.name), `Real Pi ${tool.name} tool must be advertised`);
          step++;
        } else step = 0;
      }
      await save(
        path.join(evidence, `stub-${randomUUID()}.json`),
        { phase, tools, tool: tool?.name, toolResult, text, providerProof },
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
  await fs.mkdir(path.join(data, 'config/providers'), { recursive: true });
  await fs.mkdir(slots, { mode: 0o700 });
  const slot = (name) => ({
    secretPath: path.join(slots, `${name}.token`),
    companionPath: path.join(slots, `${name}.json`),
  });
  const config = {
    schemaVersion: 1,
    mode: 'server',
    defaults: { defaultAgentId: 'agent_pi' },
    nanohost: {
      bind: { host: '127.0.0.1', port: 18081 },
      credentialRef: 'nanohost-transport:golden-path',
      credentialSlots: { A: slot('A'), B: slot('B') },
      identityId: 'golden-path',
      rendezvousUrl: hostOrigin,
    },
  };
  const { nanohost, ...initialConfig } = config;
  const serverConfig = path.join(data, 'config/server.jsonc');
  await fs.writeFile(serverConfig, JSON.stringify(initialConfig));
  await fs.writeFile(
    path.join(data, 'config/providers/golden.provider.jsonc'),
    JSON.stringify({
      schemaVersion: 1,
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
    })
  );
  await fs.writeFile(
    path.join(data, 'config/gateway.jsonc'),
    JSON.stringify({
      schemaVersion: 1,
      enabled: true,
      defaultLogicalModelId: 'smart',
      requiredFeatures: [],
      logicalModels: [
        {
          id: 'smart',
          displayName: 'Runner model stub',
          contextManagement: [{ type: 'compaction', compactThreshold: 8000 }],
          routes: [{ id: 'stub', providerProfileId: 'golden', providerModel: 'golden' }],
        },
      ],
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
      '--env',
      'OPENKIT_CORE_MODE=server',
      '--env',
      'CADDY_HTTP_PORT=18080',
      '--env',
      `BETTER_AUTH_URL=${appOrigin}`,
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
  await fs.writeFile(
    serverConfig,
    JSON.stringify({ ...initialConfig, nanohost: { ...nanohost, deploymentId } })
  );
  await command('app-configure-nanohost', 'docker', ['restart', 'golden-path-app']);
  await health();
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
  await fs.writeFile(seedRestartOverride, '[Service]\nRestart=no\n');
  await command('daemon-reload', 'systemctl', ['daemon-reload']);
  const bootstrap = await fs.readFile(
    path.join(data, 'server/files/auth/bootstrap-token.txt'),
    'utf8'
  );
  const token = bootstrap.match(/Token: (okt_\S+)/)?.[1];
  assert.ok(token, 'Bootstrap delivered to the operator sink');
  const password = randomBytes(24).toString('hex');
  secrets.push(token, password);
  const admin = await operation(
    'bootstrap.consume',
    {
      token,
      ownerUserId: 'usr_0190f4c8-0000-7000-8000-000000000603',
      displayName: 'Golden path operator',
      email: 'golden-path@example.invalid',
      password,
      tokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    },
    false
  );
  bearer = admin.token;
  assert.match(bearer ?? '', /^okt_/);
  secrets.push(bearer);
  await operation('nanohost.enroll', {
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

/** Wait for App boot without treating an unavailable boot response as product success. */
async function health(outcomeCode) {
  await until(
    'App health',
    async (deadline) => {
      try {
        const signal = AbortSignal.timeout(Math.max(1, Math.min(2000, deadline - Date.now())));
        return (await fetch(`${appOrigin}/api/health`, { signal })).ok;
      } catch {
        return false;
      }
    },
    Boolean,
    120_000,
    outcomeCode
  );
}

/** Require the authenticated configured RuntimeTarget under one observation budget. */
async function readiness(priorConnectionGeneration) {
  const outcomeCode = 'nanohost_readiness_unknown';
  return until(
    'NanoHost readiness',
    async (deadline) => {
      try {
        return await observeRead('nanohost.runtime-target', {}, deadline, outcomeCode);
      } catch (error) {
        if (error.status === 404 && error.code === 'nanohost_runtime_target_not_found') return null;
        throw error;
      }
    },
    (value) =>
      value?.ready &&
      value.freshEmpty &&
      value.predecessorFenced &&
      (priorConnectionGeneration === undefined ||
        value.connectionGeneration > priorConnectionGeneration),
    120_000,
    outcomeCode
  );
}

/** Recognize every terminal outcome so a failed Turn cannot become a readiness timeout. */
function isTerminalTurn(value) {
  return ['completed', 'failed', 'cancelled', 'interrupted'].includes(value.status);
}

/** Identify transient HTTP failure without treating product refusals as retryable. */
function transientHttpStatus(status) {
  return status >= 500 && status < 600;
}

/** Retry missing status or server failure, not a lost body after a known non-5xx status. */
function transientObservationFault(error) {
  return error.status === undefined
    ? error instanceof GoldenObservationUnknown
    : transientHttpStatus(error.status);
}

/** Retry only the same read-only observation, at most twice, inside its original deadline. */
async function retryObservation(name, read, deadline, outcomeCode) {
  let lastFault;
  for (let attempt = 0; attempt < 3; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      const result = await read(Math.min(remaining, 10_000), attempt + 1);
      if (Date.now() < deadline) return result;
      break;
    } catch (error) {
      if (!transientObservationFault(error)) throw error;
      lastFault = error;
      const wait = Math.min(250 * 2 ** attempt, deadline - Date.now());
      if (attempt < 2 && wait > 0) await delay(wait);
    }
  }
  throw new GoldenObservationUnknown(outcomeCode, `${name} observation exhausted`, lastFault);
}

/** Read one addressed public record with one shared deadline across attempts. */
function observeRead(
  id,
  target,
  deadline,
  outcomeCode = 'turn_observation_unknown',
  retain = true
) {
  return retryObservation(
    id,
    (timeout) =>
      requestOperation(id, target, retain, {
        signal: AbortSignal.timeout(timeout),
      }),
    deadline,
    outcomeCode
  );
}

/** Create one provider gate and its public delivery evidence; it does not start a Turn. */
function newSteerGate() {
  return {
    ...Promise.withResolvers(),
    requested: false,
    priorHistory: false,
    nativeIntake: false,
    steer: { status: 'not_run', reason: 'next_thread_not_started' },
  };
}

/** Send one instruction after the exact Worker reaches model inference and is publicly running. */
async function steerRunningTurn(target, gate) {
  gate.steer.reason = 'steer_gate_not_open';
  try {
    await until(
      'Next Thread running at model inference',
      (deadline) => observeRead('turn.read', target, deadline),
      (value) => {
        if (isTerminalTurn(value)) gate.steer.reason = 'turn_ended_before_steer';
        assert.ok(!isTerminalTurn(value), `Next Thread ended as ${value.status} before live steer`);
        return value.status === 'running' && gate.requested;
      },
      120_000,
      'steer_gate_timeout'
    );
    if (gate.priorHistory) gate.steer.reason = 'prior_thread_history';
    assert.ok(!gate.priorHistory, 'The new Thread must not receive prior W1 assistant history');
    gate.steer = { status: 'unknown', reason: 'steer_acceptance_unverified' };
    let result;
    try {
      result = await operation('task.steer', {
        ...target,
        requestId: randomUUID(),
        input: steerInput,
      });
    } catch (error) {
      // Classify this POST's delivery independently of read retry eligibility. Never resend it.
      if (
        error instanceof GoldenObservationUnknown ||
        error.status >= 500 ||
        error.code === 'steer_outcome_unknown'
      ) {
        gate.steer.reason = 'steer_outcome_unknown';
        throw new GoldenObservationUnknown(
          'steer_outcome_unknown',
          'Live steer delivery is unknown',
          error
        );
      }
      if (error.code) gate.steer = { status: 'refused', reason: error.code };
      throw error;
    }
    assert.ok(
      result.workspaceId === target.workspaceId &&
        result.threadId === target.threadId &&
        result.turnId === target.turnId &&
        result.delivery === 'accepted' &&
        /^it_[a-f0-9-]+$/.test(result.inputItemId),
      'Live steer must be accepted for the exact running Turn and identify its input Item'
    );
    gate.steer = { status: 'accepted' };
    return result.inputItemId;
  } catch (error) {
    if (gate.steer.status === 'not_run' && error instanceof GoldenObservationUnknown)
      gate.steer.reason = error.code;
    throw error;
  } finally {
    gate.resolve();
  }
}

/** Run exactly one ordinary Turn using the configured default Worker and retain its public records. */
async function turn(label, expected, steerGate, { retryCapture = true } = {}) {
  phase = label;
  let input = `Read the existing ${filename} without rewriting it, then answer.`;
  if (label === 'first-turn')
    input = `Write ${filename} with ${marker} in the retained Workspace. Copy that actual file to your admitted default output root and submit it with work_artifact_submit as kind file, media type text/plain and title ${filename}. Wait for its acknowledged Artifact id, then answer.`;
  else if (label === 'next-thread') {
    steerGate.promptMarker = `golden-next-${randomUUID()}`;
    input = `Reply with ${expected}. This request has reference ${steerGate.promptMarker}.`;
  }
  const admitted = await operation(
    'turn.start',
    { ...selector, requestId: randomUUID(), input },
    true,
    { retryCapture }
  );
  const target = { ...selector, turnId: admitted.id };
  observedTurns.push(target);
  const steerItemId = steerGate ? await steerRunningTurn(target, steerGate) : null;
  const turn = await until(
    label,
    (deadline) => observeRead('turn.read', target, deadline),
    isTerminalTurn,
    180_000,
    'turn_observation_unknown'
  );
  assert.equal(turn.status, 'completed', `${label} must complete`);
  assert.equal(turn.agentId, 'agent_pi', 'The configured default Worker must execute');
  const items = await observeRead(
    'thread.items',
    { ...selector, limit: 200 },
    Date.now() + 120_000
  );
  assert.equal(items.nextCursor, null, 'The complete small Thread must be observed');
  if (steerItemId)
    assert.ok(
      items.items.some(
        (item) =>
          item.id === steerItemId &&
          item.turnId === turn.id &&
          item.type === 'user-message' &&
          item.text === steerInput
      ),
      'The same Turn must retain the exact accepted steer input'
    );
  if (steerGate) {
    assert.ok(
      !steerGate.priorHistory,
      'The new Thread must not receive prior W1 assistant history'
    );
    assert.ok(
      steerGate.nativeIntake,
      'Native inference must show the steer input on the same Turn'
    );
  }
  assert.ok(
    items.items.some(
      (item) =>
        item.turnId === turn.id &&
        item.type === 'assistant-message' &&
        item.status === 'completed' &&
        item.text === expected
    ),
    'Exact assistant reply must be publicly readable'
  );
  return turn;
}

/** Create and record an ordinary public Thread in the selected Workspace. */
async function newThread(workspaceId, name) {
  const thread = await operation('thread.create', {
    requestId: randomUUID(),
    workspaceId,
    name,
    visibility: 'workspace',
  });
  const selected = { workspaceId, threadId: thread.id };
  observedThreads.push(selected);
  return selected;
}

/** Create one ordinary public Workspace and Thread, without a configuration reload. */
async function workspace(name) {
  const workspace = await operation('workspace.create', { requestId: randomUUID(), name });
  const selected = await newThread(workspace.id, 'Persistent Worker');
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
  const { response, bytes } = await retryObservation(
    'artifact.download',
    async (timeout) => {
      const signal = AbortSignal.timeout(timeout);
      let response;
      try {
        response = await fetch(`${appOrigin}/api/app/operations/artifact.download?${query}`, {
          headers: { authorization: `Bearer ${bearer}` },
          signal,
        });
        if (transientHttpStatus(response.status)) {
          await response.body?.cancel().catch(() => {});
          throw new GoldenObservationUnknown(
            'transport_unknown',
            `artifact.download: HTTP ${response.status}`,
            undefined,
            response.status
          );
        }
        return {
          response,
          bytes: response.status === 200 ? Buffer.from(await response.arrayBuffer()) : null,
        };
      } catch (error) {
        if (signal.aborted || error instanceof TypeError)
          throw new GoldenObservationUnknown(
            'transport_unknown',
            'Artifact download response lost',
            error,
            response?.status
          );
        throw error;
      }
    },
    Date.now() + 120_000,
    'artifact_observation_unknown'
  );
  assert.equal(response.status, 200, 'The public Artifact download must succeed');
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

/** Read the held claims and the Native owner's qualified physical predecessor proof together. */
async function reconnectClaims(label, storageRef) {
  const script = `
import assert from 'node:assert/strict';
import { inspectServerOwnerFile, openServerOwnerReadConnection } from './dist/storage/db.js';
import { readProvedNanoHostPredecessorEpoch } from './dist/storage/nanohost-epoch-invalidation-native.js';
const root = '/data/openkit';
const file = await inspectServerOwnerFile(root, 'nanohost');
assert.ok(file, 'The existing NanoHost owner must be present');
const reader = await openServerOwnerReadConnection(root, 'nanohost', (identity) => {
  assert.equal(identity, \`\${file.dev}:\${file.ino}\`);
});
const storageRef = process.argv[1];
try {
  const observe = reader.transaction(() => reader.prepare(\`
    SELECT b.storage_ref AS storageRef, b.state, b.attachment_generation AS generation,
      b.current_sandbox_binding_ref AS holder, c.sandbox_binding_ref AS claimHolder,
      c.sandbox_runtime_id AS claimId, c.provider_address AS sandboxId,
      c.origin_host_epoch_id AS originEpoch, c.writer_generation AS writerGeneration,
      c.release_proof_ref IS NOT NULL AS released, b.runtime_target_id AS targetId
    FROM worker_storage_bindings b
    JOIN sandbox_runtime_records c ON c.storage_ref = b.storage_ref
    WHERE b.storage_ref = ?
  \`).all(storageRef).map((claim) => {
    const proof = readProvedNanoHostPredecessorEpoch(reader, claim.targetId);
    return {
      ...claim,
      physicalPredecessor: proof !== null,
      provedPredecessorEpoch: proof?.predecessor.physicalEpoch ?? null,
    };
  }));
  console.log(JSON.stringify(observe()));
} finally {
  reader.close();
}
`;
  return JSON.parse(
    await observeCommand(`${label}-claims`, 'docker', [
      'exec',
      'golden-path-app',
      'node',
      '--input-type=module',
      '-e',
      script,
      storageRef,
    ])
  );
}

/** Read the real Host Volume owner without invoking a lifecycle or transport effect. */
async function reconnectVolume(label, storageRef) {
  const status = await command(`${label}-host`, 'systemctl', [
    'show',
    '--property=MainPID',
    '--property=InvocationID',
    'openkit-nanohost.service',
  ]);
  const { MainPID: pid, InvocationID: invocation } = Object.fromEntries(
    status
      .trim()
      .split('\n')
      .map((line) => line.split('='))
  );
  assert.match(pid ?? '', /^[1-9]\d*$/, 'NanoHost must be running during the reconnect');
  assert.match(invocation ?? '', /^(?!0+$)[a-f0-9]{32}$/, 'A live service invocation is required');
  const key = (ref) => createHash('sha256').update(ref).digest('hex');
  const association = `/proc/${pid}/root/var/lib/openkit/nanohost-work/${key(storageRef)}`;
  const metadata = JSON.parse(await fs.readFile(path.join(association, 'identity.json'), 'utf8'));
  const volumes = [];
  for (const { volumeRef, initialized } of metadata.targets) {
    const stat = await fs.lstat(path.join(association, 'volumes', key(volumeRef)), {
      bigint: true,
    });
    assert.ok(stat.isDirectory(), 'Each retained Volume must have a real directory');
    volumes.push({ volumeRef, initialized, directory: `${stat.dev}:${stat.ino}` });
  }
  return {
    pid,
    invocation,
    storageRef: metadata.storageRef,
    state: metadata.state,
    generation: metadata.attachmentGeneration,
    attachment: metadata.attachment && {
      generation: metadata.attachment.generation,
      sandboxId: metadata.attachment.sandboxId,
    },
    volumes,
  };
}

/** A new transport generation must not act as a fence or release for the retained writer. */
function verifyReconnect(storageRef, before, after) {
  const beforeEpoch = before.target.physicalEpoch;
  const afterEpoch = after.target.physicalEpoch;
  for (const epoch of [beforeEpoch, afterEpoch]) {
    assert.match(epoch ?? '', /^hepoch_[a-z0-9-]+$/, 'Require a positive Host Epoch');
  }
  // A successor Epoch does not exercise the same-Epoch retention arm.
  if (afterEpoch !== beforeEpoch) {
    throw Object.assign(
      new Error(
        `same-Epoch reconnect crossed an Epoch (before ${beforeEpoch}, after ${afterEpoch})`
      ),
      { code: 'golden_arm_not_run' }
    );
  }
  for (const { target, claims, volume } of [before, after]) {
    assert.ok(Number.isSafeInteger(target.connectionGeneration) && target.connectionGeneration > 0);
    assert.equal(claims.length, 1, 'W1 must retain exactly its original placement claim');
    const [claim] = claims;
    assert.equal(
      claim.physicalPredecessor,
      false,
      'Same Epoch must not prove a physical predecessor'
    );
    assert.equal(claim.released, 0, 'Transport reconnect must not release the original claim');
    assert.equal(
      claim.originEpoch,
      target.physicalEpoch,
      'The held claim must name the live Epoch'
    );
    assert.equal(claim.storageRef, storageRef);
    assert.equal(claim.state, 'attached');
    assert.ok(
      claim.holder && claim.holder === claim.claimHolder,
      'The original holder must stay attached'
    );
    assert.ok(Number.isSafeInteger(claim.generation) && claim.generation > 0);
    assert.equal(claim.writerGeneration, claim.generation);
    assert.equal(volume.storageRef, storageRef);
    assert.equal(volume.state, 'attached');
    assert.equal(volume.generation, claim.generation);
    assert.deepEqual(volume.attachment, {
      generation: claim.generation,
      sandboxId: claim.sandboxId,
    });
    assert.ok(volume.volumes.length > 0 && volume.volumes.every(({ initialized }) => initialized));
  }
  assert.ok(
    after.target.connectionGeneration > before.target.connectionGeneration,
    'Require a new authenticated connection'
  );
  assert.equal(
    after.target.predecessorFenced,
    true,
    'The old connection, not the Host Epoch, must be fenced'
  );
  for (const field of ['identityId', 'deploymentId', 'physicalEpoch'])
    assert.equal(after.target[field], before.target[field], `Reconnect must preserve ${field}`);
  assert.deepEqual(
    after.claims,
    before.claims,
    'No claim replacement or attachment generation advance'
  );
  assert.deepEqual(
    after.volume,
    before.volume,
    'The same service and physical Volume must stay attached'
  );
}

/** Drop only the App-side transport; keep the installed NanoHost, Epoch and attached W1 Volume live. */
async function sameEpochReconnect(storageRef) {
  const target = await readiness();
  const observe = async (label, target) => {
    const claims = await reconnectClaims(label, storageRef);
    const volume = await reconnectVolume(label, storageRef);
    const snapshot = { target, claims, volume };
    await save(path.join(evidence, `${label}.json`), snapshot, secrets);
    return snapshot;
  };
  const before = await observe('same-epoch-before', target);
  await command('same-epoch-app-restart', 'docker', ['restart', 'golden-path-app']);
  await health('reconnect_app_health_unknown');
  const after = await observe('same-epoch-after', await readiness(target.connectionGeneration));
  verifyReconnect(storageRef, before, after);
  return after;
}

/** Check the admitted transport handoffs, not empty polls or mere receipt of a request. */
function verifyW2Handoffs(stdout) {
  const prefix = '/api/nanohost/transport/';
  const handoffs = new Map([
    [`${prefix}session/readiness 204`, 'ready'],
    [`${prefix}effects/storage.inspect/result 204`, 'inspected'],
    [`${prefix}effects/sandbox.create 200`, 'create'],
  ]);
  const events = [
    ...stdout.matchAll(
      /^nanocore http\.server\.request method=POST route=(\S+) status=(\d+) phase=handoff(?: |$)/gm
    ),
  ].flatMap(([, route, status]) =>
    handoffs.has(`${route} ${status}`) ? [handoffs.get(`${route} ${status}`)] : []
  );
  assert.equal(
    events.filter((event) => event === 'ready').length,
    1,
    'W2 requires exactly one accepted fresh readiness'
  );
  assert.equal(
    events.filter((event) => event === 'create').length,
    1,
    'W2 requires exactly one delivered Create'
  );
  const readyAt = events.indexOf('ready');
  const createAt = events.indexOf('create');
  assert.ok(
    readyAt < createAt && events.slice(readyAt + 1, createAt).includes('inspected'),
    'Fresh readiness and an accepted storage.inspect result must precede W2 Create'
  );
  return events;
}

/** Join W2's isolated handoffs to release of the exact retained W1 writer. */
async function verifyW2Recovery(since, original) {
  const target = await operation('nanohost.runtime-target');
  const [claim] = await reconnectClaims('w2-after-release', original.claims[0].storageRef);
  const transport = await observeCommand('w2-transport', 'docker', [
    'logs',
    '--since',
    since,
    'golden-path-app',
  ]);
  const events = verifyW2Handoffs(transport);
  assert.ok(
    target.ready && target.freshEmpty && target.predecessorFenced && target.physicalEpoch,
    'W2 must use an authenticated ready Host Epoch'
  );
  assert.equal(target.identityId, original.target.identityId);
  assert.equal(target.deploymentId, original.target.deploymentId);
  assert.ok(target.connectionGeneration > original.target.connectionGeneration);
  assert.notEqual(
    target.physicalEpoch,
    original.target.physicalEpoch,
    'W2 requires a distinct Host Epoch'
  );
  const [held] = original.claims;
  assert.ok(
    claim &&
      claim.claimId === held.claimId &&
      claim.storageRef === held.storageRef &&
      claim.writerGeneration === held.writerGeneration &&
      claim.originEpoch === held.originEpoch,
    'The accepted inspection must cover the original W1 writer'
  );
  assert.equal(
    claim.provedPredecessorEpoch,
    held.originEpoch,
    'Require physical proof of the original W1 Epoch'
  );
  assert.equal(claim.released, 1, 'An accepted inspection must settle the original W1 release');
  assert.equal(
    claim.state,
    'idle',
    'Released W1 storage must remain available for the return Turn'
  );
  await save(
    path.join(evidence, 'w2-supervised-recovery.json'),
    { target, claim, events },
    secrets
  );
}

/** Reads attempt evidence using the exact readers packaged in this run's App image. */
async function captureAttemptRecords() {
  if (observedTurns.length === 0) return;
  const script = `
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { acquireDataRootLock } from './dist/bootstrap/lock.js';
import { listSchedulerExecutionAttemptsForTurn } from './dist/runtime/execution-attempt-records.js';
import { readAdmittedNanoHostAttempt } from './dist/storage/control-store-worker-client.js';
import {
  inspectServerOwnerFile, openCoreReadDb, serverStoragePath, withStoppedServerOwnerReadConnection,
} from './dist/storage/db.js';

const source = process.argv[1];
const turns = JSON.parse(process.argv[2]);
const scratch = await mkdtemp('/tmp/openkit-attempts-');
try {
  // Both processes have stopped. Preserve committed WAL but recreate SHM only in scratch.
  for (const owner of ['control-kernel', 'nanohost']) {
    if (!(await inspectServerOwnerFile(source, owner))) continue;
    const from = serverStoragePath(source, owner);
    const to = serverStoragePath(scratch, owner);
    await mkdir(dirname(to), { recursive: true });
    await copyFile(from, to);
    await copyFile(from + '-wal', to + '-wal').catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
  await mkdir(join(scratch, 'server/runtime'), { recursive: true });
  const lock = acquireDataRootLock(scratch, { bootId: randomUUID() });
  try {
    const core = openCoreReadDb(scratch);
    try {
      const attempts = turns.flatMap((turn) => listSchedulerExecutionAttemptsForTurn(core, turn));
      const native = new Map();
      let nanoHost = 'unavailable';
      try {
        await withStoppedServerOwnerReadConnection(scratch, 'nanohost', lock, (sqlite) => {
          nanoHost = 'ready';
          for (const attempt of attempts) {
            if (attempt.backendId !== 'nanohost' || !attempt.deadline) continue;
            try {
              const { session, proof } = readAdmittedNanoHostAttempt(core, sqlite, attempt);
              native.set(attempt.attemptId, {
                state: session.state,
                recoveryState: proof.recoveryState,
                recoveryDeadline: proof.recoveryDeadline,
                heartbeatDeadline: proof.heartbeatDeadline,
              });
            } catch {
              native.set(attempt.attemptId, { state: 'unavailable' });
            }
          }
        });
      } catch { /* Keep the Core evidence when the optional owner is unavailable. */ }
      console.log(JSON.stringify({ nanoHost, attempts: attempts.map(({
        attemptId, workspaceId, threadId, turnId, phase, disposition, terminalCause, createdAt,
        updatedAt, deadline,
      }) => ({
        attemptId, workspaceId, threadId, turnId, phase, disposition, terminalCause, createdAt,
        updatedAt, deadline, native: native.get(attemptId) ?? null,
      })) }));
    } finally {
      core.sqlite.close();
    }
  } finally {
    lock.release();
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
}
`;
  await command('attempt-records', 'docker', [
    'run',
    '--rm',
    '--network=none',
    '--pull=never',
    '--read-only',
    '--tmpfs',
    '/tmp:rw,nosuid,nodev,mode=0700',
    '--mount',
    `type=bind,src=${path.join(root, 'data')},dst=/data/openkit,readonly`,
    '--entrypoint',
    'node',
    goldenAppImage(),
    '--input-type=module',
    '-e',
    script,
    '/data/openkit',
    JSON.stringify(observedTurns),
  ]);
}

/** Retain delivery and native intake separately, including when the witness fails. */
async function saveResult(steerGate, result) {
  const steer = { ...steerGate.steer, nativeIntake: steerGate.nativeIntake };
  await save(path.join(evidence, 'result.json'), { ...result, steer }, secrets);
}

/** Prove fresh work, association continuity across restart, and a new Thread with live steer. */
async function run() {
  const steerGate = newSteerGate();
  const server = await stub(steerGate);
  let failure;
  try {
    await command('disk-before', 'df', ['-B1', root, '/var/lib']);
    await install(server.address().port);
    await observeEpochMounts();
    phase = 'administration';
    const administration = await operation('administration.conversation-submit', {
      requestId: randomUUID(),
      input: 'Reply with Golden path setup ready.',
    });
    const w1 = await workspace('Golden path W1 before activation');
    const file = await operation('runtime.file-read', { id: 'agents/pi.agent.jsonc' });
    const prepared = await operation('worker-environment.prepare', {
      administrationThreadId: administration.receivingThreadId,
      requestId: randomUUID(),
      target: { kind: 'agent', agentId: 'agent_pi' },
      configuration: { fileId: file.file.id, expectedRevision: file.file.revision },
      declaration: {
        kind: 'reference',
        ref: `ghcr.io/lingkaix/openkit-worker-runtimes@${process.env.WORKER_DIGEST}`,
        pullPolicy: 'if-not-present',
      },
    });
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
    await fileObservation(await turn('first-turn', 'GOLDEN FIRST OK'));
    const before = (await operation('worker-environment.list', { workspaceId: w1.workspaceId }))
      .items;
    assert.equal(before.length, 1, 'One fresh persistent association for W1');
    assert.match(
      before[0].storageRef,
      /^wst_[a-f0-9-]+$/,
      'A positive persistent association identity is required'
    );
    await save(path.join(evidence, 'w1-first.json'), { status: 'passed', ...w1 }, secrets);
    // W1 proved seed/bootstrap; restore supervision before any W2 admission can retire its writer.
    await fs.unlink(seedRestartOverride);
    await command('restore-host-restart-policy', 'systemctl', ['daemon-reload']);
    phase = 'same-epoch-reconnect';
    const original = await sameEpochReconnect(before[0].storageRef);
    selector = w2;
    const w2Since = new Date().toISOString();
    await fileObservation(
      await turn('first-turn', 'GOLDEN FIRST OK', undefined, { retryCapture: false })
    );
    await verifyW2Recovery(w2Since, original);
    assert.equal(
      (await operation('worker-environment.list', { workspaceId: w2.workspaceId })).items.length,
      1,
      'One fresh persistent association for W2'
    );
    await save(path.join(evidence, 'w2-first.json'), { status: 'passed', ...w2 }, secrets);
    selector = w1;
    await command('host-stop', 'systemctl', ['stop', 'openkit-nanohost.service']);
    await command('app-restart', 'docker', ['restart', 'golden-path-app']);
    await health();
    await command('host-restart', 'systemctl', ['start', 'openkit-nanohost.service']);
    await readiness();
    await turn('second-turn', 'GOLDEN SECOND OK');
    const after = (await operation('worker-environment.list', { workspaceId: w1.workspaceId }))
      .items;
    assert.equal(after.length, 1);
    assert.equal(
      after[0].storageRef,
      before[0].storageRef,
      'Restart must reuse the same association'
    );
    selector = await newThread(w1.workspaceId, 'Next Persistent Worker Thread');
    assert.notEqual(selector.threadId, w1.threadId, 'W1 must contain a distinct second Thread');
    await turn('next-thread', 'GOLDEN NEXT THREAD OK', steerGate);
    await saveResult(steerGate, {
      status: 'passed',
      before: before[0].storageRef,
      after: after[0].storageRef,
    });
  } catch (error) {
    failure = error;
    const facts = { phase, error: error.message, code: error.code };
    await saveResult(steerGate, { status: 'failed', ...facts });
    await save(path.join(evidence, 'failure.json'), { ...facts, steer: steerGate.steer }, secrets);
  } finally {
    steerGate.resolve();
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
    // Diagnostic-only read after App shutdown; never use attempt evidence as a verdict oracle.
    await captureAttemptRecords().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    await scan(evidence, secrets);
    await fs.chmod(evidence, 0o755);
    for (const name of await fs.readdir(evidence)) await fs.chmod(path.join(evidence, name), 0o644);
  }
  if (failure) throw failure;
  console.log('Golden path: W1, W2, W1 restart read, second Thread and live steer PASS');
}

/** Prove the release download retry policy against a scripted fetch, without waiting on real backoff. */
async function checkDownloadRetry() {
  const realFetch = globalThis.fetch;
  const destination = path.join(root, 'download-retry-fixture');
  await fs.mkdir(root, { recursive: true });
  const body = Buffer.from('release bytes');
  const digest = createHash('sha256').update(body).digest('hex');
  const run = async (outcomes, expected, sha = digest) => {
    let calls = 0;
    globalThis.fetch = async () => {
      const outcome = outcomes[Math.min(calls++, outcomes.length - 1)];
      if (outcome instanceof Error) throw outcome;
      return outcome === 200 ? new Response(body) : new Response('', { status: outcome });
    };
    try {
      if (expected === 'ok') await download('http://fixture/asset', destination, sha, [0, 0]);
      else
        await assert.rejects(download('http://fixture/asset', destination, sha, [0, 0]), expected);
    } finally {
      globalThis.fetch = realFetch;
    }
    return calls;
  };
  assert.equal(await run([503, 429, 200], 'ok'), 3, 'A 5xx then 429 must be retried to success');
  assert.equal(
    await run([new TypeError('fetch failed'), 200], 'ok'),
    2,
    'A network error must be retried'
  );
  assert.equal(await run([503, 503, 503, 200], /\(503\)/), 3, 'At most 3 attempts');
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

    let w2Posts = 0;
    globalThis.fetch = async () => {
      w2Posts++;
      return refusal();
    };
    await assert.rejects(operation('turn.start', input, false, { retryCapture: false }), {
      status: 409,
    });
    assert.equal(w2Posts, 1, 'W2 must not resubmit even with a valid capture retry marker');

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

/** Reject missing recovery, duplicate readiness, and inspection after Create. */
function checkW2Handoffs() {
  const handoff = (effect, status) =>
    `nanocore http.server.request method=POST route=/api/nanohost/transport/${effect} status=${status} phase=handoff`;
  const ready = handoff('session/readiness', 204);
  const inspected = handoff('effects/storage.inspect/result', 204);
  const create = handoff('effects/sandbox.create', 200);
  const emptyPoll = handoff('effects/storage.inspect', 204);
  const read = (...lines) => verifyW2Handoffs(lines.join('\n'));
  assert.deepEqual(read(emptyPoll, ready, inspected, create), ['ready', 'inspected', 'create']);
  assert.throws(() => read(emptyPoll), /exactly one accepted fresh readiness/);
  assert.throws(
    () => read(ready, ready, inspected, create),
    /exactly one accepted fresh readiness/
  );
  assert.throws(() => read(ready, inspected, create, create), /exactly one delivered Create/);
  assert.throws(() => read(ready, emptyPoll, create), /accepted storage.inspect result/);
  assert.throws(() => read(ready, create, inspected), /accepted storage.inspect result/);
  console.log(
    'W2 recovery self-check PASS: ordered handoffs, missing recovery, duplicate readiness/Create, empty poll, late inspection'
  );
}

/** Require recovery of a final read and truthful evidence for one lost W2 admission reply. */
async function checkW2FaultPolicy() {
  const realFetch = globalThis.fetch;
  const request = {
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    threadId: 'th_00000000-0000-7000-8000-000000000002',
    requestId: randomUUID(),
    input: 'W2 single-shot admission fixture',
  };
  const ready = { ready: true, freshEmpty: true, predecessorFenced: true, connectionGeneration: 8 };
  let reads = 0;
  let posts = 0;
  let truncateRefusal = false;
  globalThis.fetch = async (url, init) => {
    const operationId = new URL(url).pathname.split('/').at(-1);
    if (operationId === 'nanohost.runtime-target') {
      if (++reads !== 1) return Response.json(ready);
      if (!truncateRefusal) return new Response('temporarily unavailable', { status: 503 });
      const body = new ReadableStream({
        start(stream) {
          stream.error(new TypeError('fixture closed the refusal body'));
        },
      });
      return new Response(body, { status: 403 });
    }
    assert.equal(operationId, 'turn.start');
    assert.equal(init.redirect, 'error');
    assert.deepEqual(JSON.parse(init.body), request);
    posts++;
    throw new TypeError('fixture lost the admitted W2 reply');
  };
  try {
    assert.deepEqual(await operation('nanohost.runtime-target'), ready);
    assert.equal(reads, 2, 'Read the healthy W2 target after the transient failure');
    const resultPath = path.join(evidence, `${calls + 1}-turn.start.json`);
    const code = 'turn_admission_unknown';
    await assert.rejects(operation('turn.start', request, true, { retryCapture: false }), {
      name: 'GoldenObservationUnknown',
      code,
    });
    assert.equal(posts, 1, 'Never repeat W2 after a lost admission reply');
    assert.deepEqual(JSON.parse(await fs.readFile(resultPath, 'utf8')), {
      input: request,
      status: null,
      code,
    });

    reads = 0;
    truncateRefusal = true;
    const refusalPath = path.join(evidence, `${calls + 1}-nanohost.runtime-target.json`);
    await assert.rejects(operation('nanohost.runtime-target'), {
      status: 403,
      code: 'http_refusal_body_unavailable',
      message: /body unavailable/,
    });
    assert.equal(reads, 1, 'A truncated 403 must fail W2 without a second read');
    assert.deepEqual(JSON.parse(await fs.readFile(refusalPath, 'utf8')), {
      input: {},
      status: 403,
      bodyUnavailable: true,
      code: 'http_refusal_body_unavailable',
    });
  } finally {
    globalThis.fetch = realFetch;
  }
  console.log(
    'W2 fault policy self-check PASS: transient final read, lost admission reply, truncated 403 refusal'
  );
}

/** Keep the same-Epoch verdict sensitive to an unjustified release even if the Host still holds bytes. */
function checkReconnectObservation() {
  const storageRef = 'wst_fixture';
  const before = {
    target: {
      identityId: 'host-fixture',
      deploymentId: 'dep_fixture',
      physicalEpoch: 'hepoch_fixture',
      connectionGeneration: 7,
      predecessorFenced: true,
    },
    claims: [
      {
        storageRef,
        state: 'attached',
        generation: 1,
        holder: 'binding',
        claimHolder: 'binding',
        claimId: 'claim',
        sandboxId: 'sandbox',
        originEpoch: 'hepoch_fixture',
        writerGeneration: 1,
        released: 0,
        physicalPredecessor: false,
      },
    ],
    volume: {
      pid: '23',
      invocation: 'invocation',
      storageRef,
      state: 'attached',
      generation: 1,
      attachment: { generation: 1, sandboxId: 'sandbox' },
      volumes: [{ volumeRef: 'volume', initialized: true, directory: '3:19' }],
    },
  };
  const after = structuredClone(before);
  after.target.connectionGeneration++;
  verifyReconnect(storageRef, before, after);
  const crossed = structuredClone(after);
  crossed.target.physicalEpoch = 'hepoch_restarted';
  crossed.claims[0].physicalPredecessor = true;
  assert.throws(() => verifyReconnect(storageRef, before, crossed), {
    code: 'golden_arm_not_run',
    message:
      'same-Epoch reconnect crossed an Epoch (before hepoch_fixture, after hepoch_restarted)',
  });
  for (const [change, reason] of [
    [
      (sample) => {
        sample.claims[0].released = 1;
      },
      /must not release the original claim/,
    ],
    [
      (sample) => {
        sample.claims[0].physicalPredecessor = true;
      },
      /must not prove a physical predecessor/,
    ],
    [
      (sample) => {
        sample.claims[0].claimId = 'replacement';
      },
      /No claim replacement/,
    ],
    [
      (sample) => {
        sample.claims[0].generation++;
        sample.claims[0].writerGeneration++;
        sample.volume.generation++;
        sample.volume.attachment.generation++;
      },
      /No claim replacement or attachment generation advance/,
    ],
    [
      (sample) => {
        sample.volume.volumes[0].directory = '3:20';
      },
      /same service and physical Volume/,
    ],
    [
      (sample) => {
        sample.target.connectionGeneration--;
      },
      /Require a new authenticated connection/,
    ],
  ]) {
    const adverse = structuredClone(after);
    change(adverse);
    assert.throws(() => verifyReconnect(storageRef, before, adverse), reason);
  }
  console.log(
    'Same-Epoch reconnect self-check PASS: crossed Epoch, qualified physical fence, release, replacement, writer generation, Volume swap, missing reconnect'
  );
}

/** Exercise the successor read budget without restarting any process. */
async function checkReconnectReadiness() {
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  const ready = { ready: true, freshEmpty: true, predecessorFenced: true, connectionGeneration: 8 };
  let reads = 0;
  let mode = 'transient';
  let clock = realNow();
  globalThis.fetch = async () => {
    reads++;
    if (mode === 'refused') return Response.json({ code: 'authorization_denied' }, { status: 403 });
    if (mode === 'stale') {
      clock += 120_001;
      return Response.json({ ...ready, connectionGeneration: 7 });
    }
    if (mode === 'persistent' || reads === 1) {
      if (mode === 'persistent') clock += 60_001;
      return Response.json({ code: 'nanohost_transport_storage_unavailable' }, { status: 503 });
    }
    return Response.json(ready);
  };
  Date.now = () => clock;
  try {
    assert.equal((await readiness(7)).connectionGeneration, 8);
    assert.equal(reads, 2, 'Recover from one transient target read');
    mode = 'persistent';
    reads = 0;
    const unknown = { name: 'GoldenObservationUnknown', code: 'nanohost_readiness_unknown' };
    await assert.rejects(readiness(7), unknown);
    assert.equal(reads, 2, 'Do not read again after the absolute deadline');
    mode = 'stale';
    await assert.rejects(readiness(7), unknown);
    mode = 'refused';
    reads = 0;
    await assert.rejects(readiness(7), { status: 403, code: 'authorization_denied' });
    assert.equal(reads, 1, 'Do not retry a product refusal');
  } finally {
    Date.now = realNow;
    globalThis.fetch = realFetch;
  }
  console.log(
    'Same-Epoch readiness self-check PASS: recovered 503, persistent 503 deadline, stale generation, single 403'
  );
}

/** Admit the actual public-record oracle against stable non-product targets. */
async function selfCheck() {
  const realFetch = globalThis.fetch;
  const oldSelector = selector;
  selector = { workspaceId: 'fixture-workspace', threadId: 'fixture-thread' };
  let status = 'completed';
  let text = 'GOLDEN FIRST OK';
  let readinessReads = 0;
  let fileBytes = marker;
  let steered = false;
  let steerCalls = 0;
  let steerFault;
  let readFaults = 0;
  const steerItemId = 'it_00000000-0000-7000-8000-000000000004';
  globalThis.fetch = async (url, init) => {
    const id = new URL(url).pathname.split('/').at(-1);
    const input = JSON.parse(init.body ?? '{}');
    let data;
    if (id === 'nanohost.runtime-target') {
      if (readinessReads++ === 0)
        return Response.json({ code: 'nanohost_runtime_target_not_found' }, { status: 404 });
      return Response.json({ ready: true, freshEmpty: true, predecessorFenced: true });
    }
    if (id === 'turn.start') {
      assert.equal(new Headers(init.headers).get('x-openkit-request-id'), input.requestId);
      data = { id: 'fixture-turn' };
    } else if (id === 'turn.read') {
      assert.deepEqual(input, { ...selector, turnId: 'fixture-turn' });
      if (readFaults > 0) {
        readFaults--;
        return new Response('proxy unavailable', { status: 503 });
      }
      data = { id: 'fixture-turn', status, agentId: 'agent_pi' };
    } else if (id === 'task.steer') {
      steerCalls++;
      assert.equal(status, 'running');
      assert.deepEqual(input, {
        ...selector,
        turnId: 'fixture-turn',
        requestId: new Headers(init.headers).get('x-openkit-request-id'),
        input: steerInput,
      });
      if (steerFault === 'refused')
        return Response.json({ code: 'steer_unsupported' }, { status: 409 });
      if (steerFault === 'lost') throw new TypeError('fixture lost response');
      steered = true;
      status = 'completed';
      if (steerFault === 'truncated') {
        const body = new ReadableStream({
          start(stream) {
            stream.error(new TypeError('fixture lost the HTTP 200 acknowledgement body'));
          },
        });
        return new Response(body, { status: 200 });
      }
      data = {
        ...selector,
        turnId: 'fixture-turn',
        inputItemId: steerItemId,
        delivery: 'accepted',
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
          ...(steered
            ? [{ id: steerItemId, turnId: 'fixture-turn', type: 'user-message', text: steerInput }]
            : []),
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
    text = 'GOLDEN NEXT THREAD OK';
    status = 'running';
    readFaults = 1;
    await turn('next-thread', text, { ...newSteerGate(), requested: true, nativeIntake: true });
    assert.equal(steerCalls, 1, 'Live steer must make exactly one request after a recovered read');
    status = 'failed';
    await assert.rejects(
      turn('next-thread', text, newSteerGate()),
      /ended as failed before live steer/
    );
    assert.equal(steerCalls, 1, 'A failed Turn must not reach live steer');
    status = 'running';
    readFaults = 4;
    const exhausted = newSteerGate();
    await assert.rejects(turn('next-thread', text, exhausted), {
      code: 'turn_observation_unknown',
    });
    assert.equal(readFaults, 1, 'The same read gets at most three attempts');
    assert.deepEqual(exhausted.steer, { status: 'not_run', reason: 'turn_observation_unknown' });
    assert.equal(steerCalls, 1, 'Read exhaustion must not send steer');
    readFaults = 0;
    steerFault = 'refused';
    await assert.rejects(
      turn('next-thread', text, { ...newSteerGate(), requested: true }),
      /HTTP 409 \(steer_unsupported\)/
    );
    assert.equal(steerCalls, 2, 'An unexpected refusal must fail, not retry');
    steerFault = 'lost';
    const lost = { ...newSteerGate(), requested: true };
    await assert.rejects(turn('next-thread', text, lost), { code: 'steer_outcome_unknown' });
    assert.equal(steerCalls, 3, 'An unknown delivery must not resend steer');
    assert.deepEqual(lost.steer, { status: 'unknown', reason: 'steer_outcome_unknown' });

    for (const [fault, outcome] of [
      [undefined, { status: 'accepted' }],
      ['truncated', { status: 'unknown', reason: 'steer_outcome_unknown' }],
      ['refused', { status: 'refused', reason: 'steer_unsupported' }],
    ]) {
      status = 'running';
      steerFault = fault;
      const gate = { ...newSteerGate(), requested: true };
      const before = steerCalls;
      const ack = steerRunningTurn({ ...selector, turnId: 'fixture-turn' }, gate);
      if (outcome.reason) await assert.rejects(ack, { code: outcome.reason });
      else assert.equal(await ack, steerItemId);
      assert.deepEqual(gate.steer, outcome);
      assert.equal(steerCalls, before + 1, 'Every steer acknowledgement case sends one POST');
    }

    // Exercise the actual SSE script against synthetic native tool results, without a product process.
    const gate = newSteerGate();
    const provider = await stub(gate);
    try {
      const tools = ['write', 'read', 'bash', 'mcp__openkit_work__work_artifact_submit'].map(
        (name) => ({
          type: 'function',
          function: {
            name,
            description:
              'Eligible roots: /openkit/sessions/as_00000000-0000-7000-8000-000000000001/outputs.',
          },
        })
      );
      const ask = async (content, messages = content ? [{ role: 'tool', content }] : []) => {
        const response = await realFetch(
          `http://127.0.0.1:${provider.address().port}/v1/chat/completions`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              model: 'fixture',
              tools,
              messages,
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
      phase = 'next-thread';
      gate.promptMarker = 'fixture-next-thread';
      const messages = [{ role: 'user', content: [{ type: 'text', text: gate.promptMarker }] }];
      const held = ask(null, messages);
      await until('fixture inference gate', () => gate.requested, Boolean, 3000);
      assert.equal(gate.nativeIntake, false, 'The held request does not yet contain steer');
      gate.steer = { status: 'accepted' };
      gate.resolve();
      assert.ok((await held).includes('GOLDEN NEXT THREAD OK'));
      await ask(null, [...messages, { role: 'user', content: steerInput }]);
      assert.equal(gate.nativeIntake, true, 'The same prompt history shows the native steer input');
    } finally {
      gate.resolve();
      await new Promise((resolve) => provider.close(resolve));
    }
    await scan(evidence, secrets);
    console.log(
      'Golden path oracle self-check PASS: Turn and Artifact controls, bounded same-Turn reads, single-shot steer outcomes including truncated 200, native intake'
    );
  } finally {
    globalThis.fetch = realFetch;
    selector = oldSelector;
  }
}

const mode = process.argv[2];
if (mode === 'self-check') {
  checkW2Handoffs();
  await checkW2FaultPolicy();
  checkReconnectObservation();
  await checkReconnectReadiness();
  await checkTurnCaptureRetry();
  await checkDownloadRetry();
  await selfCheck();
} else {
  validate();
  if (mode === 'package') await bundle();
  else if (mode === 'run') await run();
  else assert.equal(mode, 'validate', 'Expected validate, package or run');
}
