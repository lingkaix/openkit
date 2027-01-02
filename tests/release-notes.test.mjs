import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createReleaseNotes } from '../scripts/release-notes.mjs';

const script = join(process.cwd(), 'scripts', 'release-notes.mjs');
const tag = 'v0.0.0-scratch.1';

/**
 * Runs the release-notes CLI.
 *
 * @param {string[]} args CLI arguments after the script path.
 * @returns {import('node:child_process').SpawnSyncReturns<string>} CLI result.
 */
function runNotes(args) {
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
}

/**
 * Writes one tag notes input.
 *
 * @param {string} repoRoot Fixture root.
 * @param {string} body Markdown body.
 */
function writeInput(repoRoot, body) {
  const directory = join(repoRoot, 'release-notes');
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `${tag}.md`), body);
}

/** @returns {string} Empty fixture root. */
function fixtureRoot() {
  return mkdtempSync(join(tmpdir(), 'openkit-release-notes-'));
}

const validInput = `## Changes since the previous candidate

Shipped the notes fix.

## Known issues

R001 remains open.
`;

test('release notes check fails on a missing file, a bad heading, an empty section, and a duplicate heading', () => {
  const missingRoot = fixtureRoot();
  const missing = runNotes(['--check', '--repo-root', missingRoot, '--tag', tag]);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /Release notes input is missing/);

  const missingHeadingRoot = fixtureRoot();
  writeInput(
    missingHeadingRoot,
    `## Changes since the previous candidate

Shipped the notes fix.
`
  );
  const missingHeading = runNotes(['--check', '--repo-root', missingHeadingRoot, '--tag', tag]);
  assert.notEqual(missingHeading.status, 0);
  assert.match(missingHeading.stderr, /missing the heading "Known issues"/);

  const extraRoot = fixtureRoot();
  writeInput(
    extraRoot,
    `${validInput}
## Other

More.
`
  );
  const extra = runNotes(['--check', '--repo-root', extraRoot, '--tag', tag]);
  assert.notEqual(extra.status, 0);
  assert.match(extra.stderr, /extra level-2 heading: Other/);

  const emptyRoot = fixtureRoot();
  writeInput(
    emptyRoot,
    `## Changes since the previous candidate

## Known issues

R001 remains open.
`
  );
  const empty = runNotes(['--check', '--repo-root', emptyRoot, '--tag', tag]);
  assert.notEqual(empty.status, 0);
  assert.match(empty.stderr, /section "Changes since the previous candidate" is empty/);

  const duplicateRoot = fixtureRoot();
  writeInput(
    duplicateRoot,
    `## Changes since the previous candidate

Shipped the notes fix.

## Known issues

R001 remains open.

## Known issues

Repeated.
`
  );
  const duplicate = runNotes(['--check', '--repo-root', duplicateRoot, '--tag', tag]);
  assert.notEqual(duplicate.status, 0);
  assert.match(duplicate.stderr, /repeats the heading "Known issues"/);
});

test('release notes check passes on a valid file', () => {
  const repoRoot = fixtureRoot();
  writeInput(repoRoot, validInput);
  const result = runNotes(['--check', '--repo-root', repoRoot, '--tag', tag]);
  assert.equal(result.status, 0, result.stderr);
});

