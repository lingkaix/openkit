import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createReleaseNotes, parseReleaseNotesInput } from '../scripts/release-notes.mjs';
import { promotionAssets } from '../scripts/release-promotion.mjs';
import {
  compactReleaseRecord,
  createReleaseManifest,
  createReleaseRecord,
  draftReleaseNotes,
  validateReleaseManifest,
} from '../scripts/release-record.mjs';

test('release notes CLI refuses a forward migration without visible recovery instructions', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'release-forward-notes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'release-notes'));
  const tag = 'v0.1.0-rc.11';
  const notesPath = path.join('release-notes', `${tag}.md`);
  const assessmentPath = path.join('release-notes', `${tag}.manifest.json`);
  const notes = readFileSync(notesPath, 'utf8');
  writeFileSync(path.join(dir, assessmentPath), readFileSync(assessmentPath));
  const file = path.join(dir, notesPath);
  const check = (text) => {
    writeFileSync(file, text);
    return spawnSync(
      process.execPath,
      ['scripts/release-notes.mjs', '--check', '--repo-root', dir, '--tag', tag],
      { encoding: 'utf8' }
    );
  };
  assert.equal(check(notes).status, 0);
  const withColon = check(
    notes.replace('operational backup, restore', 'operational backup: restore')
  );
  assert.equal(withColon.status, 0, withColon.stderr);
  const withoutBackup = check(notes.replace('Make a cold Data Root backup before updating. ', ''));
  assert.equal(withoutBackup.status, 1);
  assert.match(withoutBackup.stderr, /pre-update cold Data Root backup and recovery limits/);
  const withoutRollback = check(
    notes.replace('To roll back, restore the pre-update backup on the previous build.', '')
  );
  assert.equal(withoutRollback.status, 1);
  assert.match(withoutRollback.stderr, /pre-update cold Data Root backup and recovery limits/);

  const required = [
    'A Workspace operational backup restores only on the exact build that made it.',
    'Cold Data Root backups can be restored across releases.',
    'After a stopped-server restore, startup runs the required migrations.',
    'After migration, the previous image cannot run on the migrated Data Root.',
    'To roll back, restore the pre-update backup on the previous build.',
  ];
  const visibleRecovery = [
    required[0],
    'To recover an rc.10 Workspace operational backup, restore it on that rc.10 build, then update in place to rc.11.',
    required[1],
    required[2],
    'Cross-release Workspace bundle restore is tracked in #764.',
    required[3],
    required[4],
  ].join(' ');
  const hiddenRecovery = [
    `${required[0]} [details](https://example.invalid "x. ${required.join(' ')}").`,
    'Cross-release Workspace bundle restore is tracked in #764.',
    required[4],
  ].join(' ');
  const hiddenInLinkTitle = check(notes.replace(visibleRecovery, hiddenRecovery));
  assert.equal(hiddenInLinkTitle.status, 1);
  assert.match(hiddenInLinkTitle.stderr, /pre-update cold Data Root backup and recovery limits/);

  const forwardMigrationOpening = [
    '### In-place forward migration',
    '',
    'Make a cold Data Root backup before updating. Update an existing `v0.1.0-rc.10` deployment in place and keep its Data Root. The Workspace migration runs automatically and advances `drizzle.workspace` from 1 to 2. The update performs no data reset.',
  ].join('\n');
  const hiddenByReferenceDefinition = check(
    notes.replace(
      forwardMigrationOpening,
      '[migration]: /notes "Release metadata\u2028### In-place forward migration\u2028Make a cold Data Root backup before updating."'
    )
  );
  assert.equal(hiddenByReferenceDefinition.status, 1);
  assert.match(
    hiddenByReferenceDefinition.stderr,
    /pre-update cold Data Root backup and recovery limits/
  );
});

