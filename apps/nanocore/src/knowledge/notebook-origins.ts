import { setImmediate } from 'node:timers/promises';
import type { KnowledgeOwnerScope } from '@openkit/protocol';
import type { WorkSources } from '../history/source-lineage-read.js';
import type { KnowledgeNotebook, PageChange, PageHistories } from './notebook.js';
import { pageScopeOf } from './notebook-edit.js';
import { NotebookError } from './notebook-error.js';
import { pageDigest } from './notebook-validation.js';
import {
  attributedNotebookPageBytes,
  extractOkfSourceReferences,
  parseKnowledgePageSourceReference,
  parseOkfDocument,
  parseScopeKnowledgeSchema,
  readGoalScopeFromOkfDocument,
  resolveRegisteredKnowledgeSourceReference,
} from './okf.js';
import { decodeSourcePointer } from './source-pointers.js';

/*
 * Which recorded work the texts of a notebook came from.
 *
 * A page names what it was made from. That can be another page, so the work behind a text is found
 * by following every step. A page names the exact text that it cites, so the text of that time
 * counts, and not what the cited page says today.
 *
 * A Proposal can name more than the text of its page does. That stays with the page through every
 * later change, because no reader of the page sees it and could drop it on purpose. It ends with the
 * removal of the page. A text that somebody brings back has what it had in its own time.
 */

/** One page or Source, before and after a change. Null means that it does not exist there. */
export interface ChangedText {
  readonly path: string;
  readonly before: WorkSources | null;
  readonly after: WorkSources | null;
}

/** What a comparison found. */
export interface NotebookChange {
  readonly texts: readonly ChangedText[];
  /** What is named beside the texts. */
  readonly named: WorkSources;
}