test('release notes generation dates the prerelease gates and includes the committed sections', () => {
  const repoRoot = fixtureRoot();
  writeInput(repoRoot, validInput);
  const records = join(repoRoot, 'release-records');
  mkdirSync(records);
  writeFileSync(
    join(records, 'app.md'),
    `### app

- Image: \`ghcr.io/example/openkit-app\`
- Digest: \`sha256:${'a'.repeat(64)}\`
- Platform manifest \`linux/amd64\`: \`sha256:${'b'.repeat(64)}\`
- Platform manifest \`linux/arm64\`: \`sha256:${'c'.repeat(64)}\`
- Reused immutable release identity: \`false\`
- Tags:
  - \`ghcr.io/example/openkit-app:${tag}\`
`
  );
  writeFileSync(
    join(records, 'app.json'),
    `${JSON.stringify(
      {
        id: 'app',
        digest: `sha256:${'a'.repeat(64)}`,
        platforms: [
          { platform: 'linux/amd64', digest: `sha256:${'b'.repeat(64)}` },
          { platform: 'linux/arm64', digest: `sha256:${'c'.repeat(64)}` },
        ],
      },
      null,
      2
    )}\n`
  );
  const output = join(repoRoot, 'release-notes.md');
  const result = runNotes([
    '--repo-root',
    repoRoot,
    '--tag',
    tag,
    '--records',
    records,
    '--checksum',
    'abc123',
    '--visibility',
    'public',
    '--sha',
    'd'.repeat(40),
    '--run-url',
    'https://github.com/example/openkit/actions/runs/1',
    '--output',
    output,
  ]);
  assert.equal(result.status, 0, result.stderr);
  const notes = readFileSync(output, 'utf8');
  assert.ok(
    notes.includes(
      '## Manual Gates\n\n- L4 Web e2e was not required by the automatic tag gate. This prerelease publication makes no claim that the L6 catalog stories passed. A stable release that promotes these bytes records their verdicts in its release record.\n'
    )
  );
  assert.ok(
    notes.includes(
      '## Prerelease Readiness at Publication\n\n- At publication of this prerelease, the linux/amd64 and linux/arm64 NanoHost archives were installable and the exact-product Worker readiness gate (R001) was open. A stable release that promotes these bytes records its closure in its release record.\n'
    )
  );
  assert.match(notes, /Shipped the notes fix\./);
  assert.match(notes, /R001 remains open\./);
  assert.match(notes, new RegExp(`sha256:${'b'.repeat(64)}`));
  assert.match(notes, new RegExp(`sha256:${'c'.repeat(64)}`));
});

test('notes alone make no claim that stable Worker readiness is closed', (t) => {
  const repoRoot = fixtureRoot();
  const stable = 'v0.2.0';
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));
  mkdirSync(join(repoRoot, 'release-notes'));
  writeFileSync(
    join(repoRoot, 'release-notes', `${stable}.md`),
    `## Changes since the previous candidate\n\nShipped the notes fix.\n\n## Upgrade\n\nFresh install release.\n\n## Known issues\n\nR001 remains open.\n`
  );
  const recordsDir = writeRecords(repoRoot, 'false');
  const notes = createReleaseNotes({
    repoRoot,
    recordsDir,
    tag: stable,
    checksum: 'a'.repeat(64),
    visibility: 'public',
    sha: 'd'.repeat(40),
    runUrl: 'https://github.com/example/openkit/actions/runs/1',
  });
  assert.match(notes, /requires exact-product Worker readiness evidence \(R001\)/u);
  assert.doesNotMatch(notes, /R001.*\bclosed\b/u);
});

/**
 * Writes one image record whose markdown reuse line is the only varying field.
 *
 * @param {string} repoRoot Fixture root.
 * @param {string} reused `true` or `false`.
 * @returns {string} Record directory.
 */
function writeRecords(repoRoot, reused) {
  const records = join(repoRoot, 'release-records');
  mkdirSync(records, { recursive: true });
  writeFileSync(
    join(records, 'app.md'),
    `### app

- Image: \`ghcr.io/example/openkit-app\`
- Digest: \`sha256:${'a'.repeat(64)}\`
- Platform manifest \`linux/amd64\`: \`sha256:${'b'.repeat(64)}\`
- Platform manifest \`linux/arm64\`: \`sha256:${'c'.repeat(64)}\`
- Reused immutable release identity: \`${reused}\`
- Tags:
  - \`ghcr.io/example/openkit-app:${tag}\`
`
  );
  writeFileSync(
    join(records, 'app.json'),
    `${JSON.stringify(
      {
        digest: `sha256:${'a'.repeat(64)}`,
        id: 'app',
        platforms: [
          { digest: `sha256:${'b'.repeat(64)}`, platform: 'linux/amd64' },
          { digest: `sha256:${'c'.repeat(64)}`, platform: 'linux/arm64' },
        ],
      },
      null,
      2
    )}\n`
  );
  return records;
}

