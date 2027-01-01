#!/usr/bin/env node
/**
 * Rule: a browser spec under `apps/web/e2e` may only look for a text that something can still show.
 *
 * The check knows the screen of a spec from `goto` of a fixed address until the first step that is
 * more than a look at the page. Then only the modules of that screen and of the shell supply texts.
 * Otherwise the whole Web does. In both cases these supply texts too:
 * - the spec, its helpers and the test support that it imports: names, answers, files;
 * - NanoCore, except a message of a refusal catalog that `projectOperationFailure` keeps from people.
 * A composed text (`View version {n}`) supplies a text when its open parts hold known values.
 *
 * This is a fast lead and not the gate: the browser run stays the gate. So the check accepts each
 * case that it cannot judge, and it cannot see:
 * - an old text that another file still has, while the screen is unknown;
 * - a server message that is worded where the error is made, and that the Web does not show;
 * - a change of case only, or of an open part to another known text;
 * - an old text that the spec also uses as data, or gives to a helper function;
 * - a wrong role, state or order.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript6';

const SPECS = 'apps/web/e2e';
const WEB = 'apps/web/src';
const ROUTES = `${WEB}/app/routes.tsx`;
const SURFACES = `${WEB}/app/surfaces.ts`;
const SERVER = 'apps/nanocore/src';
const REFUSAL_RULE = 'packages/app-api-schemas/src/operation-failure.ts';
const PACKAGES = ['app-api-schemas', 'core-client', 'knowledge-ui', 'protocol'];

/** Stands for a part of a text that only the running program knows. */
const HOLE = '\uFFFC';
/** Stands between two parts of a page that no reader sees as one text. */
const BREAK = '\n';
const INLINE = new Set('a b code em i kbd mark small span strong sub sup time Link'.split(' '));
const MAX_ALTERNATIVES = 32;
const MAX_HOLES = 8;
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'dist', '__fixtures__']);
const TEST_FILE = /\.(?:test|spec|probe)\.tsx?$|\/(?:test|test-support)\/|fixtures?\.tsx?$/;
const LOCATORS = new Set([
  'getByText',
  'getByLabel',
  'getByPlaceholder',
  'getByTitle',
  'getByAltText',
]);
/** Text matchers, and whether the whole text must be equal. */
const MATCHERS = new Map([
  ['toHaveText', true],
  ['toHaveAccessibleName', true],
  ['toContainText', false],
]);

const clean = (text) => text.replace(/\s+/g, ' ').trim();
const LETTER = /[\p{L}\p{N}]/u;
const hasLetter = (text) => /\p{L}/u.test(text);
const named = (object, name) =>
  object && ts.isObjectLiteralExpression(object)
    ? object.properties.find((entry) => entry.name && nameOf(entry.name) === name)?.initializer
    : undefined;
const nameOf = (node) =>
  ts.isIdentifier(node) || ts.isStringLiteralLike(node) ? node.text : undefined;

function sourceFiles(directory) {
  if (!existsSync(directory)) throw new Error(`Missing source directory: ${directory}`);
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return SKIPPED_DIRECTORIES.has(entry.name) ? [] : sourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [path] : [];
  });
}

const combine = (parts) => {
  const all = parts.reduce(
    (heads, tails) => heads.flatMap((head) => tails.map((tail) => head + tail)),
    ['']
  );
  return all.length > MAX_ALTERNATIVES ? [HOLE] : [...new Set(all)];
};

const ENTITIES = { amp: '&', apos: "'", gt: '>', lt: '<', nbsp: ' ', quot: '"' };

/** JSX drops line breaks and indentation, but keeps the spaces inside a line. */
const jsxText = (text) =>
  text
    .split('\n')
    .map((line, index, lines) => {
      const start = index ? line.trimStart() : line;
      return index < lines.length - 1 ? start.trimEnd() : start;
    })
    .filter(Boolean)
    .join(' ')
    .replace(/&(\w+);/g, (entity, name) => ENTITIES[name] ?? entity);

