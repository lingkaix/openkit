import type { KnowledgeOwnerScope } from '@openkit/protocol';
import type { WorkSources } from '../runtime/source-lineage-read.js';
import type { KnowledgeNotebook } from './notebook.js';
import { pageScopeOf } from './notebook-edit.js';
import { pageDigest } from './notebook-validation.js';
import {
  attributedNotebookPageBytes,
  parseKnowledgePageSourceReference,
  parseOkfDocument,
  parseScopeKnowledgeSchema,
  resolveRegisteredKnowledgeSourceReference,
  stringListFrontmatterField,
} from './okf.js';
import { decodeSourcePointer } from './source-pointers.js';

/*
 * Which recorded work the texts of a notebook came from.
 *
 * A page names what it was made from. That can be another page, so the work behind a text is found
 * by following every step. A page names the exact text that it cites, so the text of that time
 * counts, and not what the cited page says today.
 *
 * A Proposal can name more than the text of its page does. That belongs to exactly this text, also
 * after later changes of other pages, and when somebody brings the text back.
 */

/** One page or Source, before and after a change. Null means that it does not exist there. */
export interface ChangedText {
  readonly path: string;
  readonly before: WorkSources | null;
  readonly after: WorkSources | null;
}

/** Two states of the same notebook to compare. */
export interface NotebookComparison {
  /** Null compares with nothing, so that every page of the later state counts as new. */
  readonly before: string | null;
  readonly after: string;
  /** The texts that an edit puts in place of the ones in `after`. It removes those that are null. */
  readonly edit?: Readonly<Record<string, string | null>> | undefined;
  /** What the edit names beside its texts, for all of them, while no Proposal is stored yet. */
  readonly references?: readonly string[] | undefined;
  /** Without them, every page and Source counts that is not the same in both states. */
  readonly paths?: readonly string[] | undefined;
}

/** Whose notebook it is, as its Sources name it. */
export interface NotebookIdentity {
  readonly ownerScope: KnowledgeOwnerScope;
  readonly knowledgeBaseId: string;
  readonly scopeSchemaText: string;
}

/** The record of work that a reference names, or null for a reference of another kind. */
export function workReference(
  reference: string
): { readonly kind: 'turnIds' | 'itemIds'; readonly id: string } | null {
  const [, turnOrItem, id] = /^(turn|item):([^@]+)$/.exec(reference) ?? [];
  if (id) return { kind: turnOrItem === 'turn' ? 'turnIds' : 'itemIds', id };
  // What a Worker was given belongs to the Turn that it was given for.
  const [, turnId] = /^context-package:([^@]+)@ctxpkg_sha256_[a-f0-9]{64}$/.exec(reference) ?? [];
  return turnId ? { kind: 'turnIds', id: turnId } : null;
}

/** One state of the notebook: what each path holds, by the id of the stored bytes. */
interface State {
  readonly key: string;
  readonly revision: string;
  readonly objects: Readonly<Record<string, string>>;
  readonly edit: Readonly<Record<string, string | null>>;
}

interface Place {
  readonly state: State;
  readonly path: string;
}

/** What one text names itself, without a further step. */
interface Step extends WorkSources {
  readonly cited: readonly Place[];
}

/**
 * Finds the work behind every text that these comparisons name. It reads and parses many texts, so
 * it runs in the file worker.
 */