test('release notes CLI requires forward migration recovery instructions inside Upgrade on new-format releases', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'release-forward-upgrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'release-notes'));

  const checkTag = (candidateTag, text, assessment) => {
    const file = path.join(dir, 'release-notes', `${candidateTag}.md`);
    const manifestFile = path.join(dir, 'release-notes', `${candidateTag}.manifest.json`);
    writeFileSync(file, text);
    if (assessment) writeFileSync(manifestFile, JSON.stringify(assessment, null, 2));
    return spawnSync(
      process.execPath,
      ['scripts/release-notes.mjs', '--check', '--repo-root', dir, '--tag', candidateTag],
      { encoding: 'utf8' }
    );
  };

  const twoSection = [
    '## Changes since the previous candidate',
    '',
    '- Delivered candidate fixes.',
    '',
    '## Known issues',
    '',
    '- R001 remains open.',
    '',
  ].join('\n');
  assert.equal(checkTag('v0.2.0-rc.12', twoSection).status, 0);
  assert.equal(checkTag('v0.2.0-rc.13', twoSection).status, 1);

  const forwardAssessment = JSON.parse(
    readFileSync(path.join('release-notes', 'v0.1.0-rc.11.manifest.json'), 'utf8')
  );
  forwardAssessment.forwardMigration.previousTag = 'v0.2.0';

  const migrationSubsection = [
    '### In-place forward migration',
    '',
    'Make a cold Data Root backup before updating. Update an existing `v0.2.0` deployment in place and keep its Data Root. The Workspace migration runs automatically and advances `drizzle.workspace` from 1 to 2. The update performs no data reset.',
    '',
    'A Workspace operational backup restores only on the exact build that made it. Cold Data Root backups can be restored across releases. After a stopped-server restore, startup runs the required migrations. After migration, the previous image cannot run on the migrated Data Root. To roll back, restore the pre-update backup on the previous build.',
  ].join('\n');

  const validUpgradeMigration = [
    '## Changes since the previous candidate',
    '',
    '- Added the post-v0.2.0 schema step.',
    '',
    '## Upgrade',
    '',
    migrationSubsection,
    '',
    '## Known issues',
    '',
    '- None.',
    '',
  ].join('\n');
  const valid = checkTag('v0.2.1', validUpgradeMigration, forwardAssessment);
  assert.equal(valid.status, 0, valid.stderr);

  const misplacedInChanges = [
    '## Changes since the previous candidate',
    '',
    '- Added the post-v0.2.0 schema step.',
    '',
    migrationSubsection,
    '',
    '## Upgrade',
    '',
    '- Replace the App container image.',
    '',
    '## Known issues',
    '',
    '- None.',
    '',
  ].join('\n');
  const misplaced = checkTag('v0.2.1', misplacedInChanges, forwardAssessment);
  assert.equal(misplaced.status, 1);
  assert.match(misplaced.stderr, /pre-update cold Data Root backup and recovery limits/);

  const missingBackup = checkTag(
    'v0.2.1',
    validUpgradeMigration.replace('Make a cold Data Root backup before updating. ', ''),
    forwardAssessment
  );
  assert.equal(missingBackup.status, 1);
  assert.match(missingBackup.stderr, /pre-update cold Data Root backup and recovery limits/);

  const missingRollback = checkTag(
    'v0.2.1',
    validUpgradeMigration.replace(
      'To roll back, restore the pre-update backup on the previous build.',
      ''
    ),
    forwardAssessment
  );
  assert.equal(missingRollback.status, 1);
  assert.match(missingRollback.stderr, /pre-update cold Data Root backup and recovery limits/);

  const hiddenByCrossSectionComment = checkTag(
    'v0.2.1',
    [
      '## Changes since the previous candidate',
      '',
      '- Added the post-v0.2.0 schema step.',
      '',
      '<!--',
      '',
      '## Upgrade',
      '',
      migrationSubsection,
      '',
      '## Known issues',
      '',
      '-->',
      '',
      '- None.',
      '',
    ].join('\n'),
    forwardAssessment
  );
  assert.equal(hiddenByCrossSectionComment.status, 1);
  assert.match(
    hiddenByCrossSectionComment.stderr,
    /pre-update cold Data Root backup and recovery limits/
  );
});

