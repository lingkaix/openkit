import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { Button, Input, Label, TextArea, TextField } from 'react-aria-components';
import {
  editedKnowledgeText,
  isKnowledgeVersionConflict,
  type KnowledgeClient,
  type KnowledgeNode,
  type KnowledgeRead,
  UnknownKnowledgeSave,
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
      const started = ++generation;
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
  const [writes] = useState(requestScope);
  const [imports] = useState(requestScope);
  const [place, setPlace] = useState<{
    folderId: string | null;
    search?: string;
    searchClient?: KnowledgeClient;
  }>({ folderId: parentId });
  const source = place.searchClient ?? client;
  const [page, setPage] = useState<{
    folderId: string | null;
    rows: Listed[];
    nextCursor: string | null;
  }>({ folderId: parentId, rows: [], nextCursor: null });
  const { rows, nextCursor, folderId } = page;
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<string | null>(null);
  const [selected, setSelected] = useState<KnowledgeRead | null>(null);
  const [requested, setRequested] = useState<KnowledgeNode | null>(null);
  const [showList, setShowList] = useState(false);
  const [query, setQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const [unconfirmed, setUnconfirmed] = useState<{
    draft: string;
    retry: UnknownKnowledgeSave['retry'];
  } | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  const openFolder = useCallback((id: string | null) => {
    setRequested(null);
    setQuery('');
    setPlace((current) =>
      current.folderId === id && !current.search ? current : { folderId: id }
    );
  }, []);

  useEffect(() => {
    openFolder(parentId);
  }, [openFolder, parentId]);

  const load = useCallback(
    (cursor?: string) => {
      setLoadError(null);
      setLoading(true);
      void list.run(
        async () => {
          if (place.search) {
            return cursor ? source.search(place.search, cursor) : source.search(place.search);
          }
          const result = await (cursor
            ? source.list(place.folderId, cursor)
            : source.list(place.folderId));
          return { nodes: result.nodes.map((node) => ({ node })), nextCursor: result.nextCursor };
        },
        (result) => {
          setPage((current) => ({
            folderId: place.folderId,
            rows: cursor ? [...current.rows, ...result.nodes] : result.nodes,
            nextCursor: result.nextCursor,
          }));
          setLoading(false);
        },
        () => {
          if (!cursor) setPage({ folderId: place.folderId, rows: [], nextCursor: null });
          setLoading(false);
          setLoadError(
            cursor
              ? 'Could not load earlier records.'
              : place.search
                ? 'Could not search.'
                : 'Could not load this folder.'
          );
        }
      );
    },
    [source, list, place]
  );

  useEffect(() => {
    load();
    return list.reset;
  }, [list, load]);

  useEffect(() => {
    if (!requested || saving !== null) return;
    setStatus(null);
    void preview.run(
      () => client.read(requested.id),
      (opened) => {
        setRequested(null);
        setShowList(false);
        setSelected(opened);
        setUnconfirmed(null);
        setDraft(null);
      },
      () => {
        setRequested(null);
        setStatus('Could not open that page.');
      }
    );
    return preview.reset;
  }, [client, preview, requested, saving]);

  function openNode(node: KnowledgeNode) {
    if (node.kind === 'folder') openFolder(node.id);
    else if (node.id === selected?.node.id && draft !== null) {
      setRequested(null);
      setShowList(false);
    } else if (saving === null || draft === saving) setRequested(node);
  }

  function submitSearch() {
    const text = query.trim();
    if (!text) return;
    setRequested(null);
    setPlace({ folderId, search: text, searchClient: client });
  }

  function save() {
    if (!selected || draft === null) return;
    setRequested(null);
    setStatus(null);
    const submitted = unconfirmed?.draft ?? draft;
    setSaving(submitted);
    const body = editedKnowledgeText(selected.body ?? '', submitted);
    void writes.run(
      unconfirmed?.retry ?? (() => client.saveText(selected.node.id, body, selected.version)),
      (saved) => {
        setSaving(null);
        setSelected({ ...selected, body, version: saved.version });
        setUnconfirmed(null);
        setDraft((current) => (current === submitted ? null : current));
      },
      (error) => {
        setSaving(null);
        setRequested(null);
        setUnconfirmed(
          error instanceof UnknownKnowledgeSave
            ? { draft: submitted, retry: error.retry }
            : unconfirmed
        );
        setStatus(
          error instanceof UnknownKnowledgeSave
            ? error.message
            : isKnowledgeVersionConflict(error)
              ? `This page changed. Current version ${error.currentVersion}.${unconfirmed ? ' The original save is still unconfirmed.' : ''}`
              : unconfirmed
                ? 'The original save is still unconfirmed. Check your access before retrying.'
                : 'Could not save this page.'
        );
      }
    );
  }

  function importChosen(file: File) {
    setReceipt(null);
    void imports.run(
      () => client.importFile(folderId, file),
      (node) => {
        setReceipt(`Imported ${node.title}.`);
        if (!place.search && !loading && !loadError) {
          setPage((current) =>
            current === page
              ? {
                  ...current,
                  rows: [{ node }, ...current.rows],
                }
              : current
          );
        }
      },
      () => setReceipt('Could not import that file.')
    );
  }

  const showSearch = !phone || searchOpen;
  const reading = phone && selected !== null && !showList;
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
        {phone && showList && selected && draft !== null ? (
          <Button onPress={() => openNode(selected.node)}>
            Continue editing {selected.node.title}
          </Button>
        ) : null}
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
            disabled={client.importState?.disabled}
            type="file"
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              if (file) importChosen(file);
            }}
          />
        </label>
        {client.importState?.notice ?? (receipt ? <p role="status">{receipt}</p> : null)}
        {loadError ? (
          <div role="alert">
            {loadError}
            {!nextCursor ? <Button onPress={() => load()}>Retry</Button> : null}
          </div>
        ) : null}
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
          <Button isDisabled={loading} onPress={() => load(nextCursor)}>
            Load earlier
          </Button>
        ) : null}
        {folderId !== parentId ? <Button onPress={() => openFolder(parentId)}>Back</Button> : null}
      </div>
      <div className="knowledge-ui-preview">
        {reading ? (
          <Button
            onPress={() => {
              setRequested(null);
              setShowList(true);
            }}
          >
            Back
          </Button>
        ) : null}
        {selected && (!phone || reading) ? (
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
              draft !== null && client.renderEditor ? (
                client.renderEditor(selected, (page) => {
                  setSelected(page);
                  setDraft(null);
                })
              ) : draft !== null ? (
                <div>
                  <TextField
                    value={draft}
                    onChange={(text) => {
                      setRequested(null);
                      setDraft(text);
                    }}
                  >
                    <Label>Page body</Label>
                    <TextArea rows={10} />
                  </TextField>
                  <Button isDisabled={saving !== null} onPress={save}>
                    {unconfirmed ? 'Retry saved page edit' : 'Save'}
                  </Button>
                </div>
              ) : (
                <Button
                  onPress={() =>
                    setDraft(
                      client.renderEditor ? '' : (selected.body?.replace(/\r\n?/g, '\n') ?? '')
                    )
                  }
                >
                  Edit
                </Button>
              )
            ) : null}
          </article>
        ) : null}
        {status ? (
          <p role="alert" className="knowledge-ui-status">
            {status}
          </p>
        ) : null}
      </div>
    </div>
  );
}
