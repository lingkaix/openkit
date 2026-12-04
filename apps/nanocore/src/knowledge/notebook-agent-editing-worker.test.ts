import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { commandInputHash } from '../runtime/idempotent-command.js';
import { KnowledgeNotebook } from './notebook.js';
import { createNotebookAgentEditing } from './notebook-agent-editing.js';

/** Timer probes expose main-loop starvation in the same units as the product budget. */
async function measureEventLoopGaps<T>(operation: () => Promise<T>) {
  const gaps: number[] = [];
  let last = performance.now();
  let probing = true;
  const probe = () => {
    const now = performance.now();
    gaps.push(now - last);
    last = now;
    if (probing) setTimeout(probe, 5);
  };
  setTimeout(probe, 5);
  await sleep(10);
  try {
    const result = await operation();
    await sleep(20);
    return { result, gaps };
  } finally {
    probing = false;
  }
}

function percentile(sorted: readonly number[], ratio: number) {
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1)] ?? 0;
}

/** One near-cap page makes the scan worst-case while staying inside the 2 MiB file limit. */
function largeNotebookFile() {
  const line = `999999-${'x'.repeat(4088)}\n`;
  const target = 2 * 1024 * 1024 - 64;
  return line.repeat(Math.floor(target / Buffer.byteLength(line)));
}

/** One immutable base supplies selected files; omitted members never enter the virtual tree. */
function fixture(extraFiles: Readonly<Record<string, string>> = {}, lifetimeMs = 20_000) {
  const root = mkdtempSync(join(tmpdir(), 'notebook-agent-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const notebook = new KnowledgeNotebook({ repositoryPath: join(root, 'notebook.git') });
  const baseRevision = notebook.initialize({
    files: { 'omitted.md': 'Unadmitted bytes.', ...extraFiles },
    metadata: {
      summary: 'Create',
      changeRequest: { requestId: randomUUID(), inputDigest: commandInputHash('create') },
      producer: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      authority: { kind: 'direct', instructionReference: 'fixture' },
      sourceReferences: [],
    },
  });
  const files = notebook.readRevision(baseRevision, ['index.md', ...Object.keys(extraFiles)]).files;
  const submit = vi.fn(async (_edit: unknown) => ({ outcome: 'review_required' }));
  const controller = new AbortController();
  onTestFinished(() => controller.abort());
  const editor = createNotebookAgentEditing({
    notebook,
    baseRevision,
    requestId: randomUUID(),
    files,
    signal: controller.signal,
    deadlineMs: Date.now() + lifetimeMs,
    revalidate: vi.fn(),
    submit,
  });
  return { editor, controller };
}

describe('off-loop notebook Agent editing worker', () => {
  it('keeps the NanoCore main loop inside budget while a worst-case bounded awk scan runs', async () => {
    const content = largeNotebookFile();
    const extraFiles: Record<string, string> = {};
    const names: string[] = [];
    for (let index = 0; index < 16; index++) {
      const name = `big${index}.md`;
      names.push(name);
      extraFiles[name] = content;
    }
    const f = fixture(extraFiles);
    const { result, gaps } = await measureEventLoopGaps(() =>
      f.editor.workspaceUpdate({
        script: `total=0; for f in ${names.join(' ')}; do n=$(awk '{n+=length($0)} END{print n}' "$f"); total=$((total+n)); done; echo $total`,
      })
    );
    const sorted = [...gaps].sort((a, b) => a - b);
    const metrics = {
      samples: sorted.length,
      p99Ms: percentile(sorted, 0.99),
      p999Ms: percentile(sorted, 0.999),
      maxMs: sorted.at(-1) ?? 0,
    };
    console.info(`notebook-script-main-loop ${JSON.stringify(metrics)}`);
    expect(result.exitCode).toBe(0);
    expect(Number(result.stdout)).toBeGreaterThan(33_000_000);
    expect(metrics.p99Ms).toBeLessThanOrEqual(20);
    expect(metrics.p999Ms).toBeLessThanOrEqual(50);
    expect(metrics.maxMs).toBeLessThanOrEqual(100);
  }, 15_000);

  it('stops a running script at the Turn deadline with the existing limit refusal', async () => {
    const big = largeNotebookFile();
    const repeated = Array.from({ length: 8 }, () => 'big0.md').join(' ');
    const f = fixture({ 'big0.md': big }, 300);
    const started = performance.now();
    const error = await f.editor
      .workspaceUpdate({ script: `awk '{n+=length($0)} END{print n}' ${repeated}` })
      .catch((failure: unknown) => failure);
    expect(error).toMatchObject({
      code: 'invalid_request',
      diagnostics: ['notebook.script_limit_exceeded'],
    });
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('aborts a running script and closes the editing workspace', async () => {
    const big = largeNotebookFile();
    const f = fixture({ 'big0.md': big });
    const started = performance.now();
    const running = f.editor.workspaceUpdate({
      script: "awk '{n+=length($0)} END{print n}' big0.md",
    });
    setTimeout(() => f.controller.abort(), 25).unref();
    await expect(running).rejects.toMatchObject({ name: 'AbortError' });
    expect(performance.now() - started).toBeLessThan(1_000);
    await expect(f.editor.workspaceUpdate({ script: 'printf later' })).rejects.toMatchObject({
      name: 'AbortError',
    });
  });
});
