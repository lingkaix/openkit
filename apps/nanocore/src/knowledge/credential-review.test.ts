import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, expect, it } from 'vitest';

const sourcePath = fileURLToPath(new URL('./credential-review.ts', import.meta.url));
const packageRoot = resolve(dirname(sourcePath), '../..');
const temps: string[] = [];
afterEach(() => {
  for (const root of temps.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** The specifier compiled next to dist/knowledge, never a repo-root scripts path. */
function packagedSpecifier(source: string): string {
  const specifiers = [...source.matchAll(/['"]([^'"]*credential-patterns\.mjs)['"]/g)].map(
    (match) => match[1]!
  );
  expect(specifiers).toEqual(['./credential-patterns.mjs']);
  return specifiers[0]!;
}

it('loads credential forms from the packaged nanocore tree', async () => {
  const specifier = packagedSpecifier(readFileSync(sourcePath, 'utf8'));
  const ownerInPackage = resolve(dirname(sourcePath), specifier);
  expect(ownerInPackage.startsWith(`${packageRoot}/`)).toBe(true);
  const pkgJson = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as {
    readonly scripts?: Readonly<Record<string, string>>;
  };
  expect(pkgJson.scripts?.['build:compiled']).toContain(
    'cp src/knowledge/credential-patterns.mjs dist/knowledge/credential-patterns.mjs'
  );
  const owner = await import(pathToFileURL(ownerInPackage).href);
  const script = await import(
    pathToFileURL(resolve(packageRoot, '../../scripts/credential-patterns.mjs')).href
  );
  expect(script.findCredentialForms).toBe(owner.findCredentialForms);
  expect(script.CREDENTIAL_PATTERN).toBe(owner.CREDENTIAL_PATTERN);

  const builtReview = join(packageRoot, 'dist', 'knowledge', 'credential-review.js');
  const builtPatterns = resolve(dirname(builtReview), specifier);
  const app = mkdtempSync(join(tmpdir(), 'nanocore-packaged-'));
  temps.push(app);
  const importer = join(app, 'dist', 'knowledge', 'load-forms.mjs');
  const deployedOwner = resolve(dirname(importer), specifier);
  expect(deployedOwner.startsWith(`${app}/`)).toBe(true);
  mkdirSync(dirname(deployedOwner), { recursive: true });
  const packagedSource = existsSync(builtPatterns) ? builtPatterns : ownerInPackage;
  writeFileSync(deployedOwner, readFileSync(packagedSource));
  const checks = [
    `import { findCredentialForms } from ${JSON.stringify(specifier)};`,
    'const token = process.argv[2];',
    'const found = findCredentialForms(token);',
    "if (found.length !== 1 || found[0].pattern !== 'tokenPrefix') process.exit(2);",
    'if (JSON.stringify(found).includes(token)) process.exit(3);',
  ];
  if (existsSync(builtReview)) {
    expect(existsSync(builtPatterns)).toBe(true);
    const deployedReview = join(app, 'dist', 'knowledge', 'credential-review.js');
    writeFileSync(deployedReview, readFileSync(builtReview));
    checks.unshift("import { pageBytesContainCredentialPattern } from './credential-review.js';");
    checks.push(
      'if (!pageBytesContainCredentialPattern(token)) process.exit(4);',
      "if (pageBytesContainCredentialPattern('ordinary prose')) process.exit(5);"
    );
  }
  writeFileSync(importer, checks.join('\n'));
  const token = `${'okt_'}${'d'.repeat(12)}`;
  const run = spawnSync(process.execPath, [importer, token], { encoding: 'utf8' });
  expect(run.status).toBe(0);
});
