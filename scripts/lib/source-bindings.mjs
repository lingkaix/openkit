/** Lexical binding resolution for the storage and Main call-site censuses (M3 K3, K4).
 * Each source is bound alone by the TypeScript binder, so an identifier resolves to its nearest
 * lexical declaration (shadowing, hoisting and block scope included). Inter-file aliases,
 * reassignment and reflective calls stay outside the census.
 */
import ts from 'typescript6';

const options = {
  allowJs: true,
  noEmit: true,
  noLib: true,
  noResolve: true,
  target: ts.ScriptTarget.Latest,
  types: [],
};

/** Parses and binds one source; throws when the source does not parse. */
export function bindSource(path, text, what = 'source') {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  if (source.parseDiagnostics.length) throw new Error(`Cannot parse ${what}: ${path}`);
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (name) => (name === source.fileName ? source : undefined);
  host.fileExists = (name) => name === source.fileName;
  host.readFile = (name) => (name === source.fileName ? text : undefined);
  const program = ts.createProgram({ rootNames: [source.fileName], options, host });
  return { source, checker: program.getTypeChecker() };
}

const literal = (node) => (node && ts.isStringLiteralLike(node) ? node.text : undefined);
const nameText = (node) =>
  node && (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) ? node.text : undefined;

/**
 * Returns `origin(node)`: the alias value of an expression. `moduleKind` maps a module specifier,
 * `member` maps a property of a value, `global` maps a name with no declaration (or a declaration
 * that is not an alias), and `call` maps the result of calling a value.
 */
export function bindingOrigin(checker, { moduleKind, member, global, call = () => undefined }) {
  const resolving = new Set();
  const ofDeclaration = (declaration) => {
    if (resolving.has(declaration)) return undefined;
    resolving.add(declaration);
    try {
      if (ts.isVariableDeclaration(declaration) || ts.isParameter(declaration))
        return ts.isIdentifier(declaration.name) ? origin(declaration.initializer) : undefined;
      if (ts.isBindingElement(declaration)) {
        const pattern = declaration.parent;
        if (!ts.isObjectBindingPattern(pattern)) return undefined;
        const holder = pattern.parent;
        const base = ts.isVariableDeclaration(holder)
          ? origin(holder.initializer)
          : ts.isBindingElement(holder)
            ? ofDeclaration(holder)
            : undefined;
        return member(base, nameText(declaration.propertyName ?? declaration.name));
      }
      if (ts.isImportSpecifier(declaration)) {
        const clause = declaration.parent.parent;
        if (declaration.isTypeOnly || clause.isTypeOnly) return undefined;
        return member(
          moduleKind(literal(clause.parent.moduleSpecifier)),
          nameText(declaration.propertyName ?? declaration.name)
        );
      }
      if (ts.isImportClause(declaration))
        return declaration.isTypeOnly
          ? undefined
          : moduleKind(literal(declaration.parent.moduleSpecifier));
      if (ts.isNamespaceImport(declaration))
        return declaration.parent.isTypeOnly
          ? undefined
          : moduleKind(literal(declaration.parent.parent.moduleSpecifier));
      if (
        ts.isImportEqualsDeclaration(declaration) &&
        ts.isExternalModuleReference(declaration.moduleReference)
      )
        return moduleKind(literal(declaration.moduleReference.expression));
      return undefined;
    } finally {
      resolving.delete(declaration);
    }
  };
  const origin = (node) => {
    if (!node) return undefined;
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAwaitExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isNonNullExpression(node)
    )
      return origin(node.expression);
    if (ts.isIdentifier(node)) {
      const declaration = checker.getSymbolAtLocation(node)?.declarations?.[0];
      return (declaration && ofDeclaration(declaration)) ?? global(node.text);
    }
    if (ts.isPropertyAccessExpression(node)) return member(origin(node.expression), node.name.text);
    if (ts.isElementAccessExpression(node))
      return member(origin(node.expression), literal(node.argumentExpression));
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword)
        return moduleKind(literal(node.arguments[0]));
      const callee = origin(node.expression);
      if (callee === 'require') return moduleKind(literal(node.arguments[0]));
      if (callee === 'requireFactory') return 'require';
      return call(callee);
    }
    return undefined;
  };
  return origin;
}