/** Every text that an expression can become, with a hole for each unknown part. */
function textsOf(node) {
  if (ts.isStringLiteralLike(node)) return [node.text.replace(/\{\w+\}/g, HOLE)];
  if (ts.isNumericLiteral(node)) return [node.text];
  if (ts.isJsxText(node)) return [jsxText(node.text)];
  if (ts.isJsxExpression(node)) return node.expression ? textsOf(node.expression) : [''];
  if (ts.isJsxElement(node) || ts.isJsxFragment(node))
    return combine(
      node.children.map((child) =>
        ts.isJsxElement(child) && !INLINE.has(child.openingElement.tagName.getText())
          ? [BREAK]
          : textsOf(child)
      )
    );
  if (node.kind === ts.SyntaxKind.NullKeyword || node.kind === ts.SyntaxKind.FalseKeyword)
    return [''];
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node))
    return textsOf(node.expression);
  if (ts.isTemplateExpression(node))
    return combine([
      [node.head.text],
      ...node.templateSpans.flatMap((span) => [textsOf(span.expression), [span.literal.text]]),
    ]);
  if (ts.isConditionalExpression(node))
    return [...new Set([...textsOf(node.whenTrue), ...textsOf(node.whenFalse)])];
  if (ts.isElementAccessExpression(node) && ts.isObjectLiteralExpression(node.expression))
    return node.expression.properties.flatMap((entry) =>
      entry.initializer ? textsOf(entry.initializer) : [HOLE]
    );
  if (ts.isBinaryExpression(node)) {
    const { kind } = node.operatorToken;
    if (kind === ts.SyntaxKind.PlusToken) {
      const sides = [textsOf(node.left), textsOf(node.right)];
      return sides.flat().some(hasLetter) ? combine(sides) : [HOLE];
    }
    if (kind === ts.SyntaxKind.AmpersandAmpersandToken) return ['', ...textsOf(node.right)];
    if (kind === ts.SyntaxKind.QuestionQuestionToken || kind === ts.SyntaxKind.BarBarToken)
      return [...new Set([...textsOf(node.left), ...textsOf(node.right)])];
  }
  return [HOLE];
}

/** Reads the texts that a regular expression can match, with a hole for each open part. */
function textsOfPattern(literal) {
  const pattern = literal.slice(1, literal.lastIndexOf('/'));
  let at = 0;
  const choice = () => {
    const branches = [];
    do {
      const parts = [];
      while (at < pattern.length && pattern[at] !== '|' && pattern[at] !== ')') parts.push(atom());
      branches.push(...combine(parts));
    } while (pattern[at] === '|' && ++at);
    return branches;
  };
  const atom = () => {
    let texts;
    const char = pattern[at++];
    if (char === '(') {
      const look = /^\?(?:<?[=!])/.exec(pattern.slice(at));
      at += /^\?(?:<?[=!]|:|<\w+>)/.exec(pattern.slice(at))?.[0].length ?? 0;
      texts = choice();
      at++;
      if (look) texts = [''];
    } else if (char === '[') {
      while (at < pattern.length && pattern[at] !== ']') at += pattern[at] === '\\' ? 2 : 1;
      at++;
      texts = [HOLE];
    } else if (char === '\\') {
      const escaped = pattern[at++];
      texts = /[bB]/.test(escaped) ? [''] : /\w/.test(escaped) ? [HOLE] : [escaped];
      if (escaped === 's') texts = [' '];
    } else texts = char === '^' || char === '$' ? [''] : char === '.' ? [HOLE] : [char];
    const count = /^(?:[*+?]|\{\d+(?:,\d*)?\})\??/.exec(pattern.slice(at))?.[0];
    if (!count) return texts;
    at += count.length;
    if (count[0] === '?') return ['', ...texts];
    return texts.length === 1 && texts[0] === ' ' ? texts : [HOLE];
  };
  return choice();
}

