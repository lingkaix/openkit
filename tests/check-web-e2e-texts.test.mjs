import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/check-web-e2e-texts.mjs', import.meta.url));
const SPEC = 'apps/web/e2e/pages.spec.ts';

/** Two screens, a shell, a server and the rule that keeps some refusals from people. */
const PRODUCT = {
  'apps/web/src/main.tsx': "import { AppRoutes } from './app/routes';\nAppRoutes();\n",
  'apps/web/src/app/routes.tsx': `import { People, Tools } from '../screens';
export const SURFACE_ELEMENTS = { people: <People />, tools: <Tools /> };
export const AppRoutes = () => <nav>Main menu</nav>;
`,
  'apps/web/src/app/surfaces.ts': `export const SURFACES = [
  { id: 'people', path: '/settings/people' },
  { id: 'tools', path: '/settings/tools' },
];
`,
  'apps/web/src/screens/index.ts':
    "export { People } from './People';\nexport { Tools } from './Tools';\n",
  'apps/web/src/screens/People.tsx': `export const People = ({ count, name }) => (
  <section aria-label={\`Options for \${name}\`}>
    <p>Invite people to this server.</p>
    <p>{count} {count === 1 ? 'person' : 'people'} can&apos;t sign in</p>
  </section>
);
`,
  'apps/web/src/screens/Tools.tsx': 'export const Tools = () => <p>Inspect retained tools.</p>;\n',
  'packages/app-api-schemas/src/operation-failure.ts': `export const projectOperationFailure = ({ code, coreMessage }: { code: string; coreMessage: string }) => ({
  kind: 'refused',
  reason: code === 'name_taken' ? coreMessage : null,
});
`,
  'packages/core-client/src/index.ts': 'export {};\n',
  'packages/knowledge-ui/src/index.ts': 'export {};\n',
  'packages/protocol/src/index.ts': 'export {};\n',
  'apps/nanocore/src/refusals.ts': `export const REFUSALS = {
  name_taken: { status: 409, message: 'This name is taken.' },
  conflict: { status: 409, message: 'Operation conflict.' },
};
export const title = (tool: string) => \`Run the tool \${tool}\`;
`,
};

