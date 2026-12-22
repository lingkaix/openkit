import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Node built-ins only: this file runs before any workspace package has been built.

/** Invalidates provenance before any cache restoration or distribution mutation. */
export function invalidateSourceBuildIdentity(
  outputPath = fileURLToPath(new URL('../dist/source-build-identity.json', import.meta.url))
) {
  rmSync(outputPath, { force: true });
}

/** Records only a real clean build's Git identity; unidentified or dirty builds stay unidentified. */
export function writeSourceBuildIdentity(
  repoRoot = fileURLToPath(new URL('../../../', import.meta.url)),
  outputPath = fileURLToPath(new URL('../dist/source-build-identity.json', import.meta.url))
) {
  // A failed provenance check must not leave an older build's identity behind.
  invalidateSourceBuildIdentity(outputPath);
  let sourceCommit;
  try {
    const git = (...args) =>
      execFileSync('git', ['-c', `safe.directory=${realpathSync(repoRoot)}`, ...args], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    if (realpathSync(git('rev-parse', '--show-toplevel')) !== realpathSync(repoRoot)) {
      process.stderr.write(
        'write-source-build-identity: skipped; the build root is not the Git worktree top level.\n'
      );
      return false;
    }
    sourceCommit = git('rev-parse', '--verify', 'HEAD');
    const dirty = git('status', '--porcelain', '--untracked-files=normal');
    if (!/^[a-f0-9]{40}$/.test(sourceCommit) || dirty) {
      const untracked = dirty.split('\n').filter((line) => line.startsWith('??')).length;
      process.stderr.write(
        `write-source-build-identity: skipped; dirty tree (${untracked} untracked ${untracked === 1 ? 'entry' : 'entries'}), the build stays unidentified.\n`
      );
      return false;
    }
  } catch {
    process.stderr.write(
      'write-source-build-identity: skipped; Git provenance check failed, the build stays unidentified.\n'
    );
    return false;
  }
  mkdirSync(dirname(outputPath), { recursive: true });
  const temporaryPath = `${outputPath}.${process.pid}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify({ releaseTag: null, sourceCommit })}\n`);
  renameSync(temporaryPath, outputPath);
  return true;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--invalidate') invalidateSourceBuildIdentity();
  else writeSourceBuildIdentity();
}