/** Two states of the same notebook to compare. */
export interface NotebookComparison {
  /** Null compares with nothing, so that every page of the later state counts as new. */
  readonly before: string | null;
  readonly after: string;
  /** The texts that an edit puts in place of the ones in `after`. It removes those that are null. */
  readonly edit?: Readonly<Record<string, string | null>> | undefined;
  /** What a Proposal names beside its texts. It counts also when no text is left or none changes. */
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

/** Optional pre-parsed references and cooperative cancellation for `readNotebookOrigins`. */
export interface ReadNotebookOriginsOptions {
  /** Parsed frontmatter `sources` keyed by `${revision}\0${path}` when already parsed in the same pass. */
  readonly preloadedSources?: ReadonlyMap<string, readonly string[]> | undefined;
  readonly signal?: AbortSignal | undefined;
}

/**
 * Finds the work behind every text that these comparisons name. It reads and parses many texts, so
 * it runs in the file worker.
 */
export async function readNotebookOrigins(
  notebook: KnowledgeNotebook,
  { knowledgeBaseId, ownerScope, scopeSchemaText }: NotebookIdentity,
  comparisons: readonly NotebookComparison[],
  options?: ReadNotebookOriginsOptions
): Promise<readonly NotebookChange[]> {
  const signal = options?.signal;
  const preloadedSources = options?.preloadedSources;
  signal?.throwIfAborted();
  if (comparisons.length === 0) return [];
  const pageScopeId = pageScopeOf(ownerScope, knowledgeBaseId);
  const parsedSchema = parseScopeKnowledgeSchema(scopeSchemaText);
  const states = new Map<string, Promise<State>>();
  const texts = new Map<string, string>();
  const parsedPageSources = new Map<string, readonly string[]>();
  const steps = new Map<string, Promise<Step>>();
  const revisions = new Map<string, Promise<readonly string[]>>();
  const histories = new Map<string, Promise<PageHistories>>();
  /** A text of one page. Who admitted it is written in the text and makes no other text of it. */
  const textKey = (path: string, content: string) => {
    try {
      return `${path}\0${attributedNotebookPageBytes(path, content, ownerScope, 'user-authored')}`;
    } catch {
      return `${path}\0${content}`;
    }
  };
  const compared = new Set(comparisons.flatMap(({ before, after }) => [before ?? after, after]));
  const proposals = await notebook.proposalSourcesAsync([...compared], signal);

  /** The changes of a page up to a revision. The history of a compared revision has every earlier one. */
  async function changesOf({ state, path }: Place): Promise<readonly PageChange[]> {
    for (const revision of new Set([state.revision, ...compared])) {
      if (!compared.has(revision)) continue;
      const read =
        histories.get(revision) ?? notebook.pageHistoriesAsync(revision, proposals, signal);
      histories.set(revision, read);
      const { pages, revisions } = await read;
      const changes = pages.get(path) ?? [];
      if (revision === state.revision) return changes;
      const start = revisions.indexOf(state.revision);
      if (start < 0) continue;
      const earlier = new Set(revisions.slice(start));
      return changes.filter((change) => earlier.has(change.revision));
    }
    throw new NotebookError('recovery_required');
  }

  /** What Proposals named for this page since it was made, following each text to its own time. */
  async function namedBeside(place: Place, content: string): Promise<readonly string[]> {
    if (proposals.size === 0) return [];
    const { path } = place;
    const changes = await changesOf(place);
    const keys = changes.map((change) => change.content !== null && textKey(path, change.content));
    const names = new Set<string>();
    let index = keys.indexOf(textKey(path, content));
    // A text that an edit makes comes after everything that is stored.
    if (index < 0) index = 0;
    while (keys[index]) {
      for (const name of proposals.get(changes[index]?.revision ?? '') ?? []) names.add(name);
      const earlier = keys.indexOf(keys[index] as string, index + 1);
      index = earlier < 0 ? index + 1 : earlier;
    }
    return [...names];
  }

  function stateOf(revision: string): Promise<State> {
    const known = states.get(revision);
    if (known) return known;
    const read = notebook
      .objectsAsync(revision, signal)
      .then((objects): State => ({ key: revision, revision, objects, edit: {} }));
    states.set(revision, read);
    return read;
  }

  /** Reads these texts in one step, except the ones that were read before in any state. */
  async function load({ revision, objects, edit }: State, paths: readonly string[]) {
    signal?.throwIfAborted();
    const missing = paths.filter(
      (path) => !Object.hasOwn(edit, path) && objects[path] && !texts.has(objects[path])
    );
    if (missing.length === 0) return;
    const read = await notebook.readContentAsync(revision, missing, signal);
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
    const read = notebook.revisionsOfPageAsync(state.revision, path, signal);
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
    signal?.throwIfAborted();
    const turnIds: string[] = [];
    const itemIds: string[] = [];
    const cited: Place[] = [];
    const sourcePaths: string[] = [];
    for (const reference of references) {
      const work = workReference(reference);
      if (work) (work.kind === 'turnIds' ? turnIds : itemIds).push(work.id);
      const { targetId } = resolveRegisteredKnowledgeSourceReference(reference, new Map());
      if (targetId) {
        const sourcePath = `@sources/${targetId}.md`;
        sourcePaths.push(sourcePath);
        cited.push({ state, path: sourcePath });
      }
      const page = parseKnowledgePageSourceReference(reference, pageScopeId);
      const target =
        page && (await placeOf(state, `${page.reference.objectId}.md`, page.contentDigest));
      if (target) cited.push(target);
    }
    if (sourcePaths.length > 0) await load(state, sourcePaths);
    return { threadIds: [], turnIds, itemIds, cited };
  }

  async function readStep(place: Place): Promise<Step> {
    signal?.throwIfAborted();
    const { path, state } = place;
    const content = await textAt(place);
    if (content === null) return follow(state, []);
    if (!path.startsWith('@sources/')) {
      const preloaded = Object.hasOwn(state.edit, path)
        ? undefined
        : preloadedSources?.get(`${state.revision}\0${path}`);
      const parsedDoc = parseOkfDocument({ path, content }).document;
      const goalScope = parsedDoc
        ? readGoalScopeFromOkfDocument(parsedDoc)
        : { kind: 'none' as const };
      const cached = parsedPageSources.get(`${state.key}\0${path}`);
      const named =
        preloaded ??
        cached ??
        (() => {
          const extracted = (parsedDoc && extractOkfSourceReferences(parsedDoc)) ?? [];
          parsedPageSources.set(`${state.key}\0${path}`, extracted);
          return extracted;
        })();
      const base = await follow(state, [
        ...new Set([...named, ...(await namedBeside(place, content))]),
      ]);
      if (goalScope.kind === 'goal') {
        return { ...base, goalIds: [goalScope.goalId] };
      }
      if (goalScope.kind === 'invalid') {
        return { ...base, invalidGoalScope: true };
      }
      return base;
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

  /** Follows every citation from here. */
  async function originsOf(first: Step): Promise<WorkSources> {
    const origins = {
      threadIds: new Set<string>(),
      turnIds: new Set<string>(),
      itemIds: new Set<string>(),
      goalIds: new Set<string>(),
    };
    let invalidGoalScope = false;
    // A set visits what is added during the visit, and each step only once.
    const visited = new Set([first]);
    for (const step of visited) {
      signal?.throwIfAborted();
      for (const kind of ['threadIds', 'turnIds', 'itemIds'] as const)
        for (const id of step[kind]) origins[kind].add(id);
      for (const gid of step.goalIds ?? []) origins.goalIds.add(gid);
      if (step.invalidGoalScope) invalidGoalScope = true;
      for (const next of step.cited) visited.add(await stepOf(next));
    }
    return {
      threadIds: [...origins.threadIds],
      turnIds: [...origins.turnIds],
      itemIds: [...origins.itemIds],
      ...(origins.goalIds.size > 0 ? { goalIds: [...origins.goalIds] } : {}),
      ...(invalidGoalScope ? { invalidGoalScope: true } : {}),
    };
  }

  const originsAt = async (place: Place) =>
    (await textAt(place)) === null ? null : originsOf(await stepOf(place));

  const resolvedComparisons: Array<{
    readonly before: State | null;
    readonly after: State;
    readonly paths: readonly string[];
    readonly references: readonly string[];
  }> = [];
  const pathsByRevision = new Map<string, Set<string>>();
  const stateByRevision = new Map<string, State>();
  const recordPaths = (state: State, paths: readonly string[]) => {
    stateByRevision.set(state.revision, state);
    let bucket = pathsByRevision.get(state.revision);
    if (!bucket) {
      bucket = new Set();
      pathsByRevision.set(state.revision, bucket);
    }
    for (const path of paths) {
      if (!Object.hasOwn(state.edit, path) && state.objects[path]) bucket.add(path);
    }
  };
  for (const [index, comparison] of comparisons.entries()) {
    signal?.throwIfAborted();
    const before = comparison.before === null ? null : await stateOf(comparison.before);
    const stored = await stateOf(comparison.after);
    const { edit } = comparison;
    const after = edit ? { ...stored, key: `edit ${index}`, edit } : stored;
    const paths =
      comparison.paths ??
      [...new Set([...Object.keys(before?.objects ?? {}), ...Object.keys(after.objects)])].filter(
        (path) => before?.objects[path] !== after.objects[path]
      );
    if (before) recordPaths(before, paths);
    recordPaths(after, paths);
    resolvedComparisons.push({
      before,
      after,
      paths,
      references: comparison.references ?? [],
    });
  }
  for (const [revision, paths] of pathsByRevision) {
    signal?.throwIfAborted();
    await load(stateByRevision.get(revision)!, [...paths]);
  }

  // Pre-batch all registered Source pointers and same-revision cited pages across all comparisons
  // so distinct pointers never fall back to one Git read per page.
  const proposalRefs = [...proposals.values()].flat();
  const stateByKey = new Map<string, State>();
  const initialPathsByState = new Map<string, Set<string>>();
  const extraRefsByState = new Map<string, Set<string>>();
  const registerState = (state: State, paths: readonly string[], references: readonly string[]) => {
    stateByKey.set(state.key, state);
    let pathSet = initialPathsByState.get(state.key);
    if (!pathSet) {
      pathSet = new Set();
      initialPathsByState.set(state.key, pathSet);
    }
    for (const path of paths) pathSet.add(path);
    let refSet = extraRefsByState.get(state.key);
    if (!refSet) {
      refSet = new Set(proposalRefs);
      extraRefsByState.set(state.key, refSet);
    }
    for (const reference of references) refSet.add(reference);
  };
  for (const { before, after, paths, references } of resolvedComparisons) {
    if (before) registerState(before, paths, []);
    registerState(after, paths, references);
  }
  for (const [stateKey, state] of stateByKey) {
    const scannedPages = new Set<string>();
    let pageFrontier = [...(initialPathsByState.get(stateKey) ?? [])].filter(
      (path) => !path.startsWith('@sources/')
    );
    const pendingReferences = [...(extraRefsByState.get(stateKey) ?? [])];
    let scannedCount = 0;
    while (pageFrontier.length > 0 || pendingReferences.length > 0) {
      signal?.throwIfAborted();
      const nextSources = new Set<string>();
      const nextPages = new Set<string>();
      const collectReferences = (references: readonly string[]) => {
        for (const reference of references) {
          const { targetId } = resolveRegisteredKnowledgeSourceReference(reference, new Map());
          if (targetId) {
            const sourcePath = `@sources/${targetId}.md`;
            if (!Object.hasOwn(state.edit, sourcePath) && state.objects[sourcePath]) {
              nextSources.add(sourcePath);
            }
          }
          const page = parseKnowledgePageSourceReference(reference, pageScopeId);
          if (page) {
            const citedPath = `${page.reference.objectId}.md`;
            if (
              !scannedPages.has(citedPath) &&
              !Object.hasOwn(state.edit, citedPath) &&
              state.objects[citedPath]
            ) {
              nextPages.add(citedPath);
            }
          }
        }
      };
      if (pendingReferences.length > 0) {
        collectReferences(pendingReferences.splice(0));
      }
      for (const pagePath of pageFrontier) {
        if (scannedPages.has(pagePath)) continue;
        if (scannedCount > 0 && scannedCount % 16 === 0) {
          await setImmediate();
          signal?.throwIfAborted();
        }
        scannedCount += 1;
        scannedPages.add(pagePath);
        const preloaded = Object.hasOwn(state.edit, pagePath)
          ? undefined
          : preloadedSources?.get(`${state.revision}\0${pagePath}`);
        if (preloaded) {
          collectReferences(preloaded);
          continue;
        }
        const content = Object.hasOwn(state.edit, pagePath)
          ? (state.edit[pagePath] ?? null)
          : state.objects[pagePath]
            ? (texts.get(state.objects[pagePath]!) ?? null)
            : null;
        if (content === null) continue;
        const { document } = parseOkfDocument({ path: pagePath, content });
        const extracted = (document && extractOkfSourceReferences(document)) ?? [];
        parsedPageSources.set(`${state.key}\0${pagePath}`, extracted);
        collectReferences(extracted);
      }
      const batchToLoad = [...nextSources, ...nextPages];
      if (batchToLoad.length > 0) {
        await load(state, batchToLoad);
      }
      pageFrontier = [...nextPages];
    }
  }

  const answers: NotebookChange[] = [];
  let visitedCount = 0;
  for (const { before, after, paths, references } of resolvedComparisons) {
    const changed: ChangedText[] = [];
    // All reads use the pinned revisions above, so another job can run between groups of pages.
    for (const path of [...paths].sort()) {
      if (visitedCount > 0 && visitedCount % 16 === 0) {
        await setImmediate();
        signal?.throwIfAborted();
      }
      visitedCount += 1;
      changed.push({
        path,
        before: before && (await originsAt({ state: before, path })),
        after: await originsAt({ state: after, path }),
      });
    }
    const named = await originsOf(await follow(after, references));
    answers.push({ texts: changed, named });
  }
  return answers;
}
