import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript6';

const root = fileURLToPath(new URL('../', import.meta.url));
const ownerPath = 'apps/nanocore/src/storage/workspace-lifecycle.ts';
const initializerPath = 'apps/nanocore/src/workspace-sharing.ts';
const columns = /\b(?:lifecycle_state|active_db_generation|delete_after)\b/i;
const writeSql =
  /\b(?:UPDATE(?:\s+OR\s+\w+)?|INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|DELETE\s+FROM)\s+["`[]?workspace_registry\b/i;

function* sources(directory) {
  for (const file of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, file.name);
    if (file.isDirectory()) {
      if (file.name !== 'test-support') yield* sources(path);
    } else if (/\.tsx?$/.test(file.name) && !/\.(?:test|spec|d)\.tsx?$/.test(file.name)) {
      yield path;
    }
  }
}

/** Maps each production lifecycle command site to its exact Workspace transition. */
export function checkWorkspaceLifecycleWriters(contract) {
  const expected = new Map(
    contract.transitions
      .filter(({ object }) => object === 'Workspace')
      .map((edge) => [edge.id, edge])
  );
  const central = [];
  let initialized = false;
  const sites = [];
  let mapped;
  for (const path of sources(join(root, 'apps/nanocore/src'))) {
    const name = relative(root, path);
    const body = readFileSync(path, 'utf8');
    if (!/workspace_registry|workspaceRegistry|commitWorkspaceLifecycle|const edges/.test(body))
      continue;
    const source = ts.createSourceFile(path, body, ts.ScriptTarget.Latest, true);
    const here = (node) =>
      `${name}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
    function inspect(node) {
      if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
        const statement = node.getText(source);
        if (writeSql.test(statement)) {
          if (
            /\b(?:INSERT|REPLACE)\b/i.test(statement) &&
            !/\bUPDATE\s+workspace_registry\b/i.test(statement)
          ) {
            if (
              name !== initializerPath ||
              !/VALUES \([^)]*'restoring', NULL/.test(statement) ||
              initialized
            )
              throw Error(`Unmapped Workspace lifecycle initialization at ${here(node)}`);
            initialized = true;
          } else if (/\bDELETE\s+FROM\b/i.test(statement)) {
            throw Error(`Unmapped Workspace lifecycle deletion at ${here(node)}`);
          } else if (columns.test(statement)) {
            if (name === ownerPath && /SET lifecycle_state = \?/.test(statement)) {
              central.push(here(node));
            } else if (
              name === initializerPath &&
              /SET lifecycle_state = 'active', active_db_generation = 1/.test(statement) &&
              /lifecycle_state = 'restoring' AND active_db_generation IS NULL/.test(statement)
            ) {
              sites.push({ id: 'W1', site: here(node) });
            } else {
              throw Error(`Unmapped Workspace lifecycle SQL writer at ${here(node)}`);
            }
          } else {
            const assignments = /\bSET\s+([\s\S]+?)\bWHERE\b/i.exec(statement)?.[1];
            const knownAccessFields =
              /^(?:\s*(?:status|revision|updated_at|owner_user_id)\s*=\s*[^,=]+,?)+$/i;
            if (
              name !== initializerPath ||
              !assignments ||
              !knownAccessFields.test(assignments) ||
              assignments.includes('${')
            )
              throw Error(`Unmapped Workspace registry SQL writer at ${here(node)}`);
          }
        }
      }
      if (ts.isCallExpression(node)) {
        const call = node.expression.getText(source);
        if (/^(?:.*\.)?commitWorkspaceLifecycle$/.test(call)) {
          const edge = node.arguments[2];
          if (!edge || !ts.isStringLiteral(edge) || !expected.has(edge.text))
            throw Error(`Unmapped Workspace lifecycle transition at ${here(node)}`);
          sites.push({ id: edge.text, site: here(node) });
        } else if (
          /\.(?:update|insert|delete)\(\s*(?:\w+\.)?workspaceRegistry\s*\)/.test(
            node.getText(source)
          )
        ) {
          throw Error(`Unmapped Workspace lifecycle ORM writer at ${here(node)}`);
        }
      }
      if (
        name === ownerPath &&
        ts.isVariableDeclaration(node) &&
        node.name.getText(source) === 'edges'
      ) {
        const object = node.initializer?.expression;
        if (!object || !ts.isObjectLiteralExpression(object))
          throw Error('Missing Workspace edge table');
        mapped = new Set();
        for (const property of object.properties) {
          const id = property.name?.getText(source);
          const edge = expected.get(id);
          const target = property.initializer;
          if (
            !edge ||
            mapped.has(id) ||
            !target ||
            !ts.isObjectLiteralExpression(target) ||
            !target.properties.some(
              (p) =>
                p.name.getText(source) === 'from' && p.initializer?.text === edge.from.toLowerCase()
            ) ||
            !target.properties.some(
              (p) =>
                p.name.getText(source) === 'to' && p.initializer?.text === edge.to.toLowerCase()
            )
          )
            throw Error(
              `Workspace writer edge ${id} disagrees with the contract at ${here(property)}`
            );
          mapped.add(id);
        }
      }
      ts.forEachChild(node, inspect);
    }
    inspect(source);
  }
  if (!initialized || central.length !== 1 || mapped?.size !== expected.size)
    throw Error(
      'Expected one Core Instance Manager state writer and the complete Workspace edge table'
    );
  for (const id of expected.keys()) {
    if (!sites.some((site) => site.id === id))
      throw Error(`No production Workspace lifecycle call uses ${id}`);
  }
  return sites;
}
