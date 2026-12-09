import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { removePrivateTree, writePrivateTreeMetadata } from '@openkit/storage';
import type { PdfTextLayerLimits } from './pdf-text-layer.js';

const PDF_HEADER = Buffer.from('%PDF-');
const PDF_EOF = Buffer.from('%%EOF');

/** True when a PDF header appears within the standard leading 1024-byte window. */
function hasPdfHeader(bytes: Buffer): boolean {
  return bytes.subarray(0, 1024).includes(PDF_HEADER);
}

/** True when the input contains a PDF %%EOF marker rather than being truncated mid-stream. */
function hasPdfEofMarker(bytes: Buffer): boolean {
  return bytes.includes(PDF_EOF);
}

/** True when pdf-lib refused an encrypted document (including passwordless encryption). */
function isEncryptedError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'EncryptedPDFError' || /\bencrypted\b/iu.test(error.message))
  );
}

/** Splits only the privately staged PDF one page at a time inside this short-lived Node child. */
async function splitPages(): Promise<void> {
  const sourcePath = process.argv[2]!;
  const limits = JSON.parse(process.argv[3]!) as PdfTextLayerLimits;
  let pdfLib: typeof import('pdf-lib');
  try {
    pdfLib = await import('pdf-lib');
  } catch {
    process.exitCode = 5;
    return;
  }
  const bytes = await readFile(sourcePath);
  if (bytes.byteLength > limits.maxInputBytes) {
    process.exitCode = 4;
    return;
  }
  if (!hasPdfHeader(bytes)) {
    process.exitCode = 2;
    return;
  }
  // Silence third-party parser warnings so malformed PDFs never overflow stderr or pollute stdio JSON.
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
  let document: Awaited<ReturnType<typeof pdfLib.PDFDocument.load>>;
  try {
    document = await pdfLib.PDFDocument.load(bytes);
  } catch (error) {
    process.exitCode = error instanceof RangeError ? 4 : isEncryptedError(error) ? 3 : 2;
    return;
  }
  if (!hasPdfEofMarker(bytes)) {
    process.exitCode = 2;
    return;
  }
  const totalPages = document.getPageCount();
  if (!Number.isSafeInteger(totalPages) || totalPages < 1) {
    process.exitCode = 2;
    return;
  }
  const splitCount = Math.min(totalPages, limits.maxPages);
  process.stdout.write(`${JSON.stringify({ totalPages, splitPages: splitCount })}\n`);
  const pagePath = join(dirname(sourcePath), 'page.pdf');
  try {
    for await (const rawLine of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line === 'done') break;
      const page = Number(line);
      if (!Number.isSafeInteger(page) || page < 1 || page > splitCount) {
        process.exitCode = 2;
        return;
      }
      const single = await pdfLib.PDFDocument.create();
      const [copied] = await single.copyPages(document, [page - 1]);
      if (!copied) {
        process.exitCode = 2;
        return;
      }
      single.addPage(copied);
      const pageBytes = await single.save();
      if (pageBytes.byteLength > limits.maxInputBytes) {
        process.exitCode = 4;
        return;
      }
      await removePrivateTree(pagePath).catch(() => {});
      await writePrivateTreeMetadata(pagePath, pageBytes, () => {});
      process.stdout.write(`${JSON.stringify({ page, ok: true })}\n`);
    }
  } catch (error) {
    process.exitCode = error instanceof RangeError ? 4 : isEncryptedError(error) ? 3 : 2;
  } finally {
    await removePrivateTree(pagePath).catch(() => {});
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  void splitPages().catch(() => {
    process.exitCode = 2;
  });
}
