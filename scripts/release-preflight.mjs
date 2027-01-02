#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkWorkflows } from './check-workflows.mjs';
import {
  DRIZZLE_ROOT,
  isValidJournalScope,
  journalScopesFromPaths,
  unionJournalScopes,
  validateJournalEntries,
} from './lib/drizzle-journal.mjs';
import { NANOHOST_TARGETS } from './lib/nanohost-elf.mjs';
import {
  isDirectStableTag,
  isFreshInstallCandidateTag,
  parseVersionTag,
} from './lib/release-version.mjs';
import { readReleaseNotesInput } from './release-notes.mjs';
import { canonical, sha as digestHex, fetchWithRetry, noSecrets } from './release-safety.mjs';

export { isDirectStableTag, isFreshInstallCandidateTag, parseVersionTag };

const drizzleRoot = DRIZZLE_ROOT;
const drizzleLedgerPrefix = 'drizzle.';

/** Standalone readers can check spelling, but only preflight has both release trees. */
function validDrizzleLedger(ledger) {
  if (typeof ledger !== 'string' || !ledger.startsWith(drizzleLedgerPrefix)) return false;
  return isValidJournalScope(ledger.slice(drizzleLedgerPrefix.length));
}

const hasExactKeys = (value, keys) =>
  value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));

/**
 * Validates release identity, portable inputs, image manifest, and optional release ancestry.
 *
 * @param {object} input Validation input.
 * @param {string} input.repoRoot Repository root.
 * @param {string} input.tag Git tag name such as v0.0.1.
 * @param {boolean} [input.requireMain] Whether the tag commit must be contained in mainRef and descend from the previous stable release tag.
 * @param {string} [input.mainRef] Git ref that represents main.
 * @param {string} [input.sha] Commit sha for main ancestry validation.
 * @param {boolean} [input.requirePrerelease] Whether the tag must identify a prerelease.
 * @param {boolean} [input.requireReleaseManifestAssessment] Require reviewed release assessment before publication.
 * @param {boolean} [input.requireReleaseImageDigests] Whether release image base images must be digest-pinned.
 * @param {string} [input.promotionSourceTag] Published prerelease whose bytes a stable tag promotes.
 * @param {string} [input.repository] Exact publication repository.
 * @param {string} [input.authorization] Engineer-authorized stable tag and commit, joined with @.
 * @param {'candidate'|'publish'} [input.directStable] Explicit direct-stable preflight phase.
 * @param {boolean} [input.tagIdentityOnly] Validate a direct stable tag before reading its complete candidate proof.
 * @param {object} [observations] Transport adapter for deterministic verification.
 * @param {Function} [observations.predecessor] Reader for the published predecessor.
 * @returns {{ version: string, releaseImages: string[], promotionSourceTag?: string }} Release summary.
 */
export function validateReleasePreflight(input, { predecessor = readPublishedPredecessor } = {}) {
  const repoRoot = resolve(input.repoRoot);
  const version = parseVersionTag(input.tag);

  if (input.requireMain) {
    assertTagOnMain(repoRoot, input.sha, input.mainRef ?? 'origin/main', input.tag);
  }
  if (input.promotionSourceTag && version.includes('-'))
    throw Error('Release Management: a promotion target must be stable');
  if (input.directStable) {
    if (
      !['candidate', 'publish'].includes(input.directStable) ||
      input.repository !== 'lingkaix/openkit' ||
      !isDirectStableTag(input.tag) ||
      !commitSha.test(input.sha ?? '') ||
      input.promotionSourceTag
    )
      throw Error(
        'Release Management: direct stable publication needs exact tag and source authority'
      );
    if (input.directStable === 'publish')
      directStableGrant(input.tag, input.sha, input.authorization);
  } else if (!version.includes('-') && (input.requirePrerelease || input.promotionSourceTag)) {
    if (!input.promotionSourceTag)
      throw new Error(
        `Release tag must identify a prerelease until stable-release blockers close: ${input.tag}`
      );
    validateStablePromotionIdentity({ ...input, sourceTag: input.promotionSourceTag });
  }

  if (input.tagIdentityOnly) {
    if (input.directStable !== 'publish' || !input.requireMain)
      throw Error('Tag identity check requires a direct stable publication on main');
    return { version, releaseImages: [] };
  }

  let candidateGrant;
  if (input.requireCandidateGrant) {
    candidateGrant = parseReleaseGrant(input.tag, input.sha, input.candidateGrant);
  }

  if (input.requireReleaseManifestAssessment) {
    const sourceTag = input.promotionSourceTag ?? input.tag;
    const facts = readReleaseAssessment(repoRoot, sourceTag);
    if (input.promotionSourceTag && !compatibleTransitionFacts(facts))
      throw Error('Release Management: a pre-stable reset prerelease is not a stable source');
    if (compatibleTransitionFacts(facts)) {
      const previous = predecessor(releaseRepository(repoRoot, input.repository), sourceTag);
      if (
        facts.previousAppImageId !== previous.appImageId ||
        (facts.forwardMigration && facts.forwardMigration.previousTag !== previous.tag)
      )
        throw Error(
          'Release Management: assessment differs from the published predecessor tag or App image ID'
        );
      checkMigrationLedgers(repoRoot, sourceTag, input.sha, previous, facts.forwardMigration);
      if (facts.forwardMigration) readReleaseNotesInput(repoRoot, sourceTag);
    }
  }
  validatePortableReleaseInputs(repoRoot, input.promotionSourceTag);
  validateNanoHostReleaseInputs(repoRoot);
  const releaseImages = validateImageManifest(repoRoot, Boolean(input.requireReleaseImageDigests));

  return {
    version,
    releaseImages,
    ...(candidateGrant ? { candidateGrant } : {}),
    ...(input.promotionSourceTag ? { promotionSourceTag: input.promotionSourceTag } : {}),
  };
}

/** Require the engineer's exact tag/commit authorization; no standing prerelease grant admits stable publication. */
export function validateStablePromotionIdentity({
  repository,
  tag,
  sha,
  sourceTag,
  authorization,
}) {
  const version = parseVersionTag(tag);
  const sourceVersion = parseVersionTag(sourceTag);
  if (
    version.includes('-') ||
    !sourceVersion.startsWith(`${version}-`) ||
    !/^[a-f0-9]{40}$/u.test(sha ?? '')
  )
    throw Error(
      'Release Management: stable promotion requires the same version and exact source commit'
    );
  const scratch = repository === 'notrucked/openkit' && /^0\.0\.(?:0|[1-9]\d*)$/u.test(version);
  if (!scratch && !(repository === 'lingkaix/openkit' && authorization === `${tag}@${sha}`))
    throw Error(
      'Release Management: stable publication requires exact engineer authorization after stable blockers close'
    );
}