const isTextNode = (node) =>
  ts.isStringLiteralLike(node) ||
  ts.isTemplateExpression(node) ||
  ts.isJsxText(node) ||
  ts.isJsxElement(node) ||
  ts.isJsxFragment(node) ||
  (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken);

/** All texts of one source, without module names, class names and the nodes that `skip` names. */
function producedTexts(source, skip = () => false) {
  const texts = new Set();
  const visit = (node) => {
    if (skip(node) || ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (ts.isJsxAttribute(node) && nameOf(node.name) === 'className') return;
    if (isTextNode(node))
      for (const text of textsOf(node)
        .flatMap((whole) => whole.split('\n'))
        .map(clean))
        if (LETTER.test(text) || (text.includes(HOLE) && /[^\s\uFFFC]/.test(text))) texts.add(text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return texts;
}

const tokens = (text) => text.toLowerCase().match(/[\p{L}\p{N}]+|[^\s\p{L}\p{N}]/gu) ?? [];

/** Index of texts. A composed text is found through the words around its holes. */
function indexOf(texts) {
  const composed = new Map();
  for (const text of texts) {
    const parts = text.split(HOLE);
    // The text of a whole page has its own smaller parts, and its many holes would fit anything.
    if (parts.length === 1 || parts.length > MAX_HOLES + 1) continue;
    for (const token of new Set(parts.flatMap(tokens)))
      if (composed.has(token)) composed.get(token).push(parts);
      else composed.set(token, [parts]);
  }
  return { lower: texts, joined: `\n${[...texts].join('\n')}\n`, composed };
}

/** The texts of some sources. Case does not count, except where two blocks of a page meet. */
function corpus(sets) {
  const texts = new Set(sets.flatMap((set) => [...set]));
  return { texts, ...indexOf(new Set([...texts].map((text) => text.toLowerCase()))) };
}

const insideWord = (text, at) => LETTER.test(text[at - 1] ?? '') && LETTER.test(text[at] ?? '');

/**
 * True when `parts`, with a known value in each hole between them, shows `text`. `whole` asks for
 * the complete composed text. Otherwise the text can begin and end at any word of it. `isValue`
 * gets a value, and the side where the text can have cut it.
 */
function fits(parts, text, whole, isValue) {
  const last = parts.length - 1;
  /** `rest` begins in the hole before part `next`; `proven` after a fixed part that is not a space. */
  const inHole = (rest, next, proven) => {
    const part = parts[next];
    const atEnd = whole ? next === last && !part : true;
    if (proven && atEnd && isValue(rest, whole ? '' : 'end')) return true;
    if (!part) return false;
    for (let at = rest.indexOf(part); at >= 0; at = rest.indexOf(part, at + 1))
      if (isValue(rest.slice(0, at), proven || whole ? '' : 'start'))
        if (after(rest.slice(at + part.length), next, proven || !!part.trim())) return true;
    if (whole) return false;
    for (let size = Math.min(part.length - 1, rest.length); size > 0; size--)
      if (rest.endsWith(part.slice(0, size)) && !insideWord(part, size))
        if (proven || part.slice(0, size).trim())
          if (isValue(rest.slice(0, rest.length - size), proven ? '' : 'start')) return true;
    return false;
  };
  const after = (rest, index, proven) =>
    rest ? index < last && inHole(rest, index + 1, proven) : proven && (!whole || index === last);
  if (whole)
    return parts[0]
      ? text.startsWith(parts[0]) && after(text.slice(parts[0].length), 0, !!parts[0].trim())
      : inHole(text, 1, false);
  return parts.some((part, index) => {
    if (index && inHole(text, index, false)) return true;
    for (let from = 0; from < part.length; from++)
      if (text.startsWith(part.slice(from)) && !insideWord(part, from) && part.slice(from).trim())
        if (after(text.slice(part.length - from), index, true)) return true;
    return false;
  });
}

/** Answers whether the product and the data of a spec together can show a text. */
function evidence(product, data) {
  const corpora = [...product, data];
  const answers = new Map();
  const values = new Map();
  /**
   * A value in a hole: a number, an unknown part, a complete text, a part of the data of the spec,
   * a list of these, or one more composed text. A cut value can also be the first or the last words
   * of a text.
   */
  const isValue = (part, cut, depth) => {
    const value = clean(part).replace(/^["“(]+|[)”"]+$/g, '');
    if (!hasLetter(value)) return true;
    const key = `${cut}${depth}${value}`;
    const edge = cut === 'end' ? `\n${value} ` : ` ${value}\n`;
    if (!values.has(key))
      values.set(
        key,
        corpora.some((entry) => entry.lower.has(value)) ||
          data.joined.includes(value) ||
          (cut && value.includes(' ') && corpora.some((entry) => entry.joined.includes(edge))) ||
          (value.includes(', ') && value.split(', ').every((item) => isValue(item, '', 0))) ||
          (depth > 0 && composes(value, !cut, depth - 1))
      );
    return values.get(key);
  };
  const composes = (text, whole, depth) => {
    const words = new Set(tokens(text));
    return corpora.some((entry) => {
      const candidates = new Set([...words].flatMap((word) => entry.composed.get(word) ?? []));
      // Around punctuation alone, `{name}: {choice}`, both values must be complete.
      return [...candidates].some((parts) => {
        const fixed = parts.some(hasLetter);
        return fits(parts, text, whole, (part, cut) => isValue(part, fixed ? cut : '', depth));
      });
    });
  };
  const shows = (text, whole) => {
    if (!hasLetter(text)) return true;
    const key = `${whole}${text}`;
    if (!answers.has(key)) {
      const lower = text.toLowerCase();
      // Two blocks of a page can meet without a space: `OfflineYou are seeing`.
      const meets = ({ index }) =>
        corpora.some((entry) => entry.texts.has(text.slice(0, index))) &&
        shows(text.slice(index), false);
      answers.set(
        key,
        corpora.some((entry) => (whole ? entry.lower.has(lower) : entry.joined.includes(lower))) ||
          composes(lower, whole, 2) ||
          (!whole && [...text.matchAll(/(?<=\p{Ll})(?=\p{Lu})/gu)].some(meets))
      );
    }
    return answers.get(key);
  };
  return shows;
}

/** Parsed sources, module links and page scopes of one repository tree. */
class Tree {
  constructor(root) {
    this.root = root;
    this.sources = new Map();
    this.texts = new Map();
  }

  parse(path) {
    if (!this.sources.has(path)) {
      const kind = path.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
      const text = readFileSync(path, 'utf8');
      const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind);
      if (source.parseDiagnostics.length) throw new Error(`Cannot parse ${this.name(path)}`);
      this.sources.set(path, source);
    }
    return this.sources.get(path);
  }

  name(path) {
    return relative(this.root, path).split(sep).join('/');
  }

  produced(path) {
    if (!this.texts.has(path)) this.texts.set(path, producedTexts(this.parse(path)));
    return this.texts.get(path);
  }

  /** The place of the checkout itself must not count. */
  isTest(path) {
    return TEST_FILE.test(this.name(path));
  }

  production(directory) {
    return sourceFiles(join(this.root, directory)).filter((path) => !this.isTest(path));
  }

  /** The file behind a relative module name. */
  module(from, specifier) {
    if (!specifier.startsWith('.')) return undefined;
    const base = resolve(dirname(from), specifier).replace(/\.js$/, '');
    return [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      join(base, 'index.ts'),
      join(base, 'index.tsx'),
    ].find((path) => /\.tsx?$/.test(path) && existsSync(path));
  }

  /** Modules that one module loads. A name from an index file leads to the file that declares it. */
  links(path) {
    const found = new Map();
    const follow = (from, specifier, name) => {
      const target = this.module(from, specifier);
      if (!target) return;
      const forward = this.parse(target).statements.find(
        (entry) =>
          ts.isExportDeclaration(entry) &&
          entry.moduleSpecifier &&
          entry.exportClause &&
          ts.isNamedExports(entry.exportClause) &&
          entry.exportClause.elements.some((element) => element.name.text === name)
      );
      if (!forward) return found.set(name ?? specifier, target);
      const element = forward.exportClause.elements.find((entry) => entry.name.text === name);
      follow(target, forward.moduleSpecifier.text, (element.propertyName ?? element.name).text);
    };
    const visit = (node) => {
      if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
        const bindings = node.importClause?.namedBindings;
        if (bindings && ts.isNamedImports(bindings))
          for (const entry of bindings.elements)
            follow(path, node.moduleSpecifier.text, (entry.propertyName ?? entry.name).text);
        if (!bindings || !ts.isNamedImports(bindings) || node.importClause.name)
          follow(path, node.moduleSpecifier.text);
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly)
        follow(path, node.moduleSpecifier.text);
      else if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        ts.isStringLiteralLike(node.arguments[0])
      )
        follow(path, node.arguments[0].text);
      ts.forEachChild(node, visit);
    };
    visit(this.parse(path));
    return found;
  }

  /** Every module that the start modules load, without the names that `cut` refuses. */
  reach(starts, cut = () => false) {
    const seen = new Set();
    const queue = [...starts];
    for (let path = queue.pop(); path; path = queue.pop()) {
      if (seen.has(path)) continue;
      seen.add(path);
      for (const [name, target] of this.links(path)) if (!cut(path, name)) queue.push(target);
    }
    return seen;
  }

  /** Maps each address with one imported screen to that screen. */
  screens() {
    const routes = join(this.root, ROUTES);
    const surfaces = join(this.root, SURFACES);
    if (!existsSync(routes) || !existsSync(surfaces)) throw new Error(`Missing ${ROUTES}`);
    const links = this.links(routes);
    const components = new Map();
    const screens = new Map();
    const visit = (source, run) => {
      const each = (node) => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer)
          run(node.name.text, node.initializer);
        ts.forEachChild(node, each);
      };
      each(source);
    };
    visit(this.parse(routes), (name, value) => {
      if (name !== 'SURFACE_ELEMENTS' || !ts.isObjectLiteralExpression(value)) return;
      for (const entry of value.properties)
        if (ts.isPropertyAssignment(entry) && ts.isJsxSelfClosingElement(entry.initializer))
          components.set(nameOf(entry.name), entry.initializer.tagName.getText());
    });
    visit(this.parse(surfaces), (name, value) => {
      if (name !== 'SURFACES' || !ts.isArrayLiteralExpression(value)) return;
      for (const entry of value.elements) {
        const [id, path] = ['id', 'path'].map((key) => named(entry, key)?.text);
        const component = components.get(id);
        if (path && !named(entry, 'accountSection') && links.has(component))
          screens.set(path, component);
      }
    });
    if (!screens.size) throw new Error(`${ROUTES} and ${SURFACES} name no screen`);
    return { routes, links, screens, components: new Set(components.values()) };
  }
}