/**
 * Generates notes for one reuse disposition.
 *
 * @param {string} reused `true` or `false`.
 * @returns {string} Generated notes.
 */
function generateNotes(reused) {
  const repoRoot = fixtureRoot();
  writeInput(repoRoot, validInput);
  const records = writeRecords(repoRoot, reused);
  const output = join(repoRoot, 'release-notes.md');
  const result = runNotes([
    '--checksum',
    'abc123',
    '--output',
    output,
    '--records',
    records,
    '--repo-root',
    repoRoot,
    '--run-url',
    'https://github.com/example/openkit/actions/runs/1',
    '--sha',
    'd'.repeat(40),
    '--tag',
    tag,
    '--visibility',
    'public',
  ]);
  assert.equal(result.status, 0, result.stderr);
  return readFileSync(output, 'utf8');
}

test('release notes for an initial publication and a same-tag reuse are equal', () => {
  assert.equal(generateNotes('false'), generateNotes('true'));
});

test('release notes check rejects a hidden or non-exact heading', () => {
  const cases = [
    [`${validInput}\n##\tOther\n`, /extra level-2 heading: Other/],
    [`${validInput}\n ## Other\n`, /extra level-2 heading: Other/],
    [`${validInput}\n##\n`, /empty level-2 heading/],
    [
      `## Changes since the previous candidate

Shipped the notes fix.

\`\`\`
## Known issues

R001 remains open.
`,
      /fence opener/,
    ],
    [`${validInput}========\n`, /setext heading underline/],
  ];
  for (const [body, pattern] of cases) {
    const repoRoot = fixtureRoot();
    writeInput(repoRoot, body);
    const result = runNotes(['--check', '--repo-root', repoRoot, '--tag', tag]);
    assert.notEqual(result.status, 0, body);
    assert.match(result.stderr, pattern, result.stderr);
  }

  const allowed = fixtureRoot();
  writeInput(
    allowed,
    `## Changes since the previous candidate

Shipped the notes fix.

### Detail

## Known issues

R001 remains open.
`
  );
  const level3 = runNotes(['--check', '--repo-root', allowed, '--tag', tag]);
  assert.equal(level3.status, 0, level3.stderr);
});

test('release notes check rejects trailing space or tab on a required heading', () => {
  const heading = '## Known issues';
  const bodies = [
    `## Changes since the previous candidate\n\nShipped the notes fix.\n\n${heading}  \n\nR001 remains open.\n`,
    `## Changes since the previous candidate\n\nShipped the notes fix.\n\n${heading}\t\n\nR001 remains open.\n`,
  ];
  for (const body of bodies) {
    const repoRoot = fixtureRoot();
    writeInput(repoRoot, body);
    const result = runNotes(['--check', '--repo-root', repoRoot, '--tag', tag]);
    assert.notEqual(result.status, 0, JSON.stringify(body));
    assert.match(result.stderr, /extra level-2 heading: Known issues/);
  }
});

test('release notes compare mode accepts one matching body and rejects a different body', () => {
  const repoRoot = fixtureRoot();
  writeInput(repoRoot, validInput);
  const records = writeRecords(repoRoot, 'false');
  const output = join(repoRoot, 'release-notes.md');
  const generated = runNotes([
    '--checksum',
    'abc123',
    '--output',
    output,
    '--records',
    records,
    '--repo-root',
    repoRoot,
    '--run-url',
    'https://github.com/example/openkit/actions/runs/1',
    '--sha',
    'd'.repeat(40),
    '--tag',
    tag,
    '--visibility',
    'public',
  ]);
  assert.equal(generated.status, 0, generated.stderr);
  const notes = readFileSync(output, 'utf8');
  const body = join(repoRoot, 'release-body.md');
  writeFileSync(body, `${notes}\n`);
  const args = [
    '--checksum',
    'abc123',
    '--compare-body',
    body,
    '--records',
    records,
    '--repo-root',
    repoRoot,
    '--run-url',
    'https://github.com/example/openkit/actions/runs/1',
    '--sha',
    'd'.repeat(40),
    '--tag',
    tag,
    '--visibility',
    'public',
  ];
  const match = runNotes(args);
  assert.equal(match.status, 0, match.stderr);
  writeFileSync(body, `${notes}\nchanged\n`);
  const differ = runNotes(args);
  assert.notEqual(differ.status, 0);
  assert.match(differ.stderr, /GitHub Release notes differ from the generated notes/);
});

