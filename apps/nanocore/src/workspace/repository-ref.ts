import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { OperationError } from '../operation-error.js';

const runGit = promisify(execFile);

/** Reads one advertised commit without cloning, shell expansion, redirects or ambient credentials. */
export async function resolveRepositoryCommit(url: string, branch?: string): Promise<string> {
  const ref = branch === undefined ? 'HEAD' : `refs/heads/${branch}`;
  try {
    const { stdout } = await runGit(
      'git',
      [
        '-c',
        'credential.helper=',
        '-c',
        'http.followRedirects=false',
        'ls-remote',
        '--exit-code',
        '--',
        url,
        ref,
      ],
      {
        cwd: '/',
        env: {
          PATH: process.env.PATH,
          LANG: 'C',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_TERMINAL_PROMPT: '0',
          GIT_ALLOW_PROTOCOL: 'https',
        },
        timeout: 15_000,
        maxBuffer: 128 * 1024,
      }
    );
    const [commit, advertisedRef, extra] = stdout.trimEnd().split('\t');
    if (/^[a-f0-9]{40}$/.test(commit ?? '') && advertisedRef === ref && extra === undefined)
      return commit!;
  } catch {
    // Git stderr can contain upstream content. Return only the bounded product error.
  }
  throw new OperationError(
    'workspace_repository_ref_unavailable',
    'The public repository or branch was unavailable.',
    422
  );
}