/** Receiver of a call chain: `page` in `page.getByRole(…).filter(…)`. */
function receiver(node) {
  let base = node;
  while (ts.isCallExpression(base) || ts.isPropertyAccessExpression(base)) base = base.expression;
  return ts.isIdentifier(base) ? base.text : undefined;
}

const method = (node) =>
  ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
    ? node.expression.name.text
    : undefined;

/**
 * True when a passing spec does not need the text: a matcher that denies it, or a locator that must
 * find nothing. `not` turns the matcher around, so `.not.toHaveCount(0)` needs the text.
 */
function needsNoText(call) {
  const denied = (matcher) =>
    ts.isPropertyAccessExpression(matcher.expression.expression) &&
    matcher.expression.expression.name.text === 'not';
  if (receiver(call) === 'expect') return denied(call);
  const findsNothing = (from) => {
    let read;
    for (let node = from; node.parent && !ts.isStatement(node.parent); node = node.parent) {
      const { parent } = node;
      if (ts.isVariableDeclaration(parent)) return false;
      if (!ts.isCallExpression(parent)) continue;
      const name = method(parent);
      const [first] = parent.arguments;
      if (name === 'waitFor' && parent.expression === node)
        return ['hidden', 'detached'].includes(named(first, 'state')?.text);
      if (parent.expression === node && ['count', 'isVisible', 'isHidden'].includes(name))
        read = name;
      if (parent.expression === node || receiver(parent) !== 'expect') continue;
      // `parent` is `expect(…)` or `expect.poll(…)`: its matcher follows, perhaps after `not`.
      let matcher = parent.parent;
      while (matcher && !/^to[A-Z]/.test(method(matcher) ?? '')) {
        if (ts.isStatement(matcher)) return false;
        matcher = matcher.parent;
      }
      if (!matcher) return false;
      const wanted = matcher.arguments[0];
      const not = denied(matcher);
      const isFalse = (key) => named(wanted, key)?.kind === ts.SyntaxKind.FalseKeyword;
      switch (method(matcher)) {
        case 'toBeHidden':
          return !not;
        case 'toBeVisible':
          return not !== isFalse('visible');
        case 'toBeAttached':
          return not !== isFalse('attached');
        case 'toHaveCount':
          return not !== (wanted?.getText() === '0');
        case 'toBe':
        case 'toEqual': {
          const nothing = { count: '0', isVisible: 'false', isHidden: 'true' }[read];
          return nothing !== undefined && not !== (wanted?.getText() === nothing);
        }
        default:
          return false;
      }
    }
    return false;
  };
  if (findsNothing(call)) return true;
  let owner = call;
  while (owner.parent && !ts.isStatement(owner) && !ts.isVariableDeclaration(owner))
    owner = owner.parent;
  if (!ts.isVariableDeclaration(owner) || !ts.isIdentifier(owner.name)) return false;
  let block = owner;
  while (!ts.isBlock(block) && !ts.isSourceFile(block)) block = block.parent;
  const uses = references(block, owner.name.text).filter((node) => node !== owner.name);
  return uses.length > 0 && uses.every(findsNothing);
}

