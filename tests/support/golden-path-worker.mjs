/**
 * What one real Worker gets and does, in the golden path: a repository in its directory, a Skill, one
 * granted network rule, one Vault grant, and a second message that goes on with the first.
 *
 * The model is scripted; everything else is real. Each answer of the script needs the result that the
 * Worker sent before, so a step that did not happen ends the run.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { selectReviewedWriteReadSet } from '../../packages/app-api-schemas/src/config-read-set.ts';

const AGENT = 'agent_pi';
const REPOSITORY = 'https://github.com/octocat/Hello-World';
const REPOSITORY_FILE = 'README';
/** The words that the public repository holds. */
const REPOSITORY_TEXT = 'Hello World!';
const SKILL = 'golden-house-rules';
const SKILL_RULE = 'golden-skill-rule-v1';
const SECRET_NAME = 'GH_TOKEN';
const GRANTED_HOST = 'gitlab.com';
const GRANTED_REPOSITORY = '/gitlab-org/gitlab-test.git';
/** Public repositories. The rule of the Agent grants the first one and nothing else. */
const DESTINATIONS = {
  granted: `https://${GRANTED_HOST}${GRANTED_REPOSITORY}`,
  'other-path': `https://${GRANTED_HOST}/gitlab-org/gitlab-runner.git`,
  'other-host': 'https://codeberg.org/forgejo/forgejo.git',
};
const FIRST_CHANGE = 'golden-worker-first-change';
const SECOND_CHANGE = 'golden-worker-second-change';
/** Words that only the first message says. */
const FIRST_WORDS = 'the lighthouse keeper paints on Tuesday';

export const VAULT_KEY_PATH = '/run/openkit-golden/vault.key';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
/**
 * Whether one public repository answers from where this runs. A refusal needs the words of the rules of
 * the Sandbox. A host with a rule answers a request that the rule does not allow with the header of the
 * policy (`refused-request`). A host without a rule never gets a connection: the Sandbox ends `connect`
 * with EACCES (`refused-connection`), and a network that is down has other codes. Every other end is
 * `failed`, because it says nothing about the rules, and so is each call that ran out of time. `says` keeps the reason of the connection, because the last line of git does not have it.
 */
const REACH = `reach() {
  said=$(GIT_TERMINAL_PROMPT=0 GIT_TRACE_CURL=1 GIT_TRACE_CURL_NO_DATA=1 timeout 60 git ls-remote "$2" HEAD 2>&1)
  code=$?
  if [ $code = 0 ]; then end=answers
  elif [ $code = 124 ]; then end=failed
  elif printf '%s' "$said" | grep -qi 'recv header: x-openshell-policy:'; then end=refused-request
  elif printf '%s' "$said" | grep -qiE 'info: (immediate )?connect .*: permission denied'; then end=refused-connection
  else end=failed; fi
  printf '%s=%s\\n%s-says=%s %s\\n' "$1" $end "$1" $code "$(printf '%s' "$said" | grep -E '^fatal:|Info: connect to ' | sed 's/^.*Info: //' | tail -n 2 | tr '\\n' ' ')"
}`;

/** What the Worker runs in its directory in the first Turn. It never prints the secret. */
const FIRST_COMMAND = [
  `printf 'repository=%s\\n' "$(git rev-parse --is-inside-work-tree)"`,
  `printf 'file=%s\\n' "$(cat ${REPOSITORY_FILE})"`,
  `printf 'secret=%s\\n' "$(printf %s "$${SECRET_NAME}" | sha256sum | cut -d' ' -f1)"`,
  REACH,
  ...Object.entries(DESTINATIONS).map(([name, url]) => `reach ${name} ${url}`),
  `printf '${FIRST_CHANGE}\\n' >> ${REPOSITORY_FILE}`,
].join('\n');
const SECOND_COMMAND = `cat ${REPOSITORY_FILE} && printf '${SECOND_CHANGE}\\n' >> ${REPOSITORY_FILE}`;

const MESSAGES = {
  'worker-first': `Follow the house rules. Remember that ${FIRST_WORDS}. Then change ${REPOSITORY_FILE}.`,
  'worker-second': `Go on with ${REPOSITORY_FILE}. What did I tell you about Tuesday?`,
};
const ANSWERS = {
  'worker-first': 'GOLDEN WORKER FIRST OK',
  'worker-second': 'GOLDEN WORKER SECOND OK',
};