/** Exact synthetic image/checksum/assessment inputs from the existing producers. */
export function manifestInput() {
  const tag = 'v0.1.0-rc.6',
    sha = 'a'.repeat(40),
    digest = `sha256:${'b'.repeat(64)}`;
  return {
    tag,
    sha,
    repository: 'lingkaix/openkit',
    images: ['app', 'worker-common', 'worker-runtimes'].map((id) => ({
      id,
      image: `ghcr.io/lingkaix/openkit/${id}`,
      digest,
      prerelease: true,
      tags: [tag, tag.slice(1), `sha-${sha.slice(0, 12)}`],
      platforms: ['linux/amd64', 'linux/arm64'].map((platform) => ({ platform, digest })),
    })),
    checksums: `${promotionAssets(tag)
      .filter((name) => name !== 'SHA256SUMS' && name !== `openkit-release-${tag}.json`)
      .map((name) => `${'c'.repeat(64)}  ${name}`)
      .join('\n')}\n`,
    assertions: {
      sourceCommit: sha,
      appDigest: digest,
      previousAppImageId: `sha256:${'d'.repeat(64)}`,
      migrationFree: true,
      configurationCompatible: true,
      retainedDataCompatible: true,
      recovery: 'previous-image-compatible',
      provenance: 'synthetic-reviewed-assessment',
    },
  };
}
test('manifest projects both image platforms and portable identities', () => {
  const m = createReleaseManifest(manifestInput());
  assert.equal(m.schemaVersion, 1);
  assert.equal(m.images.length, 3);
  assert.equal(m.assets.length, 11);
  assert.equal(m.assets.filter((asset) => asset.name.endsWith('.tar.gz')).length, 3);
  assert.equal(m.assets.filter((asset) => !asset.name.endsWith('.tar.gz')).length, 8);
  assert.equal(m.sourceCommit, 'a'.repeat(40));
});
for (const key of Object.keys(manifestInput().assertions))
  test(`manifest refuses missing compatibility/recovery fact ${key}`, () => {
    const input = manifestInput();
    delete input.assertions[key];
    assert.throws(() => createReleaseManifest(input));
  });
for (const [name, change] of [
  [
    'private provenance path',
    (i) => {
      i.assertions.provenance = '/example/private/assessment';
    },
  ],
  [
    'credential-shaped provenance',
    (i) => {
      i.assertions.provenance = ['sk', 'syntheticcredentialvalue'].join('-');
    },
  ],
  [
    'unknown recovery',
    (i) => {
      i.assertions.recovery = 'unknown';
    },
  ],
  [
    'migration',
    (i) => {
      i.assertions.migrationFree = false;
    },
  ],
  [
    'wrong assessed source',
    (i) => {
      i.assertions.sourceCommit = 'e'.repeat(40);
    },
  ],
  [
    'missing App',
    (i) => {
      i.images.shift();
    },
  ],
  [
    'missing platform',
    (i) => {
      i.images[0].platforms.pop();
    },
  ],
  [
    'missing NanoHost',
    (i) => {
      i.checksums = i.checksums.split('\n').slice(0, 2).join('\n');
    },
  ],
  [
    'duplicate checksum',
    (i) => {
      i.checksums += `${i.checksums.split('\n')[0]}\n`;
    },
  ],
])
  test(`manifest refuses ${name}`, () => {
    const input = manifestInput();
    change(input);
    assert.throws(() => createReleaseManifest(input));
  });