function references(root, name) {
  const found = [];
  const visit = (node) => {
    if (
      ts.isIdentifier(node) &&
      node.text === name &&
      !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) &&
      !(ts.isPropertyAssignment(node.parent) && node.parent.name === node)
    )
      found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}

/** The expected texts of one spec, and the nodes that state an expectation instead of test data. */
function expectationsOf(source) {
  const expected = [];
  const nodes = new Set();
  const names = new Map();
  const add = (node, exact, call) => {
    if (!node) return;
    nodes.add(node);
    if (ts.isArrayLiteralExpression(node))
      for (const entry of node.elements) add(entry, exact, call);
    else if (ts.isIdentifier(node)) names.set(node.text, { exact, call });
    else expected.push({ node, exact, call });
  };
  const visit = (node) => {
    const name = method(node);
    const [first, options] = node.arguments ?? [];
    const exact = (object) => named(object, 'exact')?.kind === ts.SyntaxKind.TrueKeyword;
    if (LOCATORS.has(name)) add(first, exact(options), node);
    else if (name === 'getByRole') add(named(options, 'name'), exact(options), node);
    else if (name === 'filter') add(named(first, 'hasText'), false, node);
    else if (name === 'locator') add(named(options, 'hasText'), false, node);
    else if (MATCHERS.has(name)) add(first, MATCHERS.get(name), node);
    else if (/^to[A-Z]/.test(name ?? '')) for (const entry of node.arguments) nodes.add(entry);
    ts.forEachChild(node, visit);
  };
  visit(source);
  // A constant that only expectations use is an expected text, not data that the test creates.
  for (const [name, use] of names) {
    const uses = references(source, name);
    const declared = uses.filter(
      ({ parent }) => ts.isVariableDeclaration(parent) && parent.name.text === name
    );
    const value = declared[0]?.parent.initializer;
    if (declared.length !== 1 || !value) continue;
    if (!isTextNode(value) && !ts.isRegularExpressionLiteral(value)) continue;
    if (!uses.every((node) => node === declared[0] || nodes.has(node))) continue;
    nodes.add(value);
    expected.push({ node: value, ...use });
  }
  return { expected, nodes };
}

