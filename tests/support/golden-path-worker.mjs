/**
 * What one real Worker gets and does, in the golden path: a repository in its directory, a Skill, one
 * granted network rule, one Vault grant, and a second message that goes on with the first.
 *
 * The model is scripted; everything else is real. Each answer of the script needs the result that the
 * Worker sent before, so a step that did not happen ends the run.
 */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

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
/** Whether one public repository answers from where this runs. */
const reach = ([name, url]) =>
  `printf '${name}=%s\\n' "$(GIT_TERMINAL_PROMPT=0 timeout 60 git ls-remote ${url} HEAD > /dev/null 2>&1 && echo answers || echo refused)"`;

/** What the Worker runs in its directory in the first Turn. It never prints the secret. */
const FIRST_COMMAND = [
  `printf 'repository=%s\\n' "$(git rev-parse --is-inside-work-tree)"`,
  `printf 'file=%s\\n' "$(cat ${REPOSITORY_FILE})"`,
  `printf 'secret=%s\\n' "$(printf %s "$${SECRET_NAME}" | sha256sum | cut -d' ' -f1)"`,
  ...Object.entries(DESTINATIONS).map(reach),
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
    assert.equal(facts.get('granted'), 'answers', 'The granted destination must answer');
    for (const name of ['other-path', 'other-host'])
      assert.equal(facts.get(name), 'refused', `${name} must be refused`);
    return { text: ANSWERS[phase], toolResult: result };
  }

  /** Gives the Agent of one Workspace a repository, a Skill, a network rule and a secret. */
  async function setUp({
    data,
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

    await asOwner('workspace.repository-supply', {
      workspaceId,
      url: REPOSITORY,
      expectedRevision: null,
    });
    const { revision } = await operation('catalog.read', { workspaceId }, true, operator);
    const skill = `---\nname: ${SKILL}\ndescription: The rules of this house. Read them first.\n---\n${SKILL_RULE}\n`;
    await operation(
      'catalog.skill-import',
      {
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
        expectedRevision: revision,
      },
      true,
      operator
    );
    const { referenceId } = await asOwner(
      'vault.secret-create',
      { workspaceId, secretKind: 'github-token', material: secret },
      false
    );
    const { grantId } = await asOwner('vault.grant-create', {
      workspaceId,
      referenceId,
      injectionPath: 'runtime-env',
    });

    const file = path.join(data, 'workspaces', workspaceId, 'config/workspace.jsonc');
    const config = JSON.parse(await fs.readFile(file, 'utf8'));
    config.workspace.agents = [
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
    await fs.writeFile(file, JSON.stringify(config));
    await asOwner('runtime.reload', {});
  }

  /** What Core collected of the files of one Turn: one changed file, with exactly these lines. */
  async function collected({ data, workspaceId, turnId }, lines) {
    const root = path.join(data, 'workspaces', workspaceId, 'evidence/backend/workspace-capture');
    const found = [];
    for (const name of await fs.readdir(root)) {
      const { identity } = JSON.parse(
        await fs.readFile(path.join(root, name, 'collection.json'), 'utf8')
      );
      if (identity.turnId !== turnId) continue;
      const change = await fs.readFile(path.join(root, name, 'complete'), 'utf8');
      if (change.includes(lines.at(-1))) found.push(change);
    }
    assert.equal(found.length, 1, 'Core must hold the files of the Turn once');
    assert.deepEqual(
      [...found[0].matchAll(/^diff --git (.*)$/gm)].map(([, names]) => names),
      [`a/${REPOSITORY_FILE} b/${REPOSITORY_FILE}`],
      'Exactly the file that the Worker changed'
    );
    assert.deepEqual(
      [...found[0].matchAll(/^\+(?!\+\+)(golden-.*)$/gm)].map(([, line]) => line),
      lines
    );
    return { file: REPOSITORY_FILE, lines, digest: sha256(found[0]) };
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
    /** All of them answer outside a Sandbox, so a refusal inside one comes from the rules. */
    destinations: Object.values(DESTINATIONS),
    messageOf: (phase) => MESSAGES[phase],
    answerOf: (phase) => ANSWERS[phase],
    isMine: (phase) => Object.hasOwn(ANSWERS, phase),
    answer,
    setUp,
    /** Proves both Turns from what Core keeps and from the logs of the two processes. */
    async prove({ data, workspaceId, turnIds: [first, second], logs }) {
      const changes = [
        await collected({ data, workspaceId, turnId: first }, [FIRST_CHANGE]),
        await collected({ data, workspaceId, turnId: second }, [FIRST_CHANGE, SECOND_CHANGE]),
      ];
      await assertNoSecretBelow(data);
      for (const text of logs) assert.ok(!text.includes(secret), 'A log holds the secret');
      return { facts: Object.fromEntries(facts), changes };
    },
  };
}

/** Shows that the script goes on after each true result, and stops at each result that is not. */
export function checkWorkerProof() {
  const proof = createWorkerProof();
  const place = `<skill><location>/openkit/skills/${SKILL}/SKILL.md</location></skill>`;
  const said = { role: 'user', content: `${place} ${MESSAGES['worker-first']}` };
  const told = (content) => ({ messages: [said, { role: 'tool', content }] });
  const good = {
    repository: 'true',
    file: REPOSITORY_TEXT,
    secret: sha256(proof.secret),
    granted: 'answers',
    'other-path': 'refused',
    'other-host': 'refused',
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
    { granted: 'refused' },
    { 'other-path': 'answers' },
    { 'other-host': 'answers' },
  ])
    assert.throws(
      () => proof.answer('worker-first', 2, told(lines({ ...good, ...wrong }))),
      assert.AssertionError,
      `A wrong result must stop the run: ${Object.keys(wrong)}`
    );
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
    'Golden path Worker self-check PASS: Skill, repository, secret, network, second message, leaks'
  );
}