/** Parse one exact release grant string for either direct stable or prerelease publication. */
export function parseReleaseGrant(tag, source, authorization) {
  if (!/^[a-f0-9]{40}$/u.test(source ?? '') || typeof authorization !== 'string')
    throw Error('Exact stable tag, source and candidate attempt grant required');
  const prefix = `${tag}@${source}:`;
  if (!authorization.startsWith(prefix))
    throw Error('Exact stable tag, source and candidate attempt grant required');
  const tail = authorization.slice(prefix.length);
  if (isDirectStableTag(tag)) {
    const match = /^([1-9]\d*):([1-9]\d*)$/u.exec(tail);
    if (!match) throw Error('Exact stable tag, source and candidate attempt grant required');
    const [runId, attempt] = [Number(match[1]), Number(match[2])];
    if (![runId, attempt].every(Number.isSafeInteger)) throw Error('Invalid candidate attempt');
    return { kind: 'direct-stable', runId, attempt };
  }
  const version = parseVersionTag(tag);
  if (!version.includes('-')) throw Error('Exact tag, source and candidate attempt grant required');
  const match = /^([1-9]\d*):([1-9]\d*):golden:([1-9]\d*):([1-9]\d*)$/u.exec(tail);
  if (!match)
    throw Error(
      'Exact prerelease tag, source, candidate attempt and Golden attempt grant required'
    );
  const [runId, attempt, goldenRunId, goldenAttempt] = match.slice(1).map(Number);
  if (![runId, attempt, goldenRunId, goldenAttempt].every(Number.isSafeInteger))
    throw Error('Invalid candidate or Golden attempt');
  return { kind: 'prerelease', runId, attempt, goldenRunId, goldenAttempt };
}

/** The grant selects one source, stable tag and reviewed Actions attempt. */
export function directStableGrant(tag, source, authorization) {
  if (!isDirectStableTag(tag))
    throw Error('Exact stable tag, source and candidate attempt grant required');
  const { runId, attempt } = parseReleaseGrant(tag, source, authorization);
  return { runId, attempt };
}

/** Verify the closed forward-migration assertion before it can be included in a manifest. */
function validForwardMigration(migration) {
  if (
    !hasExactKeys(migration, [
      'previousTag',
      'ledgers',
      'preUpdateBackupRequired',
      'recoveryLimits',
    ]) ||
    migration.preUpdateBackupRequired !== true ||
    !hasExactKeys(migration.recoveryLimits, [
      'workspaceOperationalBackup',
      'coldDataRootBackup',
      'rollback',
    ]) ||
    migration.recoveryLimits.workspaceOperationalBackup !== 'creating-build-only' ||
    migration.recoveryLimits.coldDataRootBackup !== 'cross-release-forward-migration' ||
    migration.recoveryLimits.rollback !== 'restore-pre-update-backup-on-previous-build' ||
    !Array.isArray(migration.ledgers) ||
    migration.ledgers.length === 0
  )
    return false;
  try {
    parseVersionTag(migration.previousTag);
  } catch {
    return false;
  }
  return (
    migration.ledgers.every(
      (entry) =>
        hasExactKeys(entry, ['ledger', 'from', 'to']) &&
        validDrizzleLedger(entry.ledger) &&
        Number.isSafeInteger(entry.from) &&
        entry.from > 0 &&
        Number.isSafeInteger(entry.to) &&
        entry.to > entry.from
    ) && new Set(migration.ledgers.map(({ ledger }) => ledger)).size === migration.ledgers.length
  );
}

/** Compatible sources preserve configuration and retained data, with their declared recovery limits. */
export function compatibleTransitionFacts(facts) {
  if (facts?.configurationCompatible !== true || facts.retainedDataCompatible !== true)
    return false;
  if (facts.migrationFree === true)
    return (
      facts.recovery === 'previous-image-compatible' && !Object.hasOwn(facts, 'forwardMigration')
    );
  return (
    facts.migrationFree === false &&
    facts.recovery === 'restore-pre-update-backup' &&
    validForwardMigration(facts.forwardMigration)
  );
}

/** v0.2.0 and its candidates install fresh: no recovery value and no bound predecessor image. */
export function isFreshInstallRelease(tag) {
  return tag === 'v0.2.0' || isFreshInstallCandidateTag(tag);
}

/** Admit the fresh install of v0.2.0 separately from compatible updates and historical prerelease resets. */
export function admittedTransitionFacts(facts, tag) {
  if (isFreshInstallRelease(tag))
    return (
      facts?.migrationFree === false &&
      typeof facts.configurationCompatible === 'boolean' &&
      facts.retainedDataCompatible === false &&
      !Object.hasOwn(facts, 'forwardMigration') &&
      !Object.hasOwn(facts, 'previousAppImageId') &&
      !Object.hasOwn(facts, 'recovery')
    );
  if (compatibleTransitionFacts(facts)) return facts.forwardMigration?.previousTag !== tag;
  const [core, prerelease] = parseVersionTag(tag).split(/-(.*)/su);
  const [major, minor, patch] = core.split('.').map(Number);
  return (
    Boolean(prerelease) &&
    major === 0 &&
    (minor === 0 || (minor === 1 && patch === 0)) &&
    facts?.migrationFree === false &&
    typeof facts.configurationCompatible === 'boolean' &&
    facts.retainedDataCompatible === false &&
    facts.recovery === 'pre-stable-reset' &&
    !Object.hasOwn(facts, 'forwardMigration')
  );
}

const sha256 = /^sha256:[a-f0-9]{64}$/u;
const commitSha = /^[a-f0-9]{40}$/u;
const githubRepository = /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/u;

