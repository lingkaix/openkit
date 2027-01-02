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
