import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { Button, Input, Label, TextArea, TextField } from 'react-aria-components';
import {
  isKnowledgeVersionConflict,
  type KnowledgeClient,
  type KnowledgeNode,
  type KnowledgeRead,
} from './client';
import './knowledge.css';

/** Host slots. The package does not know what the host renders here. */
export interface KnowledgeExtensions {
  header?: ReactNode;
  node?: (node: KnowledgeNode) => ReactNode;
  /** Fragment id for the whole row, so a host citation includes the title and the slot. */
  rowId?: (node: KnowledgeNode) => string | undefined;
}

export interface KnowledgeBrowserProps {
  client: KnowledgeClient;
  parentId: string | null;
  extensions?: KnowledgeExtensions;
}

interface Listed {
  node: KnowledgeNode;
  snippet?: string;
}

/** Navigation retires both outcomes of a request, without cancelling a host write. */
function requestScope() {
  let generation = 0;
  return {
    reset() {
      generation++;
    },
    async run<T>(
      request: () => Promise<T>,
      accept: (value: T) => void,
      fail: (error: unknown) => void
    ) {
      const started = generation;
      let value: T;
      try {
        value = await request();
      } catch (error) {
        if (started === generation) fail(error);
        return;
      }
      if (started === generation) accept(value);
    },
  };
}

/** A textarea exposes LF even for CRLF and CR. Copy unchanged spans from the source. */
function editBody(source: string, displayed: string, next: string): string {
  if (source === displayed) return next;
  let start = 0;
  while (start < displayed.length && displayed[start] === next[start]) start++;
  let end = displayed.length;
  let nextEnd = next.length;
  while (end > start && nextEnd > start && displayed[end - 1] === next[nextEnd - 1]) {
    end--;
    nextEnd--;
  }
  function sourceOffset(offset: number) {
    let index = 0;
    for (let i = 0; i < offset; i++) {
      index += source[index] === '\r' && source[index + 1] === '\n' ? 2 : 1;
    }
    return index;
  }
  return (
    source.slice(0, sourceOffset(start)) +
    next.slice(start, nextEnd) +
    source.slice(sourceOffset(end))
  );
}

/** Phone width matches the shell break. Absent matchMedia stays desktop so jsdom does too. */
function usePhoneLayout(): boolean {
  const [phone, setPhone] = useState(false);
  useEffect(() => {
    if (typeof matchMedia !== 'function') return;
    const query = matchMedia('(max-width: 799px)');
    const apply = () => setPhone(query.matches);
    apply();
    query.addEventListener('change', apply);
    return () => query.removeEventListener('change', apply);
  }, []);
  return phone;
}

function isImage(mediaType: string): boolean {
  return mediaType.startsWith('image/');
}

function isPdf(mediaType: string): boolean {
  return mediaType === 'application/pdf';
}

/**
 * Shared knowledge browser.
 * Necessity: OpenKit and omni need one browse, search, preview, edit, and import surface.
 * Ablation: copying the screen into each host drifts, and governance would leak into the layout.
 */