function releaseRepository(repoRoot, repository) {
  if (!repository) {
    const remote = spawnSync('git', ['remote', 'get-url', 'origin'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    repository = remote.stdout
      ?.trim()
      .match(/^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?$/u)?.[1];
  }
  if (!githubRepository.test(repository ?? ''))
    throw Error('Release Management: exact GitHub release repository required');
  return repository;
}

/** Read the independently published predecessor and its exact amd64 App config identity. */
export async function observePublishedPredecessor(repository, sourceTag, request = fetch) {
  if (!githubRepository.test(repository)) throw Error('GitHub release repository required');
  parseVersionTag(sourceTag);
  const [owner] = repository.toLowerCase().split('/');
  // Private package access belongs only to the hosted read-only job for that repository.
  const hostedToken =
    process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_REPOSITORY === repository
      ? process.env.GH_TOKEN
      : undefined;
  const apiToken =
    hostedToken ?? (repository === 'lingkaix/openkit' ? process.env.GH_TOKEN : undefined);
  const githubHeaders = apiToken ? { Authorization: `Bearer ${apiToken}` } : {};
  const read = async (url, headers = {}, redirect = 'error') => {
    let response;
    try {
      response = await fetchWithRetry(url, {
        headers,
        redirect,
        timeoutMs: 15000,
        baseDelayMs: request === fetch ? 250 : 1,
        fetchImpl: request,
      });
    } catch {
      throw Error('Published release evidence unavailable');
    }
    return Buffer.from(await response.arrayBuffer());
  };
  const api = `https://api.github.com/repos/${repository}`;
  const releases = [];
  for (let page = 1; ; page++) {
    if (page > 20) throw Error('Published release listing exceeds the observation limit');
    const batch = JSON.parse(
      await read(`${api}/releases?per_page=100&page=${page}`, githubHeaders)
    );
    if (!Array.isArray(batch)) throw Error('Published release listing invalid');
    releases.push(...batch.filter((release) => release.draft === false));
    if (batch.length < 100) break;
  }
  const releaseTime = (release) => Date.parse(release.published_at);
  if (
    new Set(releases.map((release) => release.tag_name)).size !== releases.length ||
    releases.some((release) => !Number.isFinite(releaseTime(release)))
  )
    throw Error('Published release order is ambiguous');
  const source = releases.find((release) => release.tag_name === sourceTag);
  const predecessors = releases
    .filter((release) => !source || releaseTime(release) < releaseTime(source))
    .sort((a, b) => releaseTime(b) - releaseTime(a));
  const previous = predecessors[0];
  if (
    !previous ||
    (source &&
      releases.some(
        (release) => release !== source && releaseTime(release) === releaseTime(source)
      )) ||
    (predecessors[1] && releaseTime(previous) === releaseTime(predecessors[1]))
  )
    throw Error('One previous published release required');

  const tag = previous.tag_name;
  const prerelease = parseVersionTag(tag).includes('-');
  // Stable promotion preserves its source prerelease attachment names and bytes.
  const manifestTag = (name) => /^openkit-release-(v[0-9a-z.-]+)\.json$/u.exec(name)?.[1];
  const attachments = previous.assets?.filter(({ name }) => {
    const attachedTag = manifestTag(name);
    return (
      attachedTag === tag ||
      (!prerelease && !isDirectStableTag(tag) && attachedTag?.startsWith(`${tag}-`))
    );
  });
  const asset = attachments?.[0];
  if (attachments?.length !== 1 || !Number.isSafeInteger(asset.id) || !sha256.test(asset.digest))
    throw Error('Published predecessor manifest attachment required');
  const attachedTag = manifestTag(asset.name);
  parseVersionTag(attachedTag);
  const bytes = await read(
    `${api}/releases/assets/${asset.id}`,
    { ...githubHeaders, Accept: 'application/octet-stream' },
    'follow'
  );
  if (`sha256:${digestHex(bytes)}` !== asset.digest)
    throw Error('Published predecessor manifest attachment digest differs');
  const manifest = JSON.parse(bytes);
  const apps = manifest.images?.filter((image) => image.id === 'app');
  const app = apps?.[0];
  const image = `${owner}/openkit-app`;
  const platforms = app?.platforms?.filter((entry) => entry.platform === 'linux/amd64');
  const platformDigest = platforms?.[0]?.digest;
  if (
    manifest.schemaVersion !== 1 ||
    manifest.repository !== repository ||
    manifest.tag !== attachedTag ||
    !commitSha.test(manifest.sourceCommit ?? '') ||
    apps?.length !== 1 ||
    app.image !== `ghcr.io/${image}` ||
    platforms?.length !== 1 ||
    !sha256.test(platformDigest ?? '')
  )
    throw Error('Published predecessor App manifest binding differs');
  if (!admittedTransitionFacts(manifest.assertions, attachedTag))
    throw Error('Published predecessor recovery transition refused');

  let ref = JSON.parse(await read(`${api}/git/ref/tags/${tag}`, githubHeaders)).object;
  for (let depth = 0; depth < 8 && ref?.type === 'tag' && commitSha.test(ref.sha); depth++)
    ref = JSON.parse(await read(`${api}/git/tags/${ref.sha}`, githubHeaders)).object;
  if (ref?.type !== 'commit' || ref.sha !== manifest.sourceCommit)
    throw Error('Published predecessor tag differs from the attached manifest');

  const actor = process.env.GITHUB_ACTOR;
  const registryAuth =
    hostedToken && owner !== 'lingkaix'
      ? { Authorization: `Basic ${Buffer.from(`${actor}:${hostedToken}`).toString('base64')}` }
      : {};
  const scope = encodeURIComponent(`repository:${image}:pull`);
  const ghcr = 'https://ghcr.io';
  const registryToken = JSON.parse(
    await read(`${ghcr}/token?service=ghcr.io&scope=${scope}`, registryAuth)
  ).token;
  if (typeof registryToken !== 'string' || !registryToken)
    throw Error('Published App registry token unavailable');
  const platformBytes = await read(`${ghcr}/v2/${image}/manifests/${platformDigest}`, {
    Authorization: `Bearer ${registryToken}`,
    Accept:
      'application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json',
  });
  if (`sha256:${digestHex(platformBytes)}` !== platformDigest)
    throw Error('Published predecessor platform digest differs');
  const appImageId = JSON.parse(platformBytes).config?.digest;
  if (!sha256.test(appImageId ?? ''))
    throw Error('Published predecessor App config digest required');
  return { tag, sourceCommit: manifest.sourceCommit, appImageId };
}

/** Keep existing synchronous preflight callers while the isolated observation uses Node HTTPS. */
function readPublishedPredecessor(repository, sourceTag) {
  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import {observePublishedPredecessor} from ${JSON.stringify(import.meta.url)};
try { console.log(JSON.stringify(await observePublishedPredecessor(...process.argv.slice(1)))); }
catch { process.exitCode = 1; }`,
      repository,
      sourceTag,
    ],
    { encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL' }
  );
  if (result.status !== 0)
    throw Error('Release Management: published predecessor observation unavailable');
  return JSON.parse(result.stdout);
}

/** Preflight has full tag history. Verify the journal prefixes and the exact appended SQL in Git. */
function checkMigrationLedgers(repoRoot, tag, sha, predecessor, migration) {
  const fail = (reason) => {
    throw Error(`Release Management: migration ledger mismatch: ${reason}`);
  };
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
    if (result.status !== 0) fail('required release Git evidence unavailable');
    return result.stdout.trim();
  };
  const gitBytes = (...args) => {
    const result = spawnSync('git', args, { cwd: repoRoot });
    if (result.status !== 0) fail('required release Git evidence unavailable');
    return result.stdout;
  };
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  const decodeGitName = (bytes) => {
    try {
      return utf8.decode(bytes);
    } catch {
      fail('Git path is not valid UTF-8');
    }
  };
  const splitNul = (buf) => {
    const parts = [];
    let start = 0;
    for (let i = 0; i < buf.length; i += 1) {
      if (buf[i] === 0) {
        if (i > start) parts.push(buf.subarray(start, i));
        start = i + 1;
      }
    }
    if (start < buf.length) parts.push(buf.subarray(start));
    return parts;
  };
  const previous = git('rev-parse', '--verify', `refs/tags/${predecessor.tag}^{commit}`);
  if (previous !== predecessor.sourceCommit)
    fail('local predecessor tag differs from the published source');
  const candidate = git('rev-parse', '--verify', 'HEAD^{commit}');
  if (previous === candidate || (sha && sha !== candidate))
    fail(`expected distinct previous tag and exact checkout of ${tag}`);
  const ledgers = [];
  const expectedSql = [];
  const scopesAt = (ref) =>
    journalScopesFromPaths(
      splitNul(gitBytes('ls-tree', '-rz', '--name-only', ref, '--', drizzleRoot)).map(decodeGitName)
    );
  const previousScopes = scopesAt(previous);
  const candidateScopes = scopesAt(candidate);
  const { union: unionScopes, onlyOne } = unionJournalScopes(previousScopes, candidateScopes);
  if (unionScopes.length === 0) fail(`no journal folder under ${drizzleRoot} at either tag`);
  if (onlyOne.length > 0)
    fail(
      `journal folder in only one of the two tags: ${onlyOne.map((scope) => `${drizzleRoot}/${scope}`).join(', ')}`
    );
  const knownLedgers = new Set(unionScopes.map((scope) => `${drizzleLedgerPrefix}${scope}`));
  for (const { ledger } of migration?.ledgers ?? []) {
    if (!knownLedgers.has(ledger))
      fail(`declared ledger ${ledger} does not match a journal folder at both tags`);
  }
  for (const scope of unionScopes) {
    const journal = (ref) => {
      const raw = git('show', `${ref}:${drizzleRoot}/${scope}/meta/_journal.json`);
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        fail(`${drizzleRoot}/${scope}: journal is not readable JSON`);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        fail(`${drizzleRoot}/${scope}: journal is not a JSON object`);
      const { entries, ...other } = parsed;
      const violations = validateJournalEntries(entries, scope);
      if (violations.length > 0) fail(violations.join('; '));
      return { entries, other };
    };
    const before = journal(previous);
    const after = journal(candidate);
    const from = before.entries.length;
    const to = after.entries.length;
    if (
      canonical(before.other) !== canonical(after.other) ||
      canonical(before.entries) !== canonical(after.entries.slice(0, from))
    )
      fail(`${drizzleLedgerPrefix}${scope} journal does not preserve its existing prefix`);
    if (to === from) continue;
    ledgers.push({ ledger: `${drizzleLedgerPrefix}${scope}`, from, to });
    for (const entry of after.entries.slice(from))
      expectedSql.push(`A\t${drizzleRoot}/${scope}/${entry.tag}.sql`);
  }
  const sql = splitNul(
    gitBytes(
      'diff',
      '--name-status',
      '--no-renames',
      '-z',
      previous,
      candidate,
      '--',
      `:(glob)${drizzleRoot}/**/*.sql`
    )
  ).map(decodeGitName);
  // With renames disabled, Git emits a status and a literal path for each change.
  const actualSql = [];
  for (let i = 0; i < sql.length - 1; i += 2) actualSql.push(`${sql[i]}\t${sql[i + 1]}`);
  if (canonical(actualSql.sort()) !== canonical(expectedSql.sort()))
    fail('SQL changes differ from the appended journal entries');
  if (!migration && ledgers.length) fail('migration-free assessment has a nonempty migration diff');
  // Match the code-unit order of unionJournalScopes, independent of the host locale.
  const declared = (migration?.ledgers ?? []).toSorted((a, b) =>
    a.ledger < b.ledger ? -1 : a.ledger > b.ledger ? 1 : 0
  );
  if (canonical(declared) !== canonical(ledgers))
    fail('declared from/to counts differ from the tagged source range');
}

/** Closed assessment fields. v0.2.0 omits the predecessor image and any recovery name. */
function assessmentFieldKeys(facts, tag) {
  if (isFreshInstallRelease(tag))
    return ['migrationFree', 'configurationCompatible', 'retainedDataCompatible', 'provenance'];
  return [
    'previousAppImageId',
    'migrationFree',
    'configurationCompatible',
    'retainedDataCompatible',
    'recovery',
    'provenance',
    ...(facts?.recovery === 'restore-pre-update-backup' ? ['forwardMigration'] : []),
  ];
}

/** Admit only reviewed compatibility facts; source and published digest are joined by the producer. */
export function readReleaseAssessment(repoRoot, tag, sourceCommit) {
  if (!parseVersionTag(tag).includes('-') && !isDirectStableTag(tag))
    throw Error('Release Management: assessment requires a prerelease or direct stable tag');
  const relative = `release-notes/${tag}.manifest.json`;
  const file = join(repoRoot, relative);
  const git = (...args) =>
    spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8', timeout: 10000 });
  const regular = sourceCommit
    ? commitSha.test(sourceCommit) &&
      /^100(?:644|755) blob [a-f0-9]{40}\t/u.test(
        git('ls-tree', sourceCommit, '--', relative).stdout
      )
    : lstatSync(file).isFile();
  if (!regular) throw Error('Release Management: assessment must be a regular reviewed file');
  const facts = JSON.parse(
    sourceCommit ? git('show', `${sourceCommit}:${relative}`).stdout : readFileSync(file, 'utf8')
  );
  noSecrets(facts);
  if (
    !hasExactKeys(facts, assessmentFieldKeys(facts, tag)) ||
    (!isFreshInstallRelease(tag) &&
      !/^sha256:[a-f0-9]{64}$/u.test(facts.previousAppImageId ?? '')) ||
    !admittedTransitionFacts(facts, tag) ||
    !/^[a-z0-9-]+$/u.test(facts.provenance ?? '')
  )
    throw Error(
      'Release Management: reviewed compatibility/recovery assessment is missing or unassessed'
    );
  return facts;
}

/** Require the independently reviewed reports on C. v0.2.0 binds the assessment digest and no paired restore. */
export function validateCandidateQualification(qualification, { tag, source, assessment }) {
  const reset = isFreshInstallRelease(tag);
  const reports = ['workerReadiness', ...(reset ? ['storageSchema', 'storageDegraded'] : [])];
  if (
    !hasExactKeys(qualification, [...reports, ...(reset ? ['assessmentSha256'] : [])]) ||
    (reset &&
      (!admittedTransitionFacts(assessment, tag) ||
        qualification.assessmentSha256 !== digestHex(canonical(assessment))))
  )
    throw Error('Exact candidate qualification and reviewed recovery assessment required');
  for (const name of reports) {
    const report = qualification[name];
    if (
      !hasExactKeys(report, ['sourceCommit', 'conclusion', 'evidenceSha256']) ||
      report.sourceCommit !== source ||
      report.conclusion !== 'success' ||
      typeof report.evidenceSha256 !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(report.evidenceSha256)
    )
      throw Error(`Exact candidate qualification refused: ${name}`);
  }
}

/** Promotion verifies the downloaded CLI in verifyOperationsSkillArchive without rebuilding it. */
function validatePortableReleaseInputs(repoRoot, promotionSourceTag) {
  for (const path of ['LICENSE', 'skills/openkit-ops/SKILL.md']) {
    assertRelativeExistingPath(repoRoot, path, 'Portable release input');
  }
  if (promotionSourceTag) return;
  const cli = 'skills/openkit-ops/scripts/openkit';
  assertRelativeExistingPath(repoRoot, cli, 'Portable release input');
  if ((statSync(join(repoRoot, cli)).mode & 0o111) === 0)
    throw new Error(`Bundled administrator CLI must be executable: ${cli}`);
}

/** Parses the supported OpenShell release and its external artifact identities. */
export function parseOpenShellRelease(source) {
  const release = JSON.parse(source);
  const sha256 = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
  const digest = (value) => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/u.test(value);
  const exactKeys = (value, keys) =>
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
  const targets = release?.gateway?.targets;
  const validGateway = (target, pin) => {
    const archive = pin?.archive;
    const executable = pin?.executable;
    return (
      exactKeys(pin, ['archive', 'executable']) &&
      exactKeys(archive, ['name', 'target', 'sha256']) &&
      archive.name === NANOHOST_TARGETS[target].gatewayArchive &&
      archive.target === target &&
      sha256(archive.sha256) &&
      exactKeys(executable, ['name', 'derivedFrom', 'sha256']) &&
      executable.name === 'openshell-gateway' &&
      executable.derivedFrom === archive.name &&
      sha256(executable.sha256)
    );
  };
  const license = release?.redistribution?.license;
  const notices = release?.redistribution?.notices;
  const validRuntimeImage = (image, repository) =>
    exactKeys(image, ['repository', 'platformDigests']) &&
    image.repository === repository &&
    exactKeys(image.platformDigests, ['linux/amd64', 'linux/arm64']) &&
    digest(image.platformDigests['linux/amd64']) &&
    digest(image.platformDigests['linux/arm64']);
  if (
    !exactKeys(release, [
      'schemaVersion',
      'version',
      'source',
      'gateway',
      'supervisor',
      'sandboxRuntime',
      'redistribution',
    ]) ||
    release.schemaVersion !== 2 ||
    typeof release.version !== 'string' ||
    !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u.test(release.version) ||
    !exactKeys(release.source, ['commit']) ||
    typeof release.source.commit !== 'string' ||
    !/^[a-f0-9]{40}$/u.test(release.source.commit) ||
    !exactKeys(release.gateway, ['targets']) ||
    !exactKeys(targets, Object.keys(NANOHOST_TARGETS)) ||
    Object.keys(NANOHOST_TARGETS).some((target) => !validGateway(target, targets[target])) ||
    !validRuntimeImage(release.supervisor, 'quay.io/ai-openshell/supervisor') ||
    !validRuntimeImage(release.sandboxRuntime, 'quay.io/ai-openshell/sandbox') ||
    !exactKeys(release.redistribution, ['license', 'notices']) ||
    !exactKeys(license, ['sourcePath', 'bundlePath', 'sha256']) ||
    license.sourcePath !== 'LICENSE' ||
    license.bundlePath !== 'licenses/openshell-LICENSE' ||
    !sha256(license.sha256) ||
    !exactKeys(notices, ['sourcePath', 'bundlePath', 'sha256']) ||
    notices.sourcePath !== 'THIRD-PARTY-NOTICES' ||
    notices.bundlePath !== 'licenses/openshell-THIRD-PARTY-NOTICES' ||
    !sha256(notices.sha256)
  ) {
    throw new Error('OpenShell release metadata is invalid.');
  }
  return release;
}

/** Requires Cargo dependency and lockfile identities to match one OpenShell release. */
export function assertOpenShellSdkRevision(release, cargoToml, cargoLock) {
  const dependencyBlock = /openshell-sdk\s*=\s*\{([^}]*)\}/su.exec(cargoToml)?.[1];
  const dependencyRev = dependencyBlock
    ? /(?:^|,)\s*rev\s*=\s*"([a-f0-9]{40})"\s*(?:,|$)/u.exec(dependencyBlock)?.[1]
    : undefined;
  const officialDependency = dependencyBlock
    ? /(?:^|,)\s*git\s*=\s*"https:\/\/github\.com\/ai-openshell\/openshell\.git"\s*(?:,|$)/u.test(
        dependencyBlock
      )
    : false;
  const packages = cargoLock
    .split('[[package]]')
    .slice(1)
    .filter((block) => /^\s*name\s*=\s*"openshell-sdk"\s*$/mu.test(block));
  const lockedSource =
    packages.length === 1 ? /^source\s*=\s*"([^"]+)"\s*$/mu.exec(packages[0])?.[1] : undefined;
  const commit = release.source.commit;
  if (
    !officialDependency ||
    dependencyRev !== commit ||
    lockedSource !== `git+https://github.com/ai-openshell/openshell.git?rev=${commit}#${commit}`
  ) {
    throw new Error(
      'OpenShell release source commit must match the Cargo SDK revision and lockfile.'
    );
  }
}

/** Parses the schema-2 capability profile without admitting executable shell text or unknown core semantics. */
export function parseNanoHostHostManifest(source) {
  const manifest = JSON.parse(source);
  const classes = [
    'platform',
    'service-manager',
    'kernel',
    'executable',
    'version',
    'libc',
    'filesystem',
  ];
  const probes = [
    'platform',
    'systemd',
    'service-principal',
    'cgroup-v2',
    'namespaces',
    'seccomp',
    'executable',
    'docker-version',
    'git-version',
    'resolver',
    'libc',
    'ancestors',
  ];
  const ids = new Set();
  const validTimeout = (value) => Number.isFinite(value) && value > 0;
  const validId = (value) => typeof value === 'string' && /^[a-z][a-z0-9-]{0,127}$/.test(value);
  if (
    manifest.schemaVersion !== 2 ||
    !validId(manifest.profileId) ||
    !Array.isArray(manifest.architectures) ||
    manifest.architectures.length !== 2 ||
    new Set(manifest.architectures).size !== 2 ||
    manifest.architectures.some((value) => !['amd64', 'arm64'].includes(value)) ||
    !Array.isArray(manifest.requirements) ||
    manifest.requirements.length === 0 ||
    manifest.requirements.some((entry) => {
      if (
        !validId(entry.id) ||
        ids.has(entry.id) ||
        !classes.includes(entry.class) ||
        !probes.includes(entry.probe) ||
        !validTimeout(entry.timeoutSeconds) ||
        !entry.predicate ||
        Array.isArray(entry.predicate) ||
        typeof entry.predicate !== 'object'
      )
        return true;
      ids.add(entry.id);
      return !validNanoHostPredicate(entry);
    }) ||
    manifest.recommendation?.scope !== 'combined-small-deployment' ||
    !['availableLogicalCpus', 'availableMemoryBytes', 'availableStorageBytes'].every(
      (key) =>
        Number.isSafeInteger(manifest.recommendation[key]) && manifest.recommendation[key] > 0
    ) ||
    !validTimeout(manifest.recommendation.timeoutSeconds)
  )
    throw new Error('NanoHost host profile is invalid.');
  return manifest;
}

/** Checks the implemented predicate core; additive profile metadata carries no authority. */
function validNanoHostPredicate(entry) {
  const p = entry.predicate;
  const same = (value) =>
    Object.keys(p).length === Object.keys(value).length &&
    Object.entries(value).every(
      ([key, wanted]) => JSON.stringify(p[key]) === JSON.stringify(wanted)
    );
  switch (entry.probe) {
    case 'platform':
      return entry.class === 'platform' && same({ os: 'Linux' });
    case 'systemd':
      return (
        entry.class === 'service-manager' &&
        same({ active: true, unit: 'openkit-nanohost.service' })
      );
    case 'service-principal':
      return (
        entry.class === 'service-manager' &&
        same({ user: 'root', requiredCapabilities: ['CAP_SYS_ADMIN', 'CAP_NET_ADMIN'] })
      );
    case 'cgroup-v2':
      return entry.class === 'kernel' && same({ filesystem: 'cgroup2fs' });
    case 'namespaces':
      return entry.class === 'kernel' && same({ names: ['mnt', 'net'] });
    case 'seccomp':
      return entry.class === 'kernel' && same({ supported: true });
    case 'executable':
      return (
        entry.class === 'executable' &&
        [
          '/usr/bin/containerd',
          '/usr/bin/dockerd',
          '/usr/bin/docker',
          '/usr/bin/git',
          '/usr/bin/slirp4netns',
        ].includes(p.path) &&
        same({ path: p.path, regularNonSymlink: true, executable: true })
      );
    case 'docker-version':
      return entry.class === 'version' && same({ path: '/usr/bin/docker', minimum: '28.0' });
    case 'git-version':
      return entry.class === 'version' && same({ path: '/usr/bin/git', format: 'git-version' });
    case 'resolver':
      return (
        entry.class === 'filesystem' &&
        same({ path: '/run/systemd/resolve/resolv.conf', usableNameserver: true })
      );
    case 'libc':
      return (
        entry.class === 'libc' &&
        same({ executables: ['nanohost', 'openshell-gateway'], derive: 'elf-version-needs' })
      );
    case 'ancestors':
      return (
        entry.class === 'filesystem' &&
        same({
          paths: [
            '/usr/lib/openkit/nanohost',
            '/usr/lib/openkit/openshell-gateway',
            '/etc/systemd/system/openkit-nanohost.service',
            '/etc/openkit/nanohost.env',
            '/var/lib/openkit/nanohost',
            '/run/openkit/nanohost',
            '/var/lib/openkit/nanohost-images',
            '/var/lib/openkit/nanohost-work',
            '/var/lib/openkit/nanohost-workspace-scan',
          ],
          uid: 0,
          forbidMode: 18,
        })
      );
    default:
      return false;
  }
}

/** Validates the fixed NanoHost installer, unit, and OpenShell release inputs. */
function validateNanoHostReleaseInputs(repoRoot) {
  for (const path of [
    'apps/nanohost/deploy/install.sh',
    'apps/nanohost/deploy/openkit-nanohost.service',
    'apps/nanohost/deploy/host-manifest.json',
    'apps/nanohost/openshell/release.json',
    'apps/nanohost/Cargo.toml',
    'apps/nanohost/Cargo.lock',
  ]) {
    assertRelativeExistingPath(repoRoot, path, 'NanoHost release input');
  }
  const installer = join(repoRoot, 'apps/nanohost/deploy/install.sh');
  if ((statSync(installer).mode & 0o111) === 0) {
    throw new Error('NanoHost release installer must be executable.');
  }
  const unit = readFileSync(
    join(repoRoot, 'apps/nanohost/deploy/openkit-nanohost.service'),
    'utf8'
  );
  if (!unit.includes('ExecStart=/usr/lib/openkit/nanohost')) {
    throw new Error('NanoHost service unit must use the fixed NanoHost destination.');
  }
  parseNanoHostHostManifest(
    readFileSync(join(repoRoot, 'apps/nanohost/deploy/host-manifest.json'), 'utf8')
  );
  const release = parseOpenShellRelease(
    readFileSync(join(repoRoot, 'apps/nanohost/openshell/release.json'), 'utf8')
  );
  assertOpenShellSdkRevision(
    release,
    readFileSync(join(repoRoot, 'apps/nanohost/Cargo.toml'), 'utf8'),
    readFileSync(join(repoRoot, 'apps/nanohost/Cargo.lock'), 'utf8')
  );
}

/**
 * Validates the container image manifest and returns release image ids.
 *
 * @param {string} repoRoot Repository root.
 * @param {boolean} requireReleaseImageDigests Whether release images must be digest-pinned.
 * @returns {string[]} Release image ids.
 */
function validateImageManifest(repoRoot, requireReleaseImageDigests) {
  const manifest = readJson(join(repoRoot, 'containers', 'images.json'));

  if (manifest.schemaVersion !== 1) {
    throw new Error('containers/images.json must use schemaVersion 1.');
  }
  if (manifest.registry !== 'ghcr.io') {
    throw new Error('containers/images.json registry must be ghcr.io.');
  }
  if (!Array.isArray(manifest.images) || manifest.images.length === 0) {
    throw new Error('containers/images.json must declare at least one image.');
  }

  const ids = new Set();
  const workerTargets = new Set();
  const emptyDeclaredSetReleaseWorkers = [];
  const releaseImages = [];

  for (const image of manifest.images) {
    validateImageEntry(
      repoRoot,
      image,
      ids,
      workerTargets,
      emptyDeclaredSetReleaseWorkers,
      requireReleaseImageDigests
    );
    if (image.release === true) {
      releaseImages.push(image.id);
    }
  }

  if (emptyDeclaredSetReleaseWorkers.length !== 1) {
    throw new Error(
      'containers/images.json must declare exactly one public release worker base with an empty declared runtime set.'
    );
  }

  if (releaseImages.length === 0) {
    throw new Error('containers/images.json does not declare release images.');
  }

  return releaseImages;
}

/**
 * Validates one image manifest entry.
 *
 * A release worker base is identified by absent runtimes metadata rather than image id, and workerContract is required exactly when runtime metadata exists.
 *
 * @param {string} repoRoot Repository root.
 * @param {Record<string, unknown>} image Image entry.
 * @param {Set<string>} ids Seen image ids.
 * @param {Set<string>} workerTargets Seen worker Docker targets.
 * @param {string[]} emptyDeclaredSetReleaseWorkers Release worker ids whose declared runtime set is empty.
 * @param {boolean} requireReleaseImageDigests Whether release images must be digest-pinned.
 */
function validateImageEntry(
  repoRoot,
  image,
  ids,
  workerTargets,
  emptyDeclaredSetReleaseWorkers,
  requireReleaseImageDigests
) {
  for (const field of [
    'id',
    'repository',
    'dockerfile',
    'context',
    'kind',
    'release',
    'platforms',
    'smoke',
    'smokeCommand',
    'localTag',
  ]) {
    if (image[field] === undefined || image[field] === '') {
      throw new Error(`Image entry is missing ${field}.`);
    }
  }
  if (ids.has(image.id)) {
    throw new Error(`Duplicate image id: ${image.id}`);
  }
  ids.add(image.id);

  if (image.anonymousPull !== undefined && typeof image.anonymousPull !== 'boolean') {
    throw new Error(`Image ${image.id} anonymousPull must be a boolean when present.`);
  }

  if (!['app', 'worker', 'test'].includes(image.kind)) {
    throw new Error(`Image ${image.id} has invalid kind: ${image.kind}`);
  }
  if (!Array.isArray(image.platforms) || image.platforms.length === 0) {
    throw new Error(`Image ${image.id} must declare at least one platform.`);
  }
  assertRelativeExistingPath(repoRoot, image.dockerfile, `Image ${image.id} dockerfile`);
  assertRelativeExistingPath(repoRoot, image.smoke, `Image ${image.id} smoke`);

  if (image.release === true && requireReleaseImageDigests) {
    if (!/^.+@sha256:[a-f0-9]{64}$/.test(String(image.baseImage ?? ''))) {
      throw new Error(`Release image ${image.id} must use a digest-pinned baseImage.`);
    }
  }

  if (image.kind === 'worker') {
    for (const field of ['baseImage', 'target']) {
      if (!image[field]) {
        throw new Error(`Worker image ${image.id} is missing ${field}.`);
      }
    }
    if (image.target !== image.id) {
      throw new Error(`Worker image ${image.id} target must equal its image id.`);
    }
    if (workerTargets.has(image.target)) {
      throw new Error(`Duplicate worker image target: ${image.target}`);
    }
    workerTargets.add(image.target);

    if (
      Object.hasOwn(image, 'runtime') ||
      ['worker-codex', 'worker-opencode', 'worker-pi'].includes(image.id)
    ) {
      throw new Error(
        `Worker image ${image.id} uses retired leaf ids or singular runtime metadata.`
      );
    }
    const hasRuntime = Object.hasOwn(image, 'runtimes');
    const hasWorkerContract = Object.hasOwn(image, 'workerContract');
    if (
      hasRuntime &&
      (!Array.isArray(image.runtimes) ||
        image.runtimes.length === 0 ||
        image.runtimes.some(
          (runtime) => typeof runtime !== 'string' || runtime.trim().length === 0
        ) ||
        new Set(image.runtimes).size !== image.runtimes.length)
    ) {
      throw new Error(
        `Worker image ${image.id} runtimes must be a non-empty array of unique non-empty strings when present.`
      );
    }
    if (
      hasWorkerContract &&
      (typeof image.workerContract !== 'string' || image.workerContract.trim().length === 0)
    ) {
      throw new Error(
        `Worker image ${image.id} workerContract must be a non-empty string when present.`
      );
    }
    if (hasRuntime && !hasWorkerContract) {
      throw new Error(`Worker image ${image.id} is missing workerContract.`);
    }
    if (!hasRuntime && hasWorkerContract) {
      throw new Error(
        `Worker image ${image.id} is missing runtimes; workerContract is required exactly when runtime metadata exists.`
      );
    }
    if (!hasRuntime && image.release === true) {
      if (image.anonymousPull !== true) {
        throw new Error(`Public release worker base ${image.id} must declare anonymousPull: true.`);
      }
      emptyDeclaredSetReleaseWorkers.push(image.id);
    } else if (image.anonymousPull === true) {
      throw new Error(
        `Image ${image.id} may not declare anonymousPull: true; only the public release worker base may do so.`
      );
    }
  } else if (image.anonymousPull === true) {
    throw new Error(
      `Image ${image.id} may not declare anonymousPull: true; only the public release worker base may do so.`
    );
  }
}

/**
 * Verifies that a manifest path is relative, stays inside the repo, and exists.
 *
 * @param {string} repoRoot Repository root.
 * @param {unknown} value Path value.
 * @param {string} label Error label.
 */
function assertRelativeExistingPath(repoRoot, value, label) {
  if (typeof value !== 'string' || isAbsolute(value) || value.includes('..')) {
    throw new Error(`${label} must be a repository-relative path.`);
  }
  if (!existsSync(join(repoRoot, value))) {
    throw new Error(`${label} does not exist: ${value}`);
  }
}

/**
 * Compares two dotted numeric version cores without fixed-width integer conversion.
 *
 * @param {string} left Left version core.
 * @param {string} right Right version core.
 * @returns {number} Negative when left precedes right, zero when equal, positive when left follows right.
 */
function compareVersionCores(left, right) {
  const a = left.split('.');
  const b = right.split('.');
  for (let index = 0; index < 3; index += 1) {
    if (a[index].length !== b[index].length) return a[index].length - b[index].length;
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

/**
 * Determines whether a stable version semantically precedes the intended release version.
 *
 * @param {string} stableVersion Stable version without a prerelease suffix.
 * @param {string} targetVersion Intended release version.
 * @returns {boolean} Whether the stable version is lower.
 */
function stableVersionPrecedes(stableVersion, targetVersion) {
  const order = compareVersionCores(stableVersion, targetVersion.split('-')[0]);
  return order < 0 || (order === 0 && targetVersion.includes('-'));
}

/**
 * Selects the highest existing stable release tag below the intended release version.
 *
 * @param {string} repoRoot Repository root.
 * @param {string} tag Intended release tag.
 * @returns {string | undefined} Previous stable release tag, if one exists.
 */
function previousStableReleaseTag(repoRoot, tag) {
  const target = parseVersionTag(tag);
  const result = spawnSync('git', ['tag', '--list', 'v*'], { cwd: repoRoot, encoding: 'utf8' });
  if (result.status !== 0) throw Error('Release lineage requires readable release tag history.');
  let previous;
  for (const candidate of result.stdout.split('\n').filter(Boolean)) {
    let version;
    try {
      version = parseVersionTag(candidate);
    } catch {
      continue;
    }
    if (version.includes('-') || !stableVersionPrecedes(version, target)) continue;
    if (!previous || compareVersionCores(version, previous.version) > 0)
      previous = { tag: candidate, version };
  }
  return previous?.tag;
}

/**
 * Verifies that the release commit is reachable from main and descends from the previous stable release tag.
 *
 * @param {string} repoRoot Repository root.
 * @param {string | undefined} sha Commit sha.
 * @param {string} mainRef Main branch ref.
 * @param {string} tag Intended release tag.
 */
function assertTagOnMain(repoRoot, sha, mainRef, tag) {
  if (!sha) {
    throw new Error('Release preflight requires --sha when --require-main is set.');
  }
  const result = spawnSync('git', ['merge-base', '--is-ancestor', sha, mainRef], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    throw new Error(`Release commit ${sha} is not contained in ${mainRef}.`);
  }
  const previous = previousStableReleaseTag(repoRoot, tag);
  if (!previous) return;
  const lineage = spawnSync('git', ['merge-base', '--is-ancestor', `refs/tags/${previous}`, sha], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (lineage.status !== 0) {
    throw new Error(
      `release_not_descendant_of_previous_tag: release commit ${sha} for ${tag} does not descend from previous release tag ${previous}.`
    );
  }
}

/**
 * Reads one JSON file.
 *
 * @param {string} path JSON path.
 * @returns {Record<string, unknown>} Parsed JSON object.
 */
function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/**
 * Parses CLI flags.
 *
 * @param {string[]} argv CLI argv without node and script.
 * @returns {Record<string, string | boolean>} Parsed flags.
 */
function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') {
      continue;
    }
    if (!arg.startsWith('--')) {
      throw new Error(`Unexpected argument: ${arg}`);
    }
    const key = arg.slice(2);
    if (
      ['require-main', 'candidate', 'tag-identity-only', 'require-candidate-grant'].includes(key)
    ) {
      args[key] = true;
    } else {
      const value = argv[++index];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`Missing value for --${key}.`);
      }
      args[key] = value;
    }
  }
  return args;
}

