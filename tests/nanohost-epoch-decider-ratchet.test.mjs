import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript6';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const soleOwner = 'apps/nanocore/src/runtime/nanohost-physical-epoch.ts';
const excludedDirectories =
  /^(?:node_modules|dist|build|coverage|tests?|test-support|fixtures?|__tests__|__fixtures__|e2e)$/;
const checkedProtocolCallees = new Set(['isEntityId', 'entityIdPattern']);
const stringPrefixChecks = new Set(['startsWith', 'includes', 'indexOf']);

/** Extracts a static string value when the expression is a string or no-substitution template literal. */
function staticString(node) {
  if (!node) return undefined;
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) {
    return staticString(node.expression);
  }
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    return node.head.text + node.templateSpans.map((span) => span.literal.text).join('');
  }
  return undefined;
}

/** Lists AST-verified direct `hepoch` validation or pattern checks in one source file. */
export function directHepochCheckSites(path, text) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  if (source.parseDiagnostics.length) throw new Error(`Cannot parse ${path}`);
  const aliases = new Map();
  const namespaceAliases = new Set();

  const recordImportBinding = (localName, importedName) => {
    if (checkedProtocolCallees.has(importedName)) aliases.set(localName, importedName);
  };

  const collectImports = (node) => {
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
      const named = node.importClause?.namedBindings;
      if (named && ts.isNamespaceImport(named)) {
        namespaceAliases.add(named.name.text);
      } else if (named && ts.isNamedImports(named)) {
        for (const element of named.elements) {
          if (!element.isTypeOnly) {
            recordImportBinding(element.name.text, element.propertyName?.text ?? element.name.text);
          }
        }
      }
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer &&
      ts.isCallExpression(node.initializer)
    ) {
      for (const element of node.name.elements) {
        if (ts.isIdentifier(element.name)) {
          recordImportBinding(
            element.name.text,
            element.propertyName && ts.isIdentifier(element.propertyName)
              ? element.propertyName.text
              : element.name.text
          );
        }
      }
    }
    ts.forEachChild(node, collectImports);
  };
  collectImports(source);

  const sites = [];
  const addSite = (node, kind) => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
    sites.push({ path, line: line + 1, kind });
  };

  const calleeKind = (expression) => {
    if (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression)) {
      return calleeKind(expression.expression);
    }
    if (ts.isIdentifier(expression)) {
      if (checkedProtocolCallees.has(expression.text)) return expression.text;
      return aliases.get(expression.text);
    }
    if (ts.isPropertyAccessExpression(expression)) {
      if (checkedProtocolCallees.has(expression.name.text)) return expression.name.text;
      if (
        ts.isIdentifier(expression.expression) &&
        namespaceAliases.has(expression.expression.text) &&
        checkedProtocolCallees.has(expression.name.text)
      ) {
        return expression.name.text;
      }
    }
    if (ts.isElementAccessExpression(expression)) {
      const name = staticString(expression.argumentExpression);
      if (name && checkedProtocolCallees.has(name)) return name;
    }
    return undefined;
  };

  const visit = (node) => {
    if (ts.isRegularExpressionLiteral(node) && /hepoch_/i.test(node.text)) {
      addSite(node, 'regex-literal');
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const expr = node.expression;
      const protocolKind = calleeKind(expr);
      if (protocolKind && staticString(node.arguments?.[0]) === 'hepoch') {
        addSite(node, protocolKind);
      } else if (
        ts.isIdentifier(expr) &&
        expr.text === 'RegExp' &&
        /hepoch_/i.test(staticString(node.arguments?.[0]) ?? '')
      ) {
        addSite(node, 'RegExp');
      } else if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(expr) &&
        stringPrefixChecks.has(expr.name.text) &&
        staticString(node.arguments?.[0]) === 'hepoch_'
      ) {
        addSite(node, `string.${expr.name.text}`);
      }
    }
    if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
        node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken ||
        node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken) &&
      (staticString(node.left) === 'hepoch_' || staticString(node.right) === 'hepoch_')
    ) {
      addSite(node, 'prefix-equality');
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return sites;
}