test('publisher and verifier annotate their own records and render the same notes', () => {
  const disclosure =
    '- OpenShell Gateway 0.1.10 is an opaque vendor component: CycloneDX composition is unknown; vulnerability lookup is component-version-only. Its transitive coverage grants no completeness, clearance or purge authority. Upstream SBOM/provenance: https://github.com/lingkaix/openkit/issues/719.';
  const annotate = (records) =>
    spawnSync(
      process.execPath,
      [join(process.cwd(), 'scripts', 'release-record.mjs'), '--annotate-records', records],
      { encoding: 'utf8' }
    );
  const render = (repoRoot, records, ...args) =>
    runNotes([
      ...['--checksum', 'abc123', '--records', records, '--repo-root', repoRoot],
      ...['--run-url', 'https://github.com/example/openkit/actions/runs/1'],
      ...['--sha', 'd'.repeat(40), '--tag', tag, '--visibility', 'public', ...args],
    ]);
  // Publish job: annotate its downloaded image records, then render.
  const publisher = fixtureRoot();
  writeInput(publisher, validInput);
  const publishedRecords = writeRecords(publisher, 'false');
  assert.equal(annotate(publishedRecords).status, 0);
  const body = join(publisher, 'release-notes.md');
  const published = render(publisher, publishedRecords, '--output', body);
  assert.equal(published.status, 0, published.stderr);
  assert.equal(readFileSync(body, 'utf8').split(disclosure).length, 2, 'published exactly once');

  // Verify job: a fresh download of the same records, annotated the same way, compares equal.
  const verifier = fixtureRoot();
  writeInput(verifier, validInput);
  const verifiedRecords = writeRecords(verifier, 'false');
  assert.equal(annotate(verifiedRecords).status, 0);
  const compared = render(verifier, verifiedRecords, '--compare-body', body);
  assert.equal(compared.status, 0, compared.stderr);

  // A second annotation of the same records refuses instead of publishing the line twice.
  const twice = annotate(verifiedRecords);
  assert.equal(twice.status, 1);
  assert.match(twice.stderr, /^Release records are already annotated\.$/mu);
});

const validThreeSectionInput = `## Changes since the previous candidate

Shipped the notes fix.

## Upgrade

Fresh install release with NanoHost binary replacement.

## Known issues

R001 remains open.
`;

test('release notes check selects three ordered sections from v0.2.0-rc.13 on and preserves historic two-section tags', (t) => {
  for (const historicTag of ['v0.0.0-scratch.1', 'v0.1.0-rc.11', 'v0.2.0-rc.9', 'v0.2.0-rc.12']) {
    const dir = fixtureRoot();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, 'release-notes'), { recursive: true });
    writeFileSync(join(dir, 'release-notes', `${historicTag}.md`), validInput);
    const twoSection = runNotes(['--check', '--repo-root', dir, '--tag', historicTag]);
    assert.equal(twoSection.status, 0, `${historicTag}: ${twoSection.stderr}`);

    writeFileSync(join(dir, 'release-notes', `${historicTag}.md`), validThreeSectionInput);
    const threeSection = runNotes(['--check', '--repo-root', dir, '--tag', historicTag]);
    assert.notEqual(threeSection.status, 0, historicTag);
    assert.match(threeSection.stderr, /extra level-2 heading: Upgrade/);
  }

  for (const newTag of ['v0.2.0-rc.13', 'v0.2.0', 'v0.2.1', 'v1.0.0-rc.1']) {
    const dir = fixtureRoot();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, 'release-notes'), { recursive: true });
    writeFileSync(join(dir, 'release-notes', `${newTag}.md`), validThreeSectionInput);
    const valid = runNotes(['--check', '--repo-root', dir, '--tag', newTag]);
    assert.equal(valid.status, 0, `${newTag}: ${valid.stderr}`);

    const recordsDir = writeRecords(dir, 'false');
    const rendered = createReleaseNotes({
      repoRoot: dir,
      recordsDir,
      tag: newTag,
      checksum: 'a'.repeat(64),
      visibility: 'public',
      sha: 'd'.repeat(40),
      runUrl: 'https://github.com/example/openkit/actions/runs/1',
    });
    assert.match(
      rendered,
      /## Upgrade\n\nFresh install release with NanoHost binary replacement\./
    );

    writeFileSync(join(dir, 'release-notes', `${newTag}.md`), validInput);
    const missingUpgrade = runNotes(['--check', '--repo-root', dir, '--tag', newTag]);
    assert.notEqual(missingUpgrade.status, 0, newTag);
    assert.match(missingUpgrade.stderr, /missing the heading "Upgrade"/);
  }
});