/** Resolve the local checkout for a pre-effect candidate preflight. */
function checkoutSha(root = process.cwd()) {
  const result = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
  });
  if (result.status !== 0) throw Error('Exact release checkout required');
  return result.stdout.trim();
}

/**
 * Runs the preflight CLI.
 */
function main() {
  const args = parseArgs(process.argv.slice(2));
  const tag = String(args.tag ?? process.env.GITHUB_REF_NAME ?? '');
  const result = validateReleasePreflight({
    mainRef: String(args['main-ref'] ?? 'origin/main'),
    repoRoot: String(args['repo-root'] ?? process.cwd()),
    requireMain: Boolean(args['require-main']),
    requirePrerelease: true,
    tagIdentityOnly: Boolean(args['tag-identity-only']),
    requireCandidateGrant: Boolean(args['require-candidate-grant']),
    candidateGrant: process.env.OPENKIT_STABLE_RELEASE,
    requireReleaseManifestAssessment: true,
    requireReleaseImageDigests: true,
    sha: args.sha
      ? String(args.sha)
      : isDirectStableTag(tag)
        ? checkoutSha(args['repo-root'])
        : undefined,
    tag,
    directStable: isDirectStableTag(tag) ? (args.candidate ? 'candidate' : 'publish') : undefined,
    promotionSourceTag: args['promotion-source'] ? String(args['promotion-source']) : undefined,
    repository: isDirectStableTag(tag)
      ? releaseRepository(
          String(args['repo-root'] ?? process.cwd()),
          args.repository ?? process.env.GITHUB_REPOSITORY
        )
      : (args.repository ?? process.env.GITHUB_REPOSITORY),
    authorization: isDirectStableTag(tag)
      ? process.env.OPENKIT_STABLE_RELEASE
      : process.env.OPENKIT_STABLE_PROMOTION,
  });

  if (!args['tag-identity-only'])
    checkWorkflows({ repoRoot: String(args['repo-root'] ?? process.cwd()), all: true });
  if (result.candidateGrant && args['grant-output']) {
    const g = result.candidateGrant;
    const lines = [`candidate_run_id=${g.runId}`, `candidate_attempt=${g.attempt}`];
    if (g.goldenRunId !== undefined && g.goldenAttempt !== undefined) {
      lines.push(`golden_run_id=${g.goldenRunId}`, `golden_attempt=${g.goldenAttempt}`);
    }
    appendFileSync(String(args['grant-output']), `${lines.join('\n')}\n`);
  }
  console.log(`Release preflight passed for ${result.version}.`);
  if (result.promotionSourceTag) console.log(`Promotion source: ${result.promotionSourceTag}`);
  console.log(`Release images: ${result.releaseImages.join(', ')}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

/** Validates emitted checker evidence at its consumer boundary without recreating its comparator. */
export function parseNanoHostHostCheckResult(source, expected) {
  const result = JSON.parse(source);
  const keys = [
    'schemaVersion',
    'profileId',
    'profileDigest',
    'productCommit',
    'archiveSha256',
    'machineIdentityDigest',
    'machineObservationDigest',
    'checkedAt',
    'hardVerdict',
    'recommendationObservation',
    'requirements',
  ];
  const hex = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
  if (
    source !== `${JSON.stringify(result)}\n` ||
    JSON.stringify(Object.keys(result)) !== JSON.stringify(keys) ||
    result.schemaVersion !== 2 ||
    result.profileId !== expected.profile.profileId ||
    result.profileDigest !== expected.profileDigest ||
    !/^[0-9a-f]{40}$/.test(result.productCommit) ||
    (expected.productCommit !== undefined && result.productCommit !== expected.productCommit) ||
    !hex(result.archiveSha256) ||
    !hex(result.machineIdentityDigest) ||
    !hex(result.machineObservationDigest) ||
    typeof result.checkedAt !== 'string' ||
    Number.isNaN(Date.parse(result.checkedAt)) ||
    !['requirements-met', 'requirements-unmet', 'cannot-check'].includes(result.hardVerdict) ||
    !['met', 'unmet', 'cannot-check'].includes(result.recommendationObservation) ||
    !Array.isArray(result.requirements) ||
    result.requirements.length !== expected.profile.requirements.length ||
    result.requirements.some(
      (item, index) =>
        JSON.stringify(Object.keys(item)) !== JSON.stringify(['id', 'outcome', 'observed']) ||
        item.id !== expected.profile.requirements[index].id ||
        !['met', 'unmet', 'cannot-check'].includes(item.outcome) ||
        (item.outcome === 'cannot-check'
          ? item.observed !== null
          : !item.observed || typeof item.observed !== 'object' || Array.isArray(item.observed))
    ) ||
    result.machineObservationDigest !==
      createHash('sha256').update(JSON.stringify(result.requirements)).digest('hex') ||
    (result.hardVerdict === 'requirements-met' &&
      result.requirements.some((item) => item.outcome !== 'met')) ||
    (result.hardVerdict === 'requirements-unmet' &&
      !result.requirements.some((item) => item.outcome === 'unmet'))
  )
    throw new Error('NanoHost host-check evidence is invalid or stale.');
  return result;
}
