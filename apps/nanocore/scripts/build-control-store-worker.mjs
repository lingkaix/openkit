import { readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, extname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const appRoot = fileURLToPath(new URL('..', import.meta.url));
const storageOutput = join(appRoot, 'dist', 'storage');
const nativePackages = ['better-sqlite3', '@napi-rs/canvas'];
const pdfEntry = 'pdfjs-dist/legacy/build/pdf.mjs';

/**
 * Builds one shipped native worker entry with a single internal module instance.
 *
 * @param {{
 *   entryPoint: string;
 *   outfile: string;
 *   allowPdfDynamicImport?: boolean;
 * }} options Build parameters.
 */
async function buildNativeWorkerBundle({ entryPoint, outfile, allowPdfDynamicImport = false }) {
  const result = await build({
    absWorkingDir: appRoot,
    entryPoints: [entryPoint],
    outfile,
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    sourcemap: true,
    keepNames: true,
    metafile: true,
    // JSONC's public ESM surface avoids its UMD runtime-relative require calls.
    mainFields: ['module', 'main'],
    external: nativePackages,
    banner: {
      js: "import { createRequire as nativeRequire } from 'node:module'; const require = nativeRequire(import.meta.url);",
    },
    logOverride: {
      'unsupported-dynamic-import': 'error',
      'unsupported-require-call': 'error',
    },
    plugins: [
      {
        name: 'native-worker-resource-bases',
        setup(builder) {
          if (allowPdfDynamicImport) {
            builder.onResolve({ filter: /^pdfjs-dist\// }, (args) => {
              if (args.kind !== 'dynamic-import' || args.path !== pdfEntry) {
                throw new Error(
                  'The native worker must keep the PDF engine on its dynamic branch.'
                );
              }
              return { path: args.path, external: true };
            });
          }
          builder.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, (args) => {
            const contents = readFileSync(args.path, 'utf8');
            if (!contents.includes('import.meta.url')) return;
            const sourceRoot = join(appRoot, 'src') + sep;
            if (!args.path.startsWith(sourceRoot)) {
              throw new Error(`Native worker resource base is not owned by NanoCore: ${args.path}`);
            }
            const sourcePath = relative(join(appRoot, 'src'), args.path);
            const distPath = join(appRoot, 'dist', sourcePath.replace(/\.[cm]?tsx?$/, '.js'));
            const modulePath = relative(storageOutput, distPath).split(sep).join('/');
            const base = JSON.stringify(
              modulePath.startsWith('.') ? modulePath : `./${modulePath}`
            );
            // Each original file keeps its dist-relative resource base after flattening.
            // Internal import() calls remain esbuild-owned and are not externalized.
            return {
              contents: contents.replace(
                /\bimport\.meta\.url\b/g,
                `new URL(${base}, import.meta.url).href`
              ),
              loader: extname(args.path) === '.ts' ? 'ts' : 'js',
              resolveDir: dirname(args.path),
            };
          });
        },
      },
    ],
  });
  for (const inputPath of Object.keys(result.metafile.inputs)) {
    if (inputPath.includes('models-dev-catalog')) {
      throw new Error(`Native worker bundle must not include models-dev-catalog: ${inputPath}`);
    }
    if (inputPath.endsWith('/lib/store.ts') || inputPath === 'src/lib/store.ts') {
      throw new Error(`Native worker bundle must not include lib/store.ts: ${inputPath}`);
    }
    if (inputPath.includes('packages/app-api-schemas/')) {
      throw new Error(
        `Native worker bundle must not include @openkit/app-api-schemas: ${inputPath}`
      );
    }
  }
  for (const output of Object.values(result.metafile.outputs)) {
    for (const dependency of output.imports) {
      if (
        !dependency.external ||
        isBuiltin(dependency.path) ||
        nativePackages.includes(dependency.path) ||
        (allowPdfDynamicImport &&
          dependency.kind === 'dynamic-import' &&
          dependency.path === pdfEntry)
      ) {
        continue;
      }
      throw new Error(`Native worker bundle has an unowned external import: ${dependency.path}`);
    }
  }
}

await Promise.all([
  buildNativeWorkerBundle({
    entryPoint: 'src/storage-worker-entry.ts',
    outfile: join(storageOutput, 'storage-worker-entry.bundle.mjs'),
    allowPdfDynamicImport: true,
  }),
  buildNativeWorkerBundle({
    entryPoint: 'src/storage/file-worker-entry.ts',
    outfile: join(storageOutput, 'file-worker-entry.bundle.mjs'),
  }),
]);