/** Address of each locator and text matcher that the spec uses while the check knows the screen. */
function openedPages(source) {
  const pages = new Map();
  const hasCallback = (node) =>
    ts.isFunctionLike(node) || !!ts.forEachChild(node, (child) => hasCallback(child) || undefined);
  const isLook = (statement) =>
    !hasCallback(statement) &&
    (ts.isVariableStatement(statement)
      ? statement.declarationList.declarations.every(
          ({ initializer }) => !initializer || /^(?:getBy|locator$)/.test(method(initializer) ?? '')
        )
      : ts.isExpressionStatement(statement) &&
        ts.isAwaitExpression(statement.expression) &&
        receiver(statement.expression.expression) === 'expect');
  const visit = (node) => {
    if (ts.isBlock(node) || ts.isSourceFile(node)) {
      let opened;
      for (const statement of node.statements) {
        const call =
          ts.isExpressionStatement(statement) && ts.isAwaitExpression(statement.expression)
            ? statement.expression.expression
            : undefined;
        if (call && method(call) === 'goto' && call.arguments[0]) {
          const address = /^\uFFFC(\/[\w/-]+)$/.exec(textsOf(call.arguments[0])[0])?.[1];
          opened = address && { address, page: receiver(call) };
        } else if (opened && isLook(statement)) {
          const mark = (child) => {
            if (ts.isCallExpression(child) && pageOf(child) === opened.page)
              pages.set(child, opened.address);
            ts.forEachChild(child, mark);
          };
          mark(statement);
        } else opened = undefined;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return pages;
}

/** The page of a locator, or of the locator under `expect`. A locator in a variable has none. */
function pageOf(call) {
  const name = receiver(call);
  if (name !== 'expect') return name;
  let base = call;
  while (
    ts.isCallExpression(base) &&
    !ts.isIdentifier(base.expression) &&
    base.expression.expression
  )
    base = base.expression.expression;
  return ts.isCallExpression(base) && base.arguments[0] ? receiver(base.arguments[0]) : undefined;
}

/** Messages of a refusal catalog, `code: { status, message }`, that the Web never shows. */
function hiddenRefusals(source, project) {
  const hidden = new Map();
  const visit = (node) => {
    const [status, message, own] = ['status', 'message', 'code'].map((key) => named(node, key));
    if (status && message && ts.isNumericLiteral(status) && ts.isStringLiteralLike(message)) {
      const name = own ?? (ts.isPropertyAssignment(node.parent) ? node.parent.name : undefined);
      const code = name && nameOf(name);
      const answer = { status: Number(status.text), code, coreMessage: message.text };
      if (code && project(answer).reason !== message.text) hidden.set(message, code);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hidden;
}

/** Finds every expected text without a source in one repository tree. */
export async function findStaleTexts(root) {
  const tree = new Tree(root);
  const { projectOperationFailure } = await import(pathToFileURL(join(root, REFUSAL_RULE)).href);
  const shared = PACKAGES.flatMap((name) => tree.production(`packages/${name}/src`));
  const wholeWeb = corpus([...tree.production(WEB), ...shared].map((path) => tree.produced(path)));

  const { routes, links, screens, components } = tree.screens();
  const shell = tree.reach(
    [join(root, WEB, 'main.tsx')],
    (path, name) => path === routes && components.has(name)
  );
  const pages = new Map();
  const screenOf = (address) => {
    const component = screens.get(address);
    if (!component) return wholeWeb;
    if (!pages.has(address)) {
      const modules = new Set([...shell, ...tree.reach([links.get(component)]), ...shared]);
      pages.set(address, corpus([...modules].map((path) => tree.produced(path))));
    }
    return pages.get(address);
  };

  const refusals = new Map();
  const server = corpus(
    tree.production(SERVER).map((path) => {
      const source = tree.parse(path);
      const hidden = hiddenRefusals(source, projectOperationFailure);
      for (const [node, code] of hidden) refusals.set(clean(node.text), code);
      return producedTexts(source, (node) => hidden.has(node));
    })
  );

  const specs = new Map();
  const spec = (path) => {
    if (!specs.has(path)) {
      const source = tree.parse(path);
      const { expected, nodes } = expectationsOf(source);
      const title = (node) =>
        ts.isStringLiteralLike(node) &&
        ts.isCallExpression(node.parent) &&
        receiver(node.parent) === 'test';
      const texts = producedTexts(source, (node) => nodes.has(node) || title(node));
      specs.set(path, { source, expected, texts });
    }
    return specs.get(path);
  };
  const isTestData = (path) => tree.name(path).startsWith(`${SPECS}/`) || tree.isTest(path);
  const dataOf = (path) => {
    const seen = new Set();
    const queue = [path];
    for (let next = queue.pop(); next; next = queue.pop()) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(...[...tree.links(next).values()].filter(isTestData));
    }
    return corpus([...seen].map((file) => spec(file).texts));
  };

  const stale = [];
  let checked = 0;
  for (const path of sourceFiles(join(root, SPECS))) {
    const { source, expected } = spec(path);
    if (!expected.length) continue;
    const data = dataOf(path);
    const opened = openedPages(source);
    const evidences = new Map();
    const evidenceOn = (address) => {
      if (!evidences.has(address))
        evidences.set(address, evidence([screenOf(address), server], data));
      return evidences.get(address);
    };
    for (const { node, exact, call } of expected) {
      if (needsNoText(call)) continue;
      checked++;
      const pattern = ts.isRegularExpressionLiteral(node);
      const address = opened.get(call);
      const possible = pattern ? textsOfPattern(node.text) : textsOf(node);
      const found = (shows) =>
        possible
          // An address is a value, never the words of a page.
          .flatMap((text) => [text, text.replace(/\w+:\/\/\S+/g, HOLE)])
          .some((text) => {
            const whole = exact && !pattern;
            if (shows(clean(text), whole)) return true;
            // An open part of a pattern can also stand for fixed words of the page.
            return pattern && text.split(HOLE).every((part) => shows(clean(part), false));
          });
      if (found(evidenceOn(address))) continue;
      const text = pattern ? node.text : clean(possible[0]).replaceAll(HOLE, '…');
      const code = refusals.get(text);
      stale.push({
        file: tree.name(path),
        line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
        text,
        why: code
          ? `only the refusal ${code} says it, and the Web does not show the words of that refusal`
          : address && found(evidenceOn(undefined))
            ? `${address} does not show it, only another screen does`
            : 'no source shows it',
      });
    }
  }
  if (!checked) throw new Error(`${SPECS} expects no text`);
  return { checked, stale };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const at = process.argv.indexOf('--root');
  const root =
    at > 0 ? resolve(process.argv[at + 1]) : resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const { checked, stale } = await findStaleTexts(root);
  for (const { file, line, text, why } of stale)
    console.error(`${file}:${line}: expects ${JSON.stringify(text)}, but ${why}.`);
  if (stale.length) {
    console.error(
      `check-web-e2e-texts: ${stale.length} expected text(s) have no source. Update the spec to the text that the page shows now.`
    );
    process.exitCode = 1;
  } else console.log(`check-web-e2e-texts: ${checked} expected texts have a source.`);
}