export function KnowledgeBrowser({ client, parentId, extensions }: KnowledgeBrowserProps) {
  const phone = usePhoneLayout();
  const [list] = useState(requestScope);
  const [preview] = useState(requestScope);
  const [location, setLocation] = useState({ folderId: parentId, search: '' });
  const { folderId } = location;
  const [rows, setRows] = useState<Listed[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [paging, setPaging] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<KnowledgeRead | null>(null);
  const [query, setQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  const closePreview = useCallback(() => {
    preview.reset();
    setSelected(null);
    setDraft(null);
    setSaving(false);
    setConflict(null);
    setStatus(null);
  }, [preview]);

  const openFolder = useCallback(
    (id: string | null) => {
      closePreview();
      setLocation((current) =>
        current.folderId === id && !current.search ? current : { folderId: id, search: '' }
      );
    },
    [closePreview]
  );

  useEffect(() => {
    openFolder(parentId);
  }, [openFolder, parentId]);

  const load = useCallback(
    (cursor?: string) => {
      setLoadError(null);
      setPaging(Boolean(cursor));
      if (!cursor) setNextCursor(null);
      void list.run(
        async () => {
          if (location.search) {
            return cursor ? client.search(location.search, cursor) : client.search(location.search);
          }
          const page = await (cursor
            ? client.list(location.folderId, cursor)
            : client.list(location.folderId));
          return { nodes: page.nodes.map((node) => ({ node })), nextCursor: page.nextCursor };
        },
        (page) => {
          setRows((current) => (cursor ? [...current, ...page.nodes] : page.nodes));
          setNextCursor(page.nextCursor);
          setPaging(false);
        },
        () => {
          setPaging(false);
          setLoadError(
            cursor
              ? 'Could not load earlier records.'
              : location.search
                ? 'Could not search.'
                : 'Could not load this folder.'
          );
        }
      );
    },
    [client, list, location]
  );

  useEffect(() => {
    load();
    return list.reset;
  }, [list, load]);

  function openNode(node: KnowledgeNode) {
    if (node.kind === 'folder') {
      openFolder(node.id);
      return;
    }
    closePreview();
    void preview.run(
      () => client.read(node.id),
      setSelected,
      () => setStatus('Could not open that page.')
    );
  }

  function submitSearch() {
    const text = query.trim();
    if (!text) return;
    closePreview();
    setLocation({ folderId, search: text });
  }

  function save() {
    if (!selected || draft === null) return;
    setConflict(null);
    setStatus(null);
    setSaving(true);
    void preview.run(
      () => client.saveText(selected.node.id, draft, selected.version),
      (saved) => {
        setSaving(false);
        setSelected({ ...selected, body: draft, version: saved.version });
        setDraft((current) => (current === draft ? null : current));
      },
      (error) => {
        setSaving(false);
        if (isKnowledgeVersionConflict(error)) {
          setConflict(error.currentVersion);
        } else {
          setStatus('Could not save this page.');
        }
      }
    );
  }

  function importChosen(file: File) {
    void list.run(
      () => client.importFile(folderId, file),
      (node) => {
        setRows((current) => [{ node }, ...current]);
        setLoadError(null);
      },
      () => setLoadError('Could not import that file.')
    );
  }

  const displayedDraft = draft?.replace(/\r\n?/g, '\n') ?? '';
  const showSearch = !phone || searchOpen;
  const reading = phone && selected !== null;
  const layoutClass = [
    'knowledge-ui',
    phone ? 'knowledge-ui-phone' : '',
    reading ? 'knowledge-ui-reading' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={layoutClass}>
      <div className="knowledge-ui-list">
        {extensions?.header}
        {phone ? <Button onPress={() => setSearchOpen((open) => !open)}>Search</Button> : null}
        {showSearch ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              submitSearch();
            }}
          >
            <TextField value={query} onChange={setQuery}>
              <Label>Search</Label>
              <Input />
            </TextField>
            <Button type="submit">Search pages</Button>
          </form>
        ) : null}
        <label>
          Import file
          <input
            aria-label="Import file"
            type="file"
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              if (file) importChosen(file);
            }}
          />
        </label>
        {loadError ? <p className="knowledge-ui-status">{loadError}</p> : null}
        <ul aria-label="Pages">
          {rows.map((row) => (
            <li
              key={row.node.id}
              id={extensions?.rowId?.(row.node)}
              tabIndex={extensions?.rowId ? -1 : undefined}
              className="knowledge-ui-row"
            >
              <button
                type="button"
                className="knowledge-ui-title"
                onClick={() => openNode(row.node)}
              >
                {row.node.title}
              </button>
              {row.node.updatedAt ? (
                <time dateTime={row.node.updatedAt}>
                  {new Date(row.node.updatedAt).toLocaleString()}
                </time>
              ) : null}
              {row.snippet ? <p className="knowledge-ui-snippet">{row.snippet}</p> : null}
              {extensions?.node?.(row.node)}
            </li>
          ))}
        </ul>
        {nextCursor ? (
          <Button isDisabled={paging} onPress={() => load(nextCursor)}>
            Load earlier
          </Button>
        ) : null}
        {folderId !== parentId ? <Button onPress={() => openFolder(parentId)}>Back</Button> : null}
      </div>
      <div className="knowledge-ui-preview">
        {reading ? <Button onPress={closePreview}>Back</Button> : null}
        {selected ? (
          <article aria-label="Preview">
            <h2>{selected.node.title}</h2>
            {isImage(selected.node.mediaType) && selected.contentUrl ? (
              <img alt={selected.node.title} src={selected.contentUrl} />
            ) : null}
            {isPdf(selected.node.mediaType) && selected.contentUrl ? (
              <a className="knowledge-ui-download" href={selected.contentUrl}>
                Download
              </a>
            ) : null}
            {reading && extensions?.node ? (
              extensions.node(selected.node)
            ) : !isImage(selected.node.mediaType) &&
              !isPdf(selected.node.mediaType) &&
              draft === null &&
              selected.body ? (
              <p className="knowledge-ui-body">{selected.body}</p>
            ) : null}
            {reading && extensions?.node ? null : selected.body !== null &&
              !isImage(selected.node.mediaType) &&
              !isPdf(selected.node.mediaType) ? (
              draft !== null ? (
                <div>
                  <TextField
                    value={displayedDraft}
                    onChange={(next) => setDraft(editBody(draft, displayedDraft, next))}
                  >
                    <Label>Page body</Label>
                    <TextArea rows={10} />
                  </TextField>
                  <Button isDisabled={saving} onPress={save}>
                    Save
                  </Button>
                </div>
              ) : (
                <Button onPress={() => setDraft(selected.body)}>Edit</Button>
              )
            ) : null}
            {conflict ? (
              <p className="knowledge-ui-conflict" role="alert">
                This page changed. Current version {conflict}.
              </p>
            ) : null}
          </article>
        ) : null}
        {status ? <p className="knowledge-ui-status">{status}</p> : null}
      </div>
    </div>
  );
}
