#!/usr/bin/env node
/**
 * Non-count Q-3 package boundary guard (CLEAN-BASE-1222 RG-B3):
 * - No package under `packages/` may import an app under `apps/` or an app workspace specifier
 *   (`@openkit/nanocore`, `@openkit/web`).
 * - Schema packages (`protocol`, `config-schema`, `app-api-schemas`, `worker-protocol`) must stay
 *   runtime-neutral (no `better-sqlite3` or `hono` imports).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript6';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGES_ROOT = join(REPO_ROOT, 'packages');
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'coverage',
  '__fixtures__',
  'test-support',
]);
const APP_SPECIFIERS = new Set(['@openkit/nanocore', '@openkit/web']);
const SCHEMA_PACKAGES = new Set([
  'protocol',
  'config-schema',
  'app-api-schemas',
  'worker-protocol',
]);
const RUNTIME_ONLY_SPECIFIERS = new Set(['better-sqlite3', 'hono']);
const RETIRED_MATERIAL_FIELDS = new Set([
  'requestIdSchema',
  'contentDigestSchema',
  'materialKindSchema',
  'materialSensitivitySchema',
]);

function collectPackageSourceFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  )) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      collectPackageSourceFiles(join(dir, entry.name), out);
    } else if (
      entry.isFile() &&
      /\.[cm]?[jt]sx?$/.test(entry.name) &&
      !/\.(?:test|spec)\.[^.]+$/.test(entry.name)
    ) {
      out.push(join(dir, entry.name));
    }
  }
  return out;
}

function inspectPackageSource(sourceFile, pkgName, errors) {
  const specifiers = [];
  const visit = (node) => {
    if (
      pkgName === 'core-client' &&
      (ts.isIdentifier(node) || ts.isStringLiteral(node)) &&
      (node.text === 'subscribeTurnEventsWithFetch' ||
        node.text === 'subscribeTurnEventsWithEventSource') &&
      ts.isDeclarationName(node)
    ) {
      errors.push(
        `${sourceFile.fileName}: ${node.text} splits Turn delivery. Use subscribeTurnEvents.`
      );
    }
    if (
      sourceFile.fileName === 'packages/app-api-schemas/src/material.ts' &&
      (ts.isIdentifier(node) || ts.isStringLiteral(node)) &&
      RETIRED_MATERIAL_FIELDS.has(node.text) &&
      ts.isDeclarationName(node)
    ) {
      errors.push(
        `${sourceFile.fileName}: replace local ${node.text} with its Protocol validator.`
      );
    }
    if (
      sourceFile.fileName === 'packages/app-api-schemas/src/goal.ts' &&
      ts.isIdentifier(node) &&
      node.text === 'optionalCardFields' &&
      ts.isDeclarationName(node)
    ) {
      errors.push(`${sourceFile.fileName}: use GoalCardOptionalFields from Protocol retained.`);
    }
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      specifiers.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return specifiers;
}

const errors = [];
if (existsSync(PACKAGES_ROOT)) {
  for (const file of collectPackageSourceFiles(PACKAGES_ROOT)) {
    const rel = relative(REPO_ROOT, file);
    const pkgName = rel.split('/')[1];
    const text = readFileSync(file, 'utf8');
    const sourceFile = ts.createSourceFile(
      rel,
      text,
      ts.ScriptTarget.Latest,
      true,
      rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    );
    for (const spec of inspectPackageSource(sourceFile, pkgName, errors)) {
      const rootPkg = spec.startsWith('@')
        ? spec.split('/').slice(0, 2).join('/')
        : spec.split('/')[0];
      if (APP_SPECIFIERS.has(rootPkg)) {
        errors.push(`${rel}: package imports app specifier "${spec}" (Q-3).`);
        continue;
      }
      if (spec.startsWith('.')) {
        const targetRel = relative(REPO_ROOT, resolve(dirname(file), spec));
        if (targetRel.startsWith('apps/')) {
          errors.push(`${rel}: package imports app path "${targetRel}" (Q-3).`);
          continue;
        }
      }
      if (SCHEMA_PACKAGES.has(pkgName) && RUNTIME_ONLY_SPECIFIERS.has(rootPkg)) {
        errors.push(`${rel}: schema package imports runtime dependency "${spec}" (Q-3).`);
      }
    }
  }
}

if (errors.length > 0) {
  for (const err of errors) console.error(err);
  process.exit(1);
}
console.log('Package boundary check passed (Q-3).');