test('release notes check refuses empty or out-of-order Upgrade sections and unresolved draft markers', (t) => {
  const dir = fixtureRoot();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const targetTag = 'v0.2.0-rc.13';
  mkdirSync(join(dir, 'release-notes'), { recursive: true });

  writeFileSync(
    join(dir, 'release-notes', `${targetTag}.md`),
    `## Changes since the previous candidate

Shipped the notes fix.

## Upgrade

## Known issues

R001 remains open.
`
  );
  const emptyUpgrade = runNotes(['--check', '--repo-root', dir, '--tag', targetTag]);
  assert.notEqual(emptyUpgrade.status, 0);
  assert.match(emptyUpgrade.stderr, /section "Upgrade" is empty/);

  writeFileSync(
    join(dir, 'release-notes', `${targetTag}.md`),
    `## Changes since the previous candidate

Shipped the notes fix.

## Known issues

R001 remains open.

## Upgrade

Fresh install release.
`
  );
  const outOfOrder = runNotes(['--check', '--repo-root', dir, '--tag', targetTag]);
  assert.notEqual(outOfOrder.status, 0);
  assert.match(outOfOrder.stderr, /headings are out of order/);

  writeFileSync(
    join(dir, 'release-notes', `${targetTag}.md`),
    validThreeSectionInput.replace(
      'Fresh install release with NanoHost binary replacement.',
      '[DRAFT: confirm operator upgrade steps before wave]'
    )
  );
  const draftMarkerNew = runNotes(['--check', '--repo-root', dir, '--tag', targetTag]);
  assert.notEqual(draftMarkerNew.status, 0);
  assert.match(draftMarkerNew.stderr, /\[DRAFT:/);

  writeFileSync(
    join(dir, 'release-notes', 'v0.2.0-rc.12.md'),
    validInput.replace('Shipped the notes fix.', '[DRAFT: review change bullet]')
  );
  const draftMarkerHistoric = runNotes(['--check', '--repo-root', dir, '--tag', 'v0.2.0-rc.12']);
  assert.notEqual(draftMarkerHistoric.status, 0);
  assert.match(draftMarkerHistoric.stderr, /\[DRAFT:/);

  const draftJson = join(dir, 'draft.json');
  const draftOut = join(dir, 'draft.md');
  writeFileSync(
    draftJson,
    JSON.stringify({
      changes: ['Accepted change.'],
      upgrade: ['Fresh install release.'],
      knownIssues: ['R001 remains open.'],
    })
  );
  const recordDraft = spawnSync(
    process.execPath,
    [
      join(process.cwd(), 'scripts', 'release-record.mjs'),
      '--tag',
      targetTag,
      '--draft-input',
      draftJson,
      '--output',
      draftOut,
    ],
    { encoding: 'utf8' }
  );
  assert.equal(recordDraft.status, 0, recordDraft.stderr);
  assert.match(readFileSync(draftOut, 'utf8'), /## Upgrade\n\n- Fresh install release\./);
});