/** Runs the command on a product and one spec; `body` starts at line 3 of the spec. */
function check(body, product = {}, folder = '.') {
  const parent = mkdtempSync(join(tmpdir(), 'check-web-e2e-texts-'));
  const root = join(parent, folder);
  const spec = `import { expect, test } from '@playwright/test';
test('pages', async ({ page, stack }) => {
${body}
});
`;
  for (const [path, text] of Object.entries({ ...PRODUCT, [SPEC]: spec, ...product })) {
    if (text === null) continue;
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  try {
    const result = spawnSync(process.execPath, [script, '--root', root], { encoding: 'utf8' });
    return { status: result.status, output: result.stdout + result.stderr };
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}

function assertStale(result, line, text, why) {
  assert.equal(result.status, 1, result.output);
  assert.ok(
    result.output.includes(`${SPEC}:${line}: expects ${JSON.stringify(text)}, but ${why}`),
    result.output
  );
  assert.match(result.output, /: 1 expected text\(s\) have no source/);
}

test('a text that the Web replaced is named with its spec and line', () => {
  const body = `  await expect(page.getByText('Main menu')).toBeVisible();
  await expect(page.getByText('Invite people to this server.')).toBeVisible();`;
  assert.equal(check(body).status, 0);
  const People = PRODUCT['apps/web/src/screens/People.tsx'];
  assertStale(
    check(body, {
      'apps/web/src/screens/People.tsx': People.replace('Invite people to', 'Add people to'),
    }),
    4,
    'Invite people to this server.',
    'no source shows it'
  );
});

test('on a screen that the spec has just opened, a text of another screen is no source', () => {
  const open = "  await page.goto(stack.webUrl + '/settings/people');";
  const looks = [
    'expect(page.getByText(/retained tools/)).toBeVisible()',
    "expect(page.locator('body')).toContainText(/retained tools/)",
  ];
  for (const look of looks) {
    const why = '/settings/people does not show it, only another screen does';
    assertStale(check(`${open}\n  await ${look};`), 4, '/retained tools/', why);
    assert.equal(check(`${open.replace('people', 'tools')}\n  await ${look};`).status, 0);
  }
});

test('after a step that can change the screen, the whole Web is a source', () => {
  const look = '  await expect(page.getByText(/retained tools/)).toBeVisible();';
  const click = "page.getByRole('navigation', { name: 'Main menu' }).click()";
  for (const step of [
    `await ${click};`,
    `await expect(async () => { await ${click}; }).toPass();`,
    'await openTools(page);',
    "await page.goto(stack.webUrl + '/w/' + stack.workspaceId);",
  ]) {
    const result = check(
      `  await page.goto(stack.webUrl + '/settings/people');\n  ${step}\n${look}`
    );
    assert.equal(result.status, 0, `${step}\n${result.output}`);
  }
});

test('a refusal of the server catalog is a source only when the Web may show its words', () => {
  const look = (text) =>
    `  await expect(page.getByText('${text}', { exact: true })).toBeVisible();`;
  assert.equal(check(look('This name is taken.')).status, 0);
  assertStale(
    check(look('Operation conflict.')),
    3,
    'Operation conflict.',
    'only the refusal conflict'
  );
});

test('equal local names in two tests do not mix', () => {
  const result = check(`  const note = page.getByText('A retired banner');
  await expect(note).toHaveCount(0);
});
test('tools', async ({ page }) => {
  const note = page.getByText('Main menu');
  await expect(note).toBeVisible();`);
  assert.equal(result.status, 0, result.output);
});

test('only an expectation that a present text can satisfy needs a source', () => {
  const text = "page.getByText('A retired banner')";
  const present = [
    `expect(${text}).toBeVisible()`,
    `expect(${text}).not.toBeHidden()`,
    `expect(${text}).not.toHaveCount(0)`,
    `expect(${text}).not.toHaveAttribute('hidden')`,
    `expect.poll(() => ${text}.count()).toBe(1)`,
    "expect(page.locator('body')).toContainText('A retired banner')",
  ];
  const absent = [
    `expect(${text}).not.toBeVisible()`,
    `expect(${text}).toBeHidden()`,
    `expect(${text}).toHaveCount(0)`,
    `expect.poll(() => ${text}.count()).toBe(0)`,
    `${text}.waitFor({ state: 'hidden' })`,
    "expect(page.locator('body')).not.toContainText('A retired banner')",
  ];
  const menu = "  await expect(page.getByText('Main menu')).toBeVisible();\n";
  const all = check(menu + present.map((line) => `  await ${line};`).join('\n'));
  for (const index of present.keys())
    assert.ok(all.output.includes(`${SPEC}:${index + 4}:`), `${present[index]}\n${all.output}`);
  const none = check(menu + absent.map((line) => `  await ${line};`).join('\n'));
  assert.equal(none.status, 0, none.output);
});

test('the folder of the checkout does not decide which files are tests', () => {
  const body = "  await expect(page.getByText('Inspect retained tools.')).toBeVisible();";
  const result = check(body, {}, 'test/openkit');
  assert.equal(result.status, 0, result.output);
});

test('composed texts, data of the spec and absent texts need no exception', () => {
  const result = check(`  const person = 'Avery Stone';
  await stack.invite({ name: person, tool: 'echo' });
  await expect(page.getByRole('region', { name: 'Options for Avery Stone', exact: true })).toBeVisible();
  await expect(page.getByText("2 people can't sign in")).toBeVisible();
  await expect(page.getByText(/1 person can't sign/)).toBeVisible();
  await expect(page.getByText('Run the tool echo')).toBeVisible();
  await expect(page.getByText('Avery Stone')).toBeVisible();
  await expect(page.getByText('A retired banner')).toHaveCount(0);
  await expect(page.getByText('A retired note')).not.toBeVisible();`);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /5 expected texts have a source/);
});

test('a composed text is stale when its fixed words or its value have no source', () => {
  const look = (name) =>
    `  await expect(page.getByRole('region', { name: '${name}' })).toBeVisible();`;
  assertStale(check(look('Settings for 2')), 3, 'Settings for 2', 'no source shows it');
  assertStale(check(look('Options for Avery')), 3, 'Options for Avery', 'no source shows it');
});

test('a constant that only expectations use is an expected text and not data', () => {
  assertStale(
    check(`  const BANNER = 'A retired banner';
  await expect(page.getByText(BANNER)).toBeVisible();`),
    3,
    'A retired banner',
    'no source shows it'
  );
});

test('the check fails when it cannot read the specs, the routes or the refusal rule', () => {
  const look = "  await expect(page.getByText('Main menu')).toBeVisible();";
  for (const [body, product, reason] of [
    ['', {}, /expects no text/],
    [
      look,
      { 'apps/web/src/app/routes.tsx': 'export const AppRoutes = () => null;\n' },
      /no screen/,
    ],
    [look, { 'packages/app-api-schemas/src/operation-failure.ts': null }, /operation-failure/],
  ]) {
    const result = check(body, product);
    assert.equal(result.status, 1);
    assert.match(result.output, reason);
  }
});