/** Walks NanoCore production sources and returns every direct `hepoch` check site. */
export function scanNanoCoreDirectHepochChecks(root) {
  const resolvedRoot = resolve(root);
  const srcRoot = join(resolvedRoot, 'apps/nanocore/src');
  const results = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    )) {
      const fullPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!excludedDirectories.test(entry.name)) walk(fullPath);
        continue;
      }
      if (
        !entry.isFile() ||
        !/\.[cm]?[jt]sx?$/.test(entry.name) ||
        /\.(?:test|spec)\.[^.]+$/.test(entry.name)
      ) {
        continue;
      }
      const relPath = relative(resolvedRoot, fullPath).split('\\').join('/');
      results.push(...directHepochCheckSites(relPath, readFileSync(fullPath, 'utf8')));
    }
  };
  walk(srcRoot);
  return results;
}

test('detects direct hepoch checks across protocol, regex and prefix forms while ignoring comments and allocations', () => {
  const sites = directHepochCheckSites(
    'apps/nanocore/src/runtime/probe.ts',
    `
      import * as protocol from '@openkit/protocol';
      import { isEntityId as checkId, entityIdPattern as patternOf, allocateEntityId } from '@openkit/protocol';
      isEntityId('hepoch', candidate);
      checkId('hepoch', candidate);
      protocol.isEntityId('hepoch', candidate);
      protocol['entityIdPattern']('hepoch');
      patternOf('hepoch');
      const re = /^hepoch_[0-9a-f-]+$/;
      const dyn = new RegExp('^hepoch_');
      candidate.startsWith('hepoch_');
      candidate.slice(0, 7) === 'hepoch_';
      // isEntityId('hepoch', ignored) /^hepoch_/
      const prose = "isEntityId('hepoch', ignored)";
      isEntityId('sbxi', candidate);
      allocateEntityId('hepoch');
    `
  );
  assert.deepEqual(
    sites.map((site) => site.kind),
    [
      'isEntityId',
      'isEntityId',
      'isEntityId',
      'entityIdPattern',
      'entityIdPattern',
      'regex-literal',
      'RegExp',
      'string.startsWith',
      'prefix-equality',
    ]
  );
});

test('only nanohost-physical-epoch.ts checks a hepoch id directly in NanoCore production code', () => {
  const sites = scanNanoCoreDirectHepochChecks(repoRoot);
  const ownerSites = sites.filter((site) => site.path === soleOwner);
  const bypassSites = sites.filter((site) => site.path !== soleOwner);
  assert.ok(ownerSites.length >= 1, `Expected ${soleOwner} to own the single direct hepoch check.`);
  assert.deepEqual(
    bypassSites,
    [],
    `Found direct hepoch checks outside ${soleOwner}: ${bypassSites
      .map((site) => `${site.path}:${site.line} (${site.kind})`)
      .join(', ')}`
  );
});

test('a new production file checking a hepoch id directly fails the census until removed', () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-hepoch-ratchet-'));
  const put = (relPath, content) => {
    const absPath = join(root, relPath);
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, content);
    return absPath;
  };
  try {
    put(
      soleOwner,
      "import { isEntityId } from '@openkit/protocol'; export const ok = (v: unknown) => isEntityId('hepoch', v);\n"
    );
    const clean = scanNanoCoreDirectHepochChecks(root);
    assert.deepEqual(
      clean.filter((site) => site.path !== soleOwner),
      []
    );
    const bypassFile = put(
      'apps/nanocore/src/storage/bypass.ts',
      "import { isEntityId } from '@openkit/protocol'; export const bad = (v: unknown) => isEntityId('hepoch', v);\n"
    );
    const failed = scanNanoCoreDirectHepochChecks(root).filter((site) => site.path !== soleOwner);
    assert.deepEqual(failed, [
      { path: 'apps/nanocore/src/storage/bypass.ts', line: 1, kind: 'isEntityId' },
    ]);
    rmSync(bypassFile, { force: true });
    assert.deepEqual(
      scanNanoCoreDirectHepochChecks(root).filter((site) => site.path !== soleOwner),
      []
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