/** The disclosed pre-stable reset form, retagged when another release version is needed. */
function resetInput(tag = 'v0.1.0-rc.6') {
  const input = manifestInput();
  Object.assign(input.assertions, {
    migrationFree: false,
    configurationCompatible: false,
    retainedDataCompatible: false,
    recovery: 'pre-stable-reset',
  });
  input.checksums = input.checksums.replaceAll(input.tag, tag);
  for (const image of input.images)
    image.tags = image.tags.map((t) =>
      t === input.tag ? tag : t === input.tag.slice(1) ? tag.slice(1) : t
    );
  input.tag = tag;
  return input;
}
test('manifest admits a disclosed pre-stable reset only for a prerelease up to v0.1.0', () => {
  assert.equal(createReleaseManifest(resetInput()).assertions.recovery, 'pre-stable-reset');
  assert.equal(createReleaseManifest(resetInput('v0.0.9-rc.1')).assertions.migrationFree, false);
  for (const tag of ['v0.1.1-rc.1', 'v0.2.0-rc.1', 'v1.0.0-rc.1'])
    assert.throws(() => createReleaseManifest(resetInput(tag)), /compatibility\/recovery/, tag);
  for (const [key, value] of [
    ['migrationFree', true],
    ['retainedDataCompatible', true],
    ['recovery', 'previous-image-compatible'],
    ['configurationCompatible', 'unknown'],
  ]) {
    const input = resetInput();
    input.assertions[key] = value;
    assert.throws(() => createReleaseManifest(input), /compatibility\/recovery/, key);
  }
});
test('manifests of v0.2.0 and its candidates admit a fresh install and refuse a predecessor binding', async (t) => {
  const { readReleaseAssessment } = await import('../scripts/release-preflight.mjs');
  const dir = mkdtempSync(path.join(tmpdir(), 'release-fresh-root-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'release-notes'));
  for (const [tag, configurationCompatible] of [
    ['v0.2.0', false],
    ['v0.2.0', true],
    ['v0.2.0-rc.6', false],
    ['v0.2.1', false],
    ['v0.2.0-beta.1', false],
    ['v0.2.1-rc.1', false],
    ['v1.0.0-rc.1', false],
  ]) {
    const input = resetInput(tag);
    if (!tag.includes('-'))
      input.images.forEach((image) => {
        image.prerelease = false;
        image.tags.push('latest');
      });
    Object.assign(input.assertions, {
      migrationFree: false,
      configurationCompatible,
      retainedDataCompatible: false,
    });
    delete input.assertions.recovery;
    delete input.assertions.previousAppImageId;
    const { sourceCommit, appDigest, ...facts } = input.assertions;
    const file = path.join(dir, 'release-notes', `${tag}.manifest.json`);
    writeFileSync(file, JSON.stringify(facts));
    if (!['v0.2.0', 'v0.2.0-rc.6'].includes(tag)) {
      assert.throws(() => readReleaseAssessment(dir, tag), /missing or unassessed/);
      assert.throws(() => createReleaseManifest(input), /compatibility\/recovery/);
      continue;
    }
    assert.equal(Object.hasOwn(facts, 'previousAppImageId'), false);
    assert.equal(Object.hasOwn(facts, 'recovery'), false);
    assert.equal(Object.hasOwn(facts, 'forwardMigration'), false);
    assert.deepEqual(readReleaseAssessment(dir, tag), facts);
    assert.deepEqual(createReleaseManifest(input).assertions, {
      sourceCommit,
      appDigest,
      ...facts,
    });
    const published = createReleaseManifest(input);
    assert.deepEqual(validateReleaseManifest(published), published);
    assert.throws(
      () =>
        createReleaseManifest({
          ...input,
          assertions: { ...input.assertions, sourceCommit: 'b'.repeat(40) },
        }),
      /compatibility\/recovery/
    );
    assert.throws(
      () =>
        createReleaseManifest({
          ...input,
          assertions: { ...input.assertions, appDigest: `sha256:${'c'.repeat(64)}` },
        }),
      /compatibility\/recovery/
    );
    for (const change of [
      { recovery: 'unknown' },
      { recovery: 'pre-stable-reset' },
      { recovery: 'fresh-root-paired-restore' },
      { previousAppImageId: `sha256:${'e'.repeat(64)}` },
      { note: 'extra' },
      {
        recovery: 'previous-image-compatible',
        migrationFree: true,
        configurationCompatible: true,
        retainedDataCompatible: true,
      },
      { migrationFree: true },
      { retainedDataCompatible: true },
      { configurationCompatible: 'unassessed' },
      { forwardMigration: null },
    ]) {
      writeFileSync(file, JSON.stringify({ ...facts, ...change }));
      assert.throws(() => readReleaseAssessment(dir, tag), /missing or unassessed/);
      assert.throws(
        () =>
          createReleaseManifest({
            ...input,
            assertions: { ...input.assertions, ...change },
          }),
        /compatibility\/recovery|unknown authority-bearing assertion/
      );
    }
  }
});

test('manifest preserves the forward migration and refuses incomplete or mixed recovery facts', () => {
  const input = manifestInput();
  Object.assign(input.assertions, {
    migrationFree: false,
    recovery: 'restore-pre-update-backup',
    forwardMigration: {
      previousTag: 'v0.1.0-rc.5',
      ledgers: [{ ledger: 'drizzle.workspace', from: 1, to: 2 }],
      preUpdateBackupRequired: true,
      recoveryLimits: {
        workspaceOperationalBackup: 'creating-build-only',
        coldDataRootBackup: 'cross-release-forward-migration',
        rollback: 'restore-pre-update-backup-on-previous-build',
      },
    },
  });
  assert.deepEqual(createReleaseManifest(input).assertions, input.assertions);
  for (const change of [
    (facts) => {
      facts.forwardMigration.ledgers = [];
    },
    (facts) => {
      delete facts.forwardMigration.recoveryLimits;
    },
    (facts) => {
      facts.forwardMigration.preUpdateBackupRequired = false;
    },
    (facts) => {
      facts.recovery = 'previous-image-compatible';
    },
    (facts) => {
      facts.recovery = 'pre-stable-reset';
    },
  ]) {
    const invalid = structuredClone(input);
    change(invalid.assertions);
    assert.throws(() => createReleaseManifest(invalid), /compatibility\/recovery/);
  }
});
test('draft producer preserves the existing reviewed two-section grammar', () => {
  const draft = draftReleaseNotes({
    changes: ['Accepted change #241.'],
    knownIssues: ['R001 remains open.'],
  });
  assert.equal(parseReleaseNotesInput(draft), draft.trimEnd());
  assert.throws(() => draftReleaseNotes({ changes: [], knownIssues: ['None.'] }));
});
test('record command reuses the unchanged published notes and generates the reviewed draft', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'release-record-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tag = 'v0.1.0-rc.6',
    digest = `sha256:${'b'.repeat(64)}`;
  mkdirSync(path.join(dir, 'release-notes'));
  mkdirSync(path.join(dir, 'records'));
  writeFileSync(
    path.join(dir, 'release-notes', `${tag}.md`),
    draftReleaseNotes({ changes: ['Reviewed change.'], knownIssues: ['Known limitation.'] })
  );
  writeFileSync(
    path.join(dir, 'records/app.json'),
    JSON.stringify({ id: 'app', digest, platforms: [{ platform: 'linux/arm64', digest }] })
  );
  writeFileSync(path.join(dir, 'records/app.md'), `App: ${digest}\n`);
  const input = {
    repoRoot: dir,
    recordsDir: path.join(dir, 'records'),
    tag,
    sha: 'a'.repeat(40),
    checksum: 'c'.repeat(64),
    visibility: 'public',
    runUrl: 'https://example.invalid/actions/runs/1',
  };
  const original = createReleaseNotes(input);
  assert.equal(createReleaseRecord(input), original);
  const header = {
    tag,
    sourceCommit: input.sha,
    authorizationReference: 'synthetic-grant',
    candidateRunId: 1,
    visibility: 'public',
    stages: [],
  };
  const compact = createReleaseRecord({ ...input, header });
  assert(compact.startsWith(original));
  assert.match(compact, /Compact Release Record/);
  const draftInput = path.join(dir, 'draft.json'),
    output = path.join(dir, 'draft.md');
  writeFileSync(
    draftInput,
    JSON.stringify({ changes: ['Reviewed change.'], knownIssues: ['Known limitation.'] })
  );
  const run = spawnSync(
    process.execPath,
    ['scripts/release-record.mjs', '--tag', tag, '--draft-input', draftInput, '--output', output],
    { encoding: 'utf8' }
  );
  assert.equal(run.status, 0, run.stderr);
  assert.equal(
    readFileSync(output, 'utf8').trimEnd(),
    readFileSync(path.join(dir, 'release-notes', `${tag}.md`), 'utf8').trimEnd()
  );
});
test('compact record keeps effect results separate and refuses an incomplete header', () => {
  const tag = 'v0.1.0-rc.6',
    sha = 'a'.repeat(40);
  const header = {
    tag,
    sourceCommit: sha,
    authorizationReference: 'engineer-standing-grant',
    candidateRunId: 1,
    visibility: 'public',
    stages: [
      { name: 'app', result: 'passed', start: '2026-10-14T00:00:00Z', end: '2026-10-14T00:01:00Z' },
      {
        name: 'nanohost',
        result: 'unknown',
        start: '2026-10-14T00:01:00Z',
        end: '2026-10-14T00:02:00Z',
      },
    ],
  };
  const text = compactReleaseRecord({ tag, sha, header });
  assert.throws(() => compactReleaseRecord({ tag: '/example/private', sha, header }));
  assert.match(text, /app \| passed/);
  assert.match(text, /nanohost \| unknown/);
  delete header.authorizationReference;
  assert.throws(() => compactReleaseRecord({ tag, sha, header }), /incomplete/);
});
test('qualification projection admits twelve A-D rows and one DeepSeek refusal', () => {
  const tag = 'v0.1.0-rc.6',
    sha = 'a'.repeat(40),
    digest = `sha256:${'b'.repeat(64)}`;
  const header = {
    tag,
    sourceCommit: sha,
    authorizationReference: 'engineer-standing-grant',
    candidateRunId: 1,
    visibility: 'public',
    stages: [
      {
        name: 'qualification',
        result: 'passed',
        start: '2026-10-14T00:00:00Z',
        end: '2026-10-14T00:01:00Z',
      },
    ],
  };
  const row = (subject) => ({
    subject,
    publishedIdentity: tag,
    sourceCommit: sha,
    verdict: 'P',
    start: '2026-10-14T00:00:00Z',
    end: '2026-10-14T00:01:00Z',
    evidenceAlias: 'example-evidence',
    evidenceDigest: digest,
    identities: {
      app: digest,
      web: digest,
      nanoHost: digest,
      worker: digest,
      configuration: digest,
    },
  });
  const subjects = ['codex', 'pi', 'opencode'].flatMap((runtime) =>
    ['A', 'B', 'C', 'D'].map((letter) => `${runtime}.${letter}`)
  );
  subjects.push('deepseek.refusal');
  const text = compactReleaseRecord({
    tag,
    sha,
    header,
    qualification: { publicRows: subjects.map(row) },
  });
  assert.match(text, /deepseek\.refusal/);
  assert.doesNotMatch(text, /deepseek\.[A-D]/);
  assert.throws(
    () =>
      compactReleaseRecord({
        tag,
        sha,
        header,
        qualification: {
          publicRows: subjects
            .map((subject) => (subject === 'deepseek.refusal' ? 'deepseek.A' : subject))
            .map(row),
        },
      }),
    /invalid public qualification row/
  );
  assert.throws(
    () =>
      compactReleaseRecord({
        tag,
        sha,
        header,
        qualification: {
          publicRows: ['codex', 'pi', 'opencode', 'deepseek'].flatMap((runtime) =>
            ['A', 'B', 'C', 'D'].map((letter) => row(`${runtime}.${letter}`))
          ),
        },
      }),
    /incomplete qualification projection/
  );
});
test('manifest CLI generates the asset and refuses changed downloaded bytes', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'release-manifest-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = manifestInput(),
    records = path.join(dir, 'records'),
    assertions = path.join(dir, 'assertions.json'),
    checksums = path.join(dir, 'SHA256SUMS'),
    output = path.join(dir, 'manifest.json');
  mkdirSync(records);
  for (const image of input.images)
    writeFileSync(path.join(records, `${image.id}.json`), JSON.stringify(image));
  writeFileSync(assertions, JSON.stringify(input.assertions));
  writeFileSync(checksums, input.checksums);
  const args = [
    path.resolve('scripts/release-record.mjs'),
    '--tag',
    input.tag,
    '--sha',
    input.sha,
    '--repository',
    input.repository,
    '--records',
    records,
    '--assertions',
    assertions,
    '--checksum-file',
    checksums,
  ];
  const run = (extra) => spawnSync(process.execPath, [...args, ...extra], { encoding: 'utf8' });
  assert.equal(run(['--manifest-output', output]).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), createReleaseManifest(input));
  assert.equal(run(['--compare-manifest', output]).status, 0);
  writeFileSync(output, readFileSync(output, 'utf8').replace(input.sha, 'f'.repeat(40)));
  const changed = run(['--compare-manifest', output]);
  assert.equal(changed.status, 1);
  assert.match(changed.stderr, /differs/);
});