/** The lines `name=value` of one tool result. */
function factsOf(result) {
  const text =
    typeof result.content === 'string'
      ? result.content
      : result.content.map((part) => part.text ?? '').join('');
  return new Map([...text.matchAll(/^([a-z-]+)=(.*)$/gm)].map(([, name, value]) => [name, value]));
}

/** The change is these lines at the end of the file of the repository, and nothing else. */
function checkChange(change, lines) {
  const header = `diff --git a/${REPOSITORY_FILE} b/${REPOSITORY_FILE}\n`;
  assert.ok(change.startsWith(header), 'The change must be in the file of the repository');
  const [about, ...hunks] = change.split(/^@@ .* @@.*\n/m);
  assert.match(
    about.slice(header.length),
    /^index [0-9a-f]+\.\.[0-9a-f]+ 100644\n--- a\/README\n\+\+\+ b\/README\n$/
  );
  assert.deepEqual(
    hunks,
    [[` ${REPOSITORY_TEXT}`, ...lines.map((line) => `+${line}`), ''].join('\n')],
    'Exactly the lines that the Worker added'
  );
}

/** Prepares and proves the work of one Worker with the whole setup of its Agent. */
export function createWorkerProof() {
  const secret = `golden-vault-${randomBytes(24).toString('hex')}`;
  let facts;

  /** The next answer of the scripted model, once the result of the last step is there. */
  function answer(phase, step, { messages }) {
    const conversation = JSON.stringify(messages);
    assert.ok(!conversation.includes(secret), 'The model must never see the secret');
    const result = messages.findLast(({ role }) => role === 'tool');
    if (phase === 'worker-second') {
      assert.ok(
        conversation.includes(FIRST_WORDS) && conversation.includes(ANSWERS['worker-first']),
        'The second message must come with what was said before'
      );
      if (step === 0) return { tool: { name: 'bash', arguments: { command: SECOND_COMMAND } } };
      const seen = JSON.stringify(result.content);
      assert.ok(seen.includes(FIRST_CHANGE), 'The next message works on the changed file');
      return { text: ANSWERS[phase], toolResult: result };
    }
    if (step === 0) {
      const location = conversation.match(
        new RegExp(`<location>([^<]*/${SKILL}/SKILL\\.md)</location>`)
      )?.[1];
      assert.ok(location, 'The Harness must name the Skill of the Agent');
      return { tool: { name: 'read', arguments: { path: location } } };
    }
    if (step === 1) {
      assert.ok(JSON.stringify(result.content).includes(SKILL_RULE), 'The Skill must be readable');
      return { tool: { name: 'bash', arguments: { command: FIRST_COMMAND } }, toolResult: result };
    }
    facts = factsOf(result);
    assert.equal(facts.get('repository'), 'true', 'The Worker must work in the repository');
    assert.equal(facts.get('file'), REPOSITORY_TEXT);
    assert.equal(facts.get('secret'), sha256(secret), 'The Worker must have the granted secret');
    assert.equal(facts.get('granted'), 'answers', `Must answer: ${facts.get('granted-says')}`);
    for (const [name, end] of [
      ['other-path', 'refused-request'],
      ['other-host', 'refused-connection'],
    ])
      assert.equal(
        facts.get(name),
        end,
        `The rules must refuse ${name}: ${facts.get(`${name}-says`)}`
      );
    return { text: ANSWERS[phase], toolResult: result };
  }

  /** Gives the Agent of one Workspace a repository, a Skill, a network rule and a secret. */
  async function setUp({
    agentId = AGENT,
    workspaceId,
    ownerUserId,
    operation,
    ownerCredentials,
    hide,
  }) {
    const asOwner = (id, input, retain = true) => operation(id, input, retain, ownerCredentials);
    const issued = await asOwner(
      'token.create',
      {
        scope: 'server-admin',
        workspaceIds: [],
        ownerUserId,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
      false
    );
    hide(issued.token);
    await asOwner('token.set-delegation', { tokenId: issued.record.tokenId, enabled: true });
    const operator = { authorization: `Bearer ${issued.token}` };

    const { repositorySupply } = await asOwner('workspace.read', { workspaceId });
    assert.equal(repositorySupply?.state, 'empty', 'A new Workspace must have no repository.');
    await asOwner('workspace.repository-supply', {
      workspaceId,
      url: REPOSITORY,
      expectedReadSet: repositorySupply.readSet,
    });
    const catalog = await operation('catalog.read', { workspaceId }, true, operator);
    const skill = `---\nname: ${SKILL}\ndescription: The rules of this house. Read them first.\n---\n${SKILL_RULE}\n`;
    await operation(
      'catalog.skill-import',
      {
        requestId: randomUUID(),
        workspaceId,
        id: SKILL,
        displayName: 'Golden house rules',
        tree: [
          {
            kind: 'file',
            path: 'SKILL.md',
            contentBase64: Buffer.from(skill).toString('base64'),
            executable: false,
          },
        ],
        expectedReadSet: catalog.readSet,
      },
      true,
      operator
    );
    const { referenceId } = await operation(
      'vault.secret-create',
      { workspaceId, secretKind: 'github-token', material: secret },
      false,
      ownerCredentials,
      randomUUID()
    );
    const { grantId } = await operation(
      'vault.grant-create',
      {
        workspaceId,
        referenceId,
        injectionPath: 'runtime-env',
      },
      true,
      ownerCredentials,
      randomUUID()
    );

    // The Agent of this Workspace is bound through Core's Workspace settings, not a file.
    const agents = [
      {
        agentId,
        skills: [{ id: SKILL }],
        credentialBindings: [{ requirementId: 'github-token', vaultGrantId: grantId }],
        sandbox: {
          network: [
            {
              id: 'golden-repository',
              host: GRANTED_HOST,
              port: 443,
              protocol: 'rest',
              rules: [
                { method: 'GET', path: `${GRANTED_REPOSITORY}/info/refs*` },
                { method: 'POST', path: `${GRANTED_REPOSITORY}/git-upload-pack` },
              ],
              purpose: 'Read one public repository.',
              binaries: ['/usr/bin/git'],
            },
          ],
          credentialDeclarations: [
            {
              id: 'github-environment',
              requirementId: 'github-token',
              visibility: 'runtime-env',
              targetEnvVarName: SECRET_NAME,
              purpose: 'Prove that a granted secret arrives.',
              required: true,
            },
          ],
        },
      },
    ];
    const key = {
      scopeKind: 'workspace',
      ownerId: workspaceId,
      kind: 'workspace.settings',
      instanceId: 'default',
    };
    const settings = await asOwner('config.read', { key });
    assert.equal(
      typeof settings.targetGeneration,
      'string',
      'config.read must return targetGeneration for workspace.settings'
    );
    assert.ok(
      settings.targetGeneration.length > 0,
      'workspace.settings targetGeneration must be non-empty'
    );
    const text = JSON.stringify({ ...settings.document, schemaVersion: 2, agents });
    const checked = await asOwner('config.validate', {
      key,
      expectedRevisionId: settings.currentRevisionId,
      text,
      remove: false,
    });
    await asOwner('config.apply', {
      requestId: randomUUID(),
      key,
      expectedReadSet: selectReviewedWriteReadSet(settings.readSet, checked),
      text,
      remove: false,
      reason: 'Golden path binds the Agent of this Workspace',
    });
  }

  /** What Core accepted of the files of one Turn: these lines at the end of one file, nothing else. */
  async function collected({ asOwner, workspaceId, threadId, turnId }, lines) {
    const accepted = [];
    let cursor;
    do {
      const page = await asOwner('audit.workspace-list', {
        workspaceId,
        turnId,
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      // `collectionAudit` writes this summary with each collection. Only a candidate carries files.
      accepted.push(
        ...page.auditEvents.filter(
          ({ action, outcome, summary }) =>
            action === 'files.capture.published' &&
            outcome === 'succeeded' &&
            summary.startsWith('Published the files of a Worker (candidate, ')
        )
      );
      cursor = page.nextCursor;
    } while (cursor);
    assert.equal(accepted.length, 1, 'Core must have accepted the files of the Turn once');

    const { collectionId, patchPayload } = await asOwner('sync.turn-changes', {
      workspaceId,
      threadId,
      turnId,
    });
    assert.equal(
      collectionId,
      accepted[0].resource,
      'The files that Core shows for the Turn must be the files that it accepted'
    );
    assert.ok(patchPayload, 'Core must show the change of the Turn');
    const change = patchPayload.text;
    checkChange(change, lines);

    const { items } = await asOwner('sync.change-set-list', { workspaceId });
    const recorded = items.filter(({ evidenceRefs }) =>
      evidenceRefs.some(({ kind, ref }) => kind === 'workspace-collection' && ref === collectionId)
    );
    assert.equal(recorded.length, 1, 'The accepted files must have one change set');
    const digest = sha256(change);
    assert.equal(
      recorded[0].bundle?.digest,
      `sha256:${digest}`,
      'The change that Core shows must be all that it accepted'
    );
    return { file: REPOSITORY_FILE, lines, digest };
  }

  /** No file below a directory holds the value of the secret. */
  async function assertNoSecretBelow(directory) {
    const value = Buffer.from(secret);
    for (const entry of await fs.readdir(directory, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = path.join(entry.parentPath, entry.name);
      const bytes = await fs.readFile(file).catch((error) => {
        // Core may remove a temporary file meanwhile.
        if (error.code === 'ENOENT') return Buffer.alloc(0);
        throw error;
      });
      assert.ok(!bytes.includes(value), `${path.relative(directory, file)} holds the secret`);
    }
  }

  return {
    secret,
    /** The run needs an answer of this one only. What the Sandbox refuses is proved by the words of the refusal. */
    granted: DESTINATIONS.granted,
    /** The last Worker check of the granted repository, when it ran in `worker-first`. */
    grantedObservation: () =>
      facts ? { status: facts.get('granted'), detail: facts.get('granted-says') ?? '' } : null,
    messageOf: (phase) => MESSAGES[phase],
    answerOf: (phase) => ANSWERS[phase],
    isMine: (phase) => Object.hasOwn(ANSWERS, phase),
    answer,
    setUp,
    /** Proves both Turns from what Core keeps and from the logs of the two processes. */
    async prove({
      data,
      workspaceId,
      threadId,
      turnIds: [first, second],
      logs,
      operation,
      ownerCredentials,
    }) {
      const turnOf = (turnId) => ({
        asOwner: (id, input) => operation(id, input, true, ownerCredentials),
        workspaceId,
        threadId,
        turnId,
      });
      const changes = [
        await collected(turnOf(first), [FIRST_CHANGE]),
        await collected(turnOf(second), [FIRST_CHANGE, SECOND_CHANGE]),
      ];
      await assertNoSecretBelow(data);
      for (const text of logs) assert.ok(!text.includes(secret), 'A log holds the secret');
      return { facts: Object.fromEntries(facts), changes };
    },
  };
}

/** Runs the first command as the Worker does, with a stand-in for Git that ends each call as told. */
async function runFirstCommand(ends) {
  const place = await fs.mkdtemp(path.join(tmpdir(), 'golden-worker-'));
  try {
    const calls = Object.entries(DESTINATIONS).map(
      ([name, url]) => `*' ${url} '*) ${ends[name]} ;;`
    );
    await fs.writeFile(
      path.join(place, 'git'),
      `#!/bin/bash\ncase " $* " in *rev-parse*) echo true ;; ${calls.join(' ')} *) exit 99 ;; esac\n`,
      { mode: 0o700 }
    );
    await fs.writeFile(path.join(place, REPOSITORY_FILE), `${REPOSITORY_TEXT}\n`);
    const said = execFileSync('bash', ['-c', FIRST_COMMAND], {
      cwd: place,
      encoding: 'utf8',
      env: { PATH: `${place}:${process.env.PATH}`, [SECRET_NAME]: ends.secret },
    });
    assert.equal(
      await fs.readFile(path.join(place, REPOSITORY_FILE), 'utf8'),
      `${REPOSITORY_TEXT}\n${FIRST_CHANGE}\n`
    );
    return said;
  } finally {
    await fs.rm(place, { recursive: true, force: true });
  }
}

/** Shows that the proof takes the files that Core accepted once and shows in full, and nothing else. */
async function checkAcceptedFiles(proof, texts) {
  const owner = { cookie: 'session=golden-self-check' };
  const place = { workspaceId: 'golden-workspace', threadId: 'golden-thread' };
  const published = (collectionId, outcome = 'candidate') => ({
    action: 'files.capture.published',
    outcome: 'succeeded',
    resource: collectionId,
    summary: `Published the files of a Worker (${outcome}, sha256:${sha256(collectionId)}).`,
  });
  /** What Core holds of both Turns. A collection without files is in the Audit too, and does not count. */
  const kept = () =>
    Object.fromEntries(
      Object.entries(texts).map(([turnId, text]) => [
        turnId,
        {
          auditPages: [
            [published(`${turnId}-files`)],
            [published(`${turnId}-nothing-new`, 'no_new_head')],
          ],
          shown: { collectionId: `${turnId}-files`, patchPayload: { text } },
          changeSets: [
            {
              evidenceRefs: [{ kind: 'workspace-collection', ref: `${turnId}-files` }],
              bundle: { digest: `sha256:${sha256(text)}` },
            },
          ],
        },
      ])
    );
  const data = await fs.mkdtemp(path.join(tmpdir(), 'golden-worker-data-'));
  const prove = (turns) =>
    proof.prove({
      ...place,
      data,
      turnIds: Object.keys(turns),
      logs: [],
      ownerCredentials: owner,
      operation: async (id, input, _retain, credentials) => {
        assert.equal(credentials, owner, 'Only the owner reads the files');
        assert.equal(input.workspaceId, place.workspaceId);
        if (id === 'sync.change-set-list')
          return { items: Object.values(turns).flatMap(({ changeSets }) => changeSets) };
        const turn = turns[input.turnId];
        if (id === 'sync.turn-changes') return turn.shown;
        assert.equal(id, 'audit.workspace-list');
        const page = Number(input.cursor ?? 0);
        return {
          auditEvents: turn.auditPages[page],
          nextCursor: page + 1 < turn.auditPages.length ? String(page + 1) : null,
        };
      },
    });
  try {
    const { changes } = await prove(kept());
    assert.deepEqual(
      changes.map(({ digest }) => digest),
      Object.values(texts).map(sha256)
    );
    const once = /accepted the files of the Turn once/;
    for (const [name, spoil, reason] of [
      ['two accepted, one change set', (t) => t.auditPages[0].push(published('again')), once],
      ['a second one on a later page', (t) => t.auditPages[1].push(published('again')), once],
      ['nothing accepted', (t) => t.auditPages[0].pop(), once],
      [
        'other files shown',
        (t) => {
          t.shown.collectionId = 'other-files';
          t.changeSets[0].evidenceRefs[0].ref = 'other-files';
        },
        /must be the files that it accepted/,
      ],
      [
        'another digest',
        (t) => {
          t.changeSets[0].bundle.digest = `sha256:${sha256('other')}`;
        },
        /must be all that it accepted/,
      ],
    ])
      for (const turnId of Object.keys(texts)) {
        const turns = kept();
        spoil(turns[turnId]);
        await assert.rejects(prove(turns), reason, `${name} in the ${turnId} Turn must stop`);
      }
  } finally {
    await fs.rm(data, { recursive: true, force: true });
  }
}

/** Shows that the script goes on after each true result, and stops at each result that is not. */
export async function checkWorkerProof() {
  const proof = createWorkerProof();
  const place = `<skill><location>/openkit/skills/${SKILL}/SKILL.md</location></skill>`;
  const said = { role: 'user', content: `${place} ${MESSAGES['worker-first']}` };
  const told = (content) => ({ messages: [said, { role: 'tool', content }] });
  const good = {
    repository: 'true',
    file: REPOSITORY_TEXT,
    secret: sha256(proof.secret),
    granted: 'answers',
    'other-path': 'refused-request',
    'other-host': 'refused-connection',
  };
  const lines = (facts) =>
    Object.entries(facts)
      .map(([name, value]) => `${name}=${value}`)
      .join('\n');

  const first = proof.answer('worker-first', 0, { messages: [said] });
  assert.equal(first.tool.arguments.path, `/openkit/skills/${SKILL}/SKILL.md`);
  assert.equal(proof.answer('worker-first', 1, told(SKILL_RULE)).tool.name, 'bash');
  assert.equal(
    proof.answer('worker-first', 2, told([{ type: 'text', text: lines(good) }])).text,
    ANSWERS['worker-first']
  );
  for (const wrong of [
    { repository: '' },
    { file: '' },
    { secret: sha256('') },
    { granted: 'refused-connection' },
    { 'other-path': 'answers' },
    { 'other-host': 'answers' },
  ])
    assert.throws(
      () => proof.answer('worker-first', 2, told(lines({ ...good, ...wrong }))),
      assert.AssertionError,
      `A wrong result must stop the run: ${Object.keys(wrong)}`
    );
  const noConnection = (reason) =>
    `echo '== Info: connect to 198.18.0.9 port 443 from 0.0.0.0 port 0 failed: ${reason}' >&2; echo 'fatal: Failed to connect' >&2; exit 128`;
  const ends = {
    secret: proof.secret,
    granted: 'exit 0',
    'other-path': `echo '<= Recv header: X-OpenShell-Policy: golden-repository' >&2; echo 'fatal: The requested URL returned error: 403' >&2; exit 128`,
    'other-host': noConnection('Permission denied'),
  };
  const firstEnd = async (wrong) =>
    proof.answer('worker-first', 2, told(await runFirstCommand({ ...ends, ...wrong })));
  assert.equal((await firstEnd({})).text, ANSWERS['worker-first']);
  assert.deepEqual(proof.grantedObservation(), { status: 'answers', detail: '0 ' });
  for (const [wrong, reason] of [
    [{ granted: 'exit 124' }, /Must answer: 124/],
    [{ 'other-path': 'exit 124' }, /must refuse other-path: 124/],
    [{ 'other-host': 'exit 124' }, /must refuse other-host: 124/],
    [{ 'other-host': 'exit 0' }, /must refuse other-host: 0/],
    [
      { 'other-host': ends['other-host'].replace('exit 128', 'exit 124') },
      /must refuse other-host: 124/,
    ],
    [{ 'other-path': ends['other-host'] }, /must refuse other-path: 128/],
    [{ 'other-host': ends['other-path'] }, /must refuse other-host: 128/],
    [
      { 'other-host': noConnection('Connection refused') },
      /must refuse other-host: 128 .*Connection refused/,
    ],
    [
      { 'other-host': `echo 'fatal: Could not resolve host' >&2; exit 128` },
      /must refuse other-host: 128 fatal: Could not resolve host/,
    ],
    [
      { 'other-path': `echo 'fatal: The requested URL returned error: 403' >&2; exit 128` },
      /must refuse other-path: 128/,
    ],
  ])
    await assert.rejects(firstEnd(wrong), reason);

  const change = (...rows) =>
    `diff --git a/README b/README\nindex ${'a'.repeat(40)}..${'b'.repeat(40)} 100644\n--- a/README\n+++ b/README\n@@ -1 +1,2 @@\n${rows.join('\n')}\n`;
  const kept = ` ${REPOSITORY_TEXT}`;
  checkChange(change(kept, `+${FIRST_CHANGE}`), [FIRST_CHANGE]);
  for (const wrong of [
    change(kept),
    change(`-${REPOSITORY_TEXT}`, `+${FIRST_CHANGE}`),
    change(kept, `+${FIRST_CHANGE}`, '+another line'),
    `${change(kept, `+${FIRST_CHANGE}`)}diff --git a/other b/other\n`,
    change(kept, `+${FIRST_CHANGE}`).replaceAll('README', 'OTHER'),
  ])
    assert.throws(() => checkChange(wrong, [FIRST_CHANGE]), assert.AssertionError);

  await checkAcceptedFiles(proof, {
    first: change(kept, `+${FIRST_CHANGE}`),
    second: change(kept, `+${FIRST_CHANGE}`, `+${SECOND_CHANGE}`),
  });

  assert.throws(() => proof.answer('worker-first', 0, { messages: [] }), /name the Skill/);
  assert.throws(() => proof.answer('worker-first', 1, told('no rule')), /Skill must be readable/);
  assert.throws(() => proof.answer('worker-first', 1, told(proof.secret)), /never see the secret/);

  const before = [said, { role: 'assistant', content: ANSWERS['worker-first'] }];
  assert.equal(proof.answer('worker-second', 0, { messages: before }).tool.name, 'bash');
  assert.throws(() => proof.answer('worker-second', 0, { messages: [said] }), /said before/);
  const seen = (content) => ({ messages: [...before, { role: 'tool', content }] });
  assert.equal(proof.answer('worker-second', 1, seen(FIRST_CHANGE)).text, ANSWERS['worker-second']);
  assert.throws(
    () => proof.answer('worker-second', 1, seen(REPOSITORY_TEXT)),
    /works on the changed file/
  );
  console.log(
    'Golden path Worker self-check PASS: Skill, repository, secret, network, change, accepted files, second message, leaks'
  );
}
