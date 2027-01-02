#!/usr/bin/env node
/** Draft fresh-install release notes and assessment exclusively from Git range commits without overwriting or deleting files. */
import { closeSync, lstatSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { parseVersionTag } from './lib/release-version.mjs';
import { parseReleaseNotesInput, requiresUpgradeSection } from './release-notes.mjs';
import { command, commitAt, publicText } from './release-observe.mjs';
import { admittedTransitionFacts, isFreshInstallRelease } from './release-preflight.mjs';
import { noSecrets } from './release-safety.mjs';

function check(ok, msg) {
  if (!ok) throw Error(msg);
}
function pathExists(file) {
  try {
    return Boolean(lstatSync(file));
  } catch (e) {
    return e?.code === 'ENOENT' ? false : check(false, e.message);
  }
}
function rmCmd(paths) {
  for (const p of paths) check(!/[\0\r\n]/u.test(p), 'Control character in release-notes path');
  return `rm -- ${paths.map((p) => `'${p.replaceAll("'", "'\\''")}'`).join(' ')}`;
}
function parseRefs(raw) {
  const refs = new Map();
  for (const line of raw.split(/\r?\n/u).filter(Boolean)) {
    const m = /^([a-f0-9]{40})[ \t]+(refs\/\S+)$/u.exec(line);
    check(m, 'Malformed Git ref line');
    if (!m[2].endsWith('^{}')) refs.set(m[2], m[1]);
  }
  return refs;
}
export function prepareRelease(options = {}) {
  const [tag, prev, root] = [options.tag, options.previousTag, options.root ?? process.cwd()];
  const [env, log] = [options.env ?? process.env, options.log ?? console.log];
  check(tag && prev, 'Usage: pnpm release:prepare -- --tag <tag> --previous-tag <prev>');
  parseVersionTag(tag);
  parseVersionTag(prev);
  check(tag !== prev, 'Target and previous tag must differ; choose the next tag.');
  const guide = 'docs/cookbooks/release.md#prepare-the-release';
  check(isFreshInstallRelease(tag), `${tag} requires manual assessment under ${guide}`);
  const head = commitAt('HEAD', { cwd: root });
  const git = (args, opts) => command('git', args, { cwd: root, env, ...opts });
  const local = parseRefs(git(['for-each-ref', '--format=%(objectname) %(refname)', 'refs/tags']));
  let remoteRaw;
  try {
    const lsArgs = ['ls-remote', 'origin', 'refs/heads/main', 'refs/tags/*'];
    remoteRaw = git(lsArgs, { timeout: 30000, attempts: 3 });
  } catch {
    const hint = 'run `git ls-remote origin` to see why, then run again';
    check(false, `origin not readable after 3 attempts; ${hint}`);
  }
  const remote = parseRefs(remoteRaw);
  const hasTag = (t) => local.has(`refs/tags/${t}`) || remote.has(`refs/tags/${t}`);
  check(!hasTag(tag), `Tag ${tag} already exists; choose the next tag.`);
  const prevRef = `refs/tags/${prev}`;
  const [lPrev, rPrev] = [local.get(prevRef), remote.get(prevRef)];
  check(lPrev || !rPrev, `Tag ${prev} is remote only; run: git fetch origin ${prevRef}:${prevRef}`);
  const mismatch = `local=${lPrev ?? 'absent'}, origin=${rPrev ?? 'absent'}`;
  check(lPrev && lPrev === rPrev, `Tag ${prev} differs (${mismatch}); escalate to SUPERVISOR.`);
  const isAncestor = (sha) => {
    try {
      return Boolean(sha) && git(['rev-list', '--count', sha, '--not', head]) === '0';
    } catch {
      return false;
    }
  };
  const rMain = remote.get('refs/heads/main');
  const mergeCmd = '`git fetch origin main && git merge FETCH_HEAD`';
  check(isAncestor(rMain), `origin/main (${rMain ?? 'absent'}) ahead; run ${mergeCmd} and land.`);
  const prevCommit = git(['rev-parse', '--verify', '--end-of-options', `${lPrev}^{commit}`]);
  check(/^[a-f0-9]{40}$/u.test(prevCommit), 'Invalid peeled predecessor commit');
  check(isAncestor(prevCommit), `Tag ${prev} (${prevCommit}) not in HEAD; escalate to SUPERVISOR.`);
  const targets = [`release-notes/${tag}.manifest.json`, `release-notes/${tag}.md`];
  const present = targets.filter((r) => pathExists(join(root, r)));
  check(!present.length, `Existing target; edit or remove:\n${rmCmd(present)}`);
  const untagged = [];
  for (const n of readdirSync(join(root, 'release-notes')).sort()) {
    const m = /^(v.+)\.(?:md|manifest\.json)$/u.exec(n);
    if (m && !hasTag(m[1])) untagged.push(`release-notes/${n}`);
  }
  check(!untagged.length, `Untagged draft; remove first:\n${rmCmd(untagged)}`);
  const rawLog = git(['log', '--no-merges', '--format=%H%x00%s', `${prevCommit}..${head}`]);
  const toCommit = (l) => ({ sha: l.slice(0, 40), subject: l.slice(41) });
  const commits = rawLog ? rawLog.split('\n').map(toCommit) : [];
  const [breaking, standard, leftOut] = [[], [], []];
  for (const c of commits) {
    const m = /^([a-z]+)(?:\([^)]*\))?(!)?:\s+.+$/u.exec(c.subject);
    const keep = ['feat', 'fix', 'perf'].includes(m?.[1] ?? '');
    (m?.[2] === '!' ? breaking : keep ? standard : leftOut).push(c);
  }
  const bullets = [...breaking, ...standard].map((c) => `- ${publicText(c.subject)}`);
  if (!bullets.length) bullets.push(`- Review changes in ${prev}..${head} before landing.`);
  const [rows, nonShaIds] = [[], []];
  const planLines = options.plan ? readFileSync(options.plan, 'utf8').split(/\r?\n/u) : [];
  for (const line of planLines.filter(Boolean)) {
    const r = JSON.parse(line);
    const raw = r?.state === 'done' && typeof r.landed_sha === 'string' ? r.landed_sha : '';
    const p = raw.trim().toLowerCase();
    if (!p) continue;
    if (!/^[a-f0-9]{7,40}$/u.test(p)) nonShaIds.push(String(r.id ?? ''));
    else if (commits.filter((c) => c.sha.startsWith(p)).length > 1)
      check(false, `Ambiguous landed_sha ${p} on plan row ${r.id}`);
    else if (commits.some((c) => c.sha.startsWith(p))) rows.push(`${r.id}: ${r.title}`);
  }
  const prevRaw = git(['show', `${prevCommit}:release-notes/${prev}.md`]);
  const prevNotes = parseReleaseNotesInput(prevRaw, prev);
  const known = prevNotes.split(/^## Known issues[ \t]*\r?$/mu)[1]?.trim() || '- None.';
  const upText = 'Fresh install release. Stop Server, back up Data Root, and update CLI too.';
  const upgrade = requiresUpgradeSection(tag) ? `\n\n## Upgrade\n\n${upText}` : '';
  const draft = `## Changes since the previous candidate\n\n${bullets.join('\n')}${upgrade}\n\n## Known issues\n\n${known}\n`;
  const notesText = `${parseReleaseNotesInput(draft, tag)}\n`;
  const provenance = `${tag.toLowerCase().replace(/[^a-z0-9]+/gu, '-')}-fresh-install-assessment`;
  const [migrationFree, configurationCompatible, retainedDataCompatible] = [false, false, false];
  const manifest = { migrationFree, configurationCompatible, retainedDataCompatible, provenance };
  check(admittedTransitionFacts(manifest, tag), 'Generated manifest validation failed');
  noSecrets({ manifest, notesText });
  const mine = [];
  const createExcl = (rel, text) => {
    const fd = openSync(join(root, rel), 'wx');
    mine.push(rel);
    try {
      writeFileSync(fd, text);
    } finally {
      closeSync(fd);
    }
  };
  let writing = targets[0];
  try {
    createExcl(targets[0], `${JSON.stringify(manifest, null, 2)}\n`);
    writing = targets[1];
    createExcl(targets[1], notesText);
  } catch (e) {
    const none = 'no files created by this call';
    const note = mine.length ? `created by this call: ${mine.join(', ')}` : none;
    const act = e?.code === 'EEXIST' ? ` inspect and reconcile ${writing} before retrying.` : '';
    const fix = mine.length ? `\n${rmCmd(mine)}` : '';
    check(false, `Failed writing ${writing} (${e.code ?? e.message}; ${note});${act}${fix}`);
  }
  log(`Created ${targets[0]}, ${targets[1]} (${prev}..${head}); assess configurationCompatible.`);
  log(`Later commits: git log --no-merges ${head}..HEAD`);
  for (const c of leftOut) log(`Left out: ${c.sha.slice(0, 10)} ${publicText(c.subject)}`);
  for (const r of rows) log(`Plan row: ${r}`);
  if (nonShaIds.length) log(`Unjoined non-SHA rows: ${nonShaIds.join(', ')}`);
  return { tag, head, previousTag: prev, previousCommit: prevCommit };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [str, a] = [{ type: 'string' }, process.argv.slice(process.argv[2] === '--' ? 3 : 2)];
    const opts = { tag: str, 'previous-tag': str, plan: str };
    const { values: v } = parseArgs({ args: a, options: opts });
    prepareRelease({ tag: v.tag, previousTag: v['previous-tag'], plan: v.plan });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