for (const stable of [false, true])
  test(`publication attaches all controlled assets and independently reads ${stable ? 'stable' : 'prerelease'} facts`, async (t) => {
    const { publicationManifest, readPublishedManifest } = await import(
      '../scripts/release-record.mjs'
    );
    const dir = mkdtempSync(path.join(tmpdir(), 'release-published-manifest-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const input = stable ? resetInput('v0.2.0') : manifestInput();
    if (stable) {
      delete input.assertions.recovery;
      delete input.assertions.previousAppImageId;
      input.assertions.migrationFree = false;
      input.assertions.retainedDataCompatible = false;
      input.assertions.configurationCompatible = false;
      input.images.forEach((image) => {
        image.prerelease = false;
        image.tags.push('latest');
      });
    }
    for (const name of ['release-notes', 'records', 'assets']) mkdirSync(path.join(dir, name));
    const { sourceCommit: _source, appDigest: _app, ...facts } = input.assertions;
    writeFileSync(
      path.join(dir, 'release-notes', `${input.tag}.manifest.json`),
      JSON.stringify(facts)
    );
    for (const image of input.images)
      writeFileSync(path.join(dir, 'records', `${image.id}.json`), JSON.stringify(image));
    const sums = `${input.checksums
      .trim()
      .split('\n')
      .map((line) => {
        const name = line.slice(66);
        const bytes = Buffer.from(`synthetic archive ${name}`);
        writeFileSync(path.join(dir, 'assets', name), bytes);
        return `${createHash('sha256').update(bytes).digest('hex')}  ${name}`;
      })
      .join('\n')}\n`;
    writeFileSync(path.join(dir, 'assets', 'SHA256SUMS'), sums);
    const params = {
      repoRoot: dir,
      tag: input.tag,
      sha: input.sha,
      repository: input.repository,
      recordsDir: path.join(dir, 'records'),
      assetsDir: path.join(dir, 'assets'),
    };
    publicationManifest(params);
    const name = `openkit-release-${input.tag}.json`;
    assert.equal(
      readFileSync(path.join(params.assetsDir, 'SHA256SUMS'), 'utf8').trim().split('\n').length,
      12
    );
    const published = readPublishedManifest({
      ...params,
      sourceTag: input.tag,
      recordsDir: path.join(dir, 'reconstructed'),
    });
    assert.equal(published.assets.length, 11);
    if (stable) {
      assert.equal(Object.hasOwn(published.assertions, 'recovery'), false);
      assert.equal(Object.hasOwn(published.assertions, 'previousAppImageId'), false);
      assert.equal(published.assertions.migrationFree, false);
      assert.equal(published.assertions.retainedDataCompatible, false);
    } else assert.equal(published.assertions.recovery, input.assertions.recovery);
    assert.throws(() => publicationManifest(params), /already written/);
    const original = readFileSync(path.join(params.assetsDir, name));
    writeFileSync(path.join(params.assetsDir, name), `${original}\n`);
    assert.throws(() => publicationManifest({ ...params, verify: true }), /manifest differs/);
    writeFileSync(path.join(params.assetsDir, name), original);
    writeFileSync(
      path.join(params.assetsDir, input.checksums.trim().split('\n')[0].slice(66)),
      'changed'
    );
    assert.throws(
      () => publicationManifest({ ...params, verify: true }),
      /portable checksum mismatch/
    );
  });

test('reviewed publication assessment refuses absent, negative and caller-supplied binding facts', async (t) => {
  const { readReleaseAssessment } = await import('../scripts/release-preflight.mjs');
  const dir = mkdtempSync(path.join(tmpdir(), 'release-assessment-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'release-notes'));
  const input = manifestInput();
  const { sourceCommit: _source, appDigest: _app, ...facts } = input.assertions;
  const file = path.join(dir, 'release-notes', `${input.tag}.manifest.json`);
  assert.throws(() => readReleaseAssessment(dir, input.tag), /ENOENT/);
  for (const key of Object.keys(facts)) {
    const missing = { ...facts };
    delete missing[key];
    writeFileSync(file, JSON.stringify(missing));
    assert.throws(() => readReleaseAssessment(dir, input.tag), /missing or unassessed/, key);
  }
  for (const changed of [
    { ...facts, migrationFree: false },
    { ...facts, recovery: 'unknown' },
    { ...facts, sourceCommit: input.sha },
    { ...facts, appDigest: input.assertions.appDigest },
  ]) {
    writeFileSync(file, JSON.stringify(changed));
    assert.throws(() => readReleaseAssessment(dir, input.tag), /missing or unassessed/);
  }
  writeFileSync(file, JSON.stringify(facts));
  assert.deepEqual(readReleaseAssessment(dir, input.tag), facts);
  const { sourceCommit: _rs, appDigest: _ra, ...reset } = resetInput().assertions;
  writeFileSync(file, JSON.stringify(reset));
  assert.deepEqual(readReleaseAssessment(dir, input.tag), reset);
  writeFileSync(file, JSON.stringify({ ...reset, retainedDataCompatible: true }));
  assert.throws(() => readReleaseAssessment(dir, input.tag), /missing or unassessed/);
  const later = path.join(dir, 'release-notes', 'v0.1.1-rc.1.manifest.json');
  writeFileSync(later, JSON.stringify(reset));
  assert.throws(() => readReleaseAssessment(dir, 'v0.1.1-rc.1'), /missing or unassessed/);
});

test('manifest uses canonical hyphenated prerelease grammar before publication', () => {
  const input = manifestInput();
  const tag = 'v0.1.0-rc-test.1';
  input.checksums = input.checksums.replaceAll(input.tag, tag);
  for (const image of input.images)
    image.tags = image.tags.map((t) =>
      t === input.tag ? tag : t === input.tag.slice(1) ? tag.slice(1) : t
    );
  input.tag = tag;
  assert.equal(createReleaseManifest(input).tag, tag);
  for (const bad of ['v0.1.0-RC-test.1', 'v0.1.0-rc..1', 'v0.1.0-01']) {
    assert.throws(() => createReleaseManifest({ ...input, tag: bad }), /source identity/);
  }
});
