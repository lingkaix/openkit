#!/usr/bin/env node
/** Install only the committed, checksum-bound runtime document reader binary. */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { verifyToolDownload } from './install-security-tools.mjs';

/** Read the committed multi-architecture runtime document reader pin manifest. */
export function documentReaderPins() {
  return JSON.parse(readFileSync(new URL('./document-reader-tools.json', import.meta.url), 'utf8'));
}

/**
 * Download, verify SHA-256 before extraction, and install the pinned document reader binary.
 *
 * @param {{ directory: string, architecture?: string, tool?: string }} options Destination and Node architecture.
 * @returns {Promise<void>} Resolves only after the verified executable is installed.
 */
export async function installDocumentReader({
  directory,
  architecture = process.arch,
  tool = 'weavon',
}) {
  if (!directory) throw Error('A document reader installation directory is required');
  const pin = documentReaderPins()[tool];
  const platform = { x64: 'amd64', arm64: 'arm64' }[architecture];
  const asset = pin?.platforms?.[platform];
  if (process.platform !== 'linux' || !asset)
    throw Error('Unsupported document reader tool or platform');
  const response = await fetch(asset.url, { signal: AbortSignal.timeout(60000) });
  if (!response.ok) throw Error(`Document reader download failed (${response.status})`);
  const bytes = Buffer.from(await response.arrayBuffer());
  verifyToolDownload(bytes, asset.sha256);
  const temporary = mkdtempSync(join(tmpdir(), 'openkit-document-reader-'));
  try {
    const archive = join(temporary, 'download');
    const binary = join(temporary, tool);
    writeFileSync(archive, bytes, { flag: 'wx' });
    const executable = execFileSync('tar', ['-xOf', archive, asset.member], {
      maxBuffer: 256 * 1024 * 1024,
      timeout: 60000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    verifyToolDownload(executable, asset.binarySha256);
    writeFileSync(binary, executable, { flag: 'wx', mode: 0o755 });
    const targetDirectory = resolve(directory);
    mkdirSync(targetDirectory, { recursive: true });
    const targetPath = join(targetDirectory, tool);
    copyFileSync(binary, targetPath);
    chmodSync(targetPath, 0o755);
    console.log(`Installed ${tool} ${pin.version} with verified SHA-256`);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

/** Install the pinned document reader binary into the requested directory. */
async function main() {
  const { values } = parseArgs({
    options: {
      directory: { type: 'string' },
    },
  });
  if (!values.directory) throw Error('Use --directory <tool-directory>');
  await installDocumentReader({ directory: values.directory });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(() => {
    console.error('Document reader installation failed; no unverified binary was installed');
    process.exitCode = 1;
  });