export async function readNotebookOrigins(
  notebook: KnowledgeNotebook,
  { knowledgeBaseId, ownerScope, scopeSchemaText }: NotebookIdentity,
  comparisons: readonly NotebookComparison[]
): Promise<readonly (readonly ChangedText[])[]> {
  const pageScopeId = pageScopeOf(ownerScope, knowledgeBaseId);
  const parsedSchema = parseScopeKnowledgeSchema(scopeSchemaText);
  const states = new Map<string, Promise<State>>();
  const texts = new Map<string, string>();
  const steps = new Map<string, Promise<Step>>();
  const revisions = new Map<string, Promise<readonly string[]>>();
  const proposed = new Map<string, Set<string>>();
  /** A text of one page. Who admitted it is written in the text and makes no other text of it. */
  const textKey = (path: string, content: string) => {
    try {
      return `${path}\0${attributedNotebookPageBytes(path, content, ownerScope, 'user-authored')}`;
    } catch {
      return `${path}\0${content}`;
    }
  };
  const compared = new Set(comparisons.flatMap(({ before, after }) => [before ?? after, after]));
  for (const text of await notebook.proposedTextsAsync([...compared])) {
    const key = textKey(text.path, text.content);
    const names = proposed.get(key) ?? new Set();
    for (const reference of text.sourceReferences) names.add(reference);
    proposed.set(key, names);
  }

  function stateOf(revision: string): Promise<State> {
    const known = states.get(revision);
    if (known) return known;
    const read = notebook
      .objectsAsync(revision)
      .then((objects): State => ({ key: revision, revision, objects, edit: {} }));
    states.set(revision, read);
    return read;
  }

  /** Reads these texts in one step, except the ones that were read before in any state. */
  async function load({ revision, objects, edit }: State, paths: readonly string[]) {
    const missing = paths.filter(
      (path) => !Object.hasOwn(edit, path) && objects[path] && !texts.has(objects[path])
    );
    if (missing.length === 0) return;
    const read = await notebook.readContentAsync(revision, missing);
    for (const path of missing) texts.set(objects[path] as string, read[path] as string);
  }

  async function textAt({ state, path }: Place): Promise<string | null> {
    if (Object.hasOwn(state.edit, path)) return state.edit[path] ?? null;
    const object = state.objects[path];
    if (!object) return null;
    await load(state, [path]);
    return texts.get(object) as string;
  }

  function revisionsOf({ path, state }: Place): Promise<readonly string[]> {
    const key = `${state.revision}\0${path}`;
    const known = revisions.get(key);
    if (known) return known;
    const read = notebook.revisionsOfPageAsync(state.revision, path);
    revisions.set(key, read);
    return read;
  }

  /** Where the cited text of a page is: in this state, or in the newest revision that had it. */
  async function placeOf(state: State, path: string, digest: string | undefined) {
    const isCited = (text: string | null) =>
      text !== null && (digest === undefined || pageDigest(text) === digest);
    const here = { state, path };
    if (isCited(await textAt(here))) return here;
    for (const revision of await revisionsOf(here)) {
      const earlier = { state: await stateOf(revision), path };
      if (isCited(await textAt(earlier))) return earlier;
    }
    return null;
  }

  /**
   * What these references name. One that names nothing here leads to no work, so it closes nothing:
   * the check of an edit refuses it, and in an old page somebody has to find it.
   */
  async function follow(state: State, references: readonly string[]): Promise<Step> {
    const turnIds: string[] = [];
    const itemIds: string[] = [];
    const cited: Place[] = [];
    for (const reference of references) {
      const work = workReference(reference);
      if (work) (work.kind === 'turnIds' ? turnIds : itemIds).push(work.id);
      const { targetId } = resolveRegisteredKnowledgeSourceReference(reference, new Map());
      if (targetId) cited.push({ state, path: `@sources/${targetId}.md` });
      const page = parseKnowledgePageSourceReference(reference, pageScopeId);
      const target =
        page && (await placeOf(state, `${page.reference.objectId}.md`, page.contentDigest));
      if (target) cited.push(target);
    }
    return { threadIds: [], turnIds, itemIds, cited };
  }

  async function readStep(place: Place): Promise<Step> {
    const { path, state } = place;
    const content = await textAt(place);
    if (content === null) return follow(state, []);
    if (!path.startsWith('@sources/')) {
      const { document } = parseOkfDocument({ path, content });
      const named = (document && stringListFrontmatterField(document, 'source_refs')) ?? [];
      const beside = proposed.size > 0 ? proposed.get(textKey(path, content)) : undefined;
      return follow(state, beside ? [...new Set([...named, ...beside])] : named);
    }
    const id = path.slice('@sources/'.length, -'.md'.length);
    const owner = { ownerScope, knowledgeBaseId, scopeSchemaText, parsedSchema };
    const { originatingThreadId, originatingTurnId } = decodeSourcePointer({
      ...owner,
      id,
      content,
    }).source;
    return {
      threadIds: originatingThreadId ? [originatingThreadId] : [],
      turnIds: originatingTurnId ? [originatingTurnId] : [],
      itemIds: [],
      cited: [],
    };
  }

  function stepOf(place: Place): Promise<Step> {
    const key = `${place.state.key}\0${place.path}`;
    const known = steps.get(key);
    if (known) return known;
    const step = readStep(place);
    steps.set(key, step);
    return step;
  }

  /** Follows every citation from one text, and from what is named beside it. */
  async function originsAt(place: Place, beside?: Step): Promise<WorkSources | null> {
    if ((await textAt(place)) === null) return null;
    const origins = {
      threadIds: new Set<string>(),
      turnIds: new Set<string>(),
      itemIds: new Set<string>(),
    };
    // A set visits what is added during the visit, and each step only once.
    const visited = new Set([await stepOf(place), ...(beside ? [beside] : [])]);
    for (const step of visited) {
      for (const kind of ['threadIds', 'turnIds', 'itemIds'] as const)
        for (const id of step[kind]) origins[kind].add(id);
      for (const next of step.cited) visited.add(await stepOf(next));
    }
    return {
      threadIds: [...origins.threadIds],
      turnIds: [...origins.turnIds],
      itemIds: [...origins.itemIds],
    };
  }

  const answers: (readonly ChangedText[])[] = [];
  for (const [index, comparison] of comparisons.entries()) {
    const before = comparison.before === null ? null : await stateOf(comparison.before);
    const stored = await stateOf(comparison.after);
    const { edit } = comparison;
    const after = edit ? { ...stored, key: `edit ${index}`, edit } : stored;
    const paths =
      comparison.paths ??
      [...new Set([...Object.keys(before?.objects ?? {}), ...Object.keys(after.objects)])].filter(
        (path) => before?.objects[path] !== after.objects[path]
      );
    if (before) await load(before, paths);
    await load(after, paths);
    const beside = await follow(after, comparison.references ?? []);
    const changed: ChangedText[] = [];
    for (const path of [...paths].sort())
      changed.push({
        path,
        before: before && (await originsAt({ state: before, path })),
        after: await originsAt({ state: after, path }, beside),
      });
    answers.push(changed);
  }
  return answers;
}
