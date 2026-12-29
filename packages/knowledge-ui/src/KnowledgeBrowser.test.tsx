import type {
  KnowledgeClient,
  KnowledgeListPage,
  KnowledgeNode,
  KnowledgeRead,
  KnowledgeSearchPage,
} from '@openkit/knowledge-ui';
import { KnowledgeBrowser } from '@openkit/knowledge-ui';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(cleanup);

const UPDATED_AT = '2026-03-04T09:41:00.000Z';
const IMAGE_CONTENT_URL = '/api/knowledge/content/floor-plan';
const PDF_CONTENT_URL = '/api/knowledge/content/handbook';

/** Builds one shared knowledge node with the fields the A3 client contract defines. */
function knowledgeNode(
  input: Pick<KnowledgeNode, 'id' | 'title'> & Partial<Omit<KnowledgeNode, 'id' | 'title'>>
): KnowledgeNode {
  return {
    kind: 'page',
    mediaType: 'text/markdown',
    parentId: null,
    updatedAt: null,
    ...input,
  };
}

/** Returns a client whose methods are stubbed unless the test supplies its own fake. */
function knowledgeClient(overrides: Partial<KnowledgeClient> = {}): KnowledgeClient {
  return {
    list: async () => ({ nodes: [], nextCursor: null }),
    read: async () => {
      throw new Error('The read method is not stubbed for this test.');
    },
    search: async () => ({ nodes: [], nextCursor: null }),
    saveText: async () => ({ version: 'unused-version' }),
    importFile: async () => knowledgeNode({ id: 'imported', title: 'Imported' }),
    ...overrides,
  };
}

describe('KnowledgeBrowser list', () => {
  it('renders a Pages list of titled rows, the updated time, and no earlier page without a cursor', async () => {
    const dated = knowledgeNode({
      id: 'reading-room',
      title: 'Reading room opening hours',
      updatedAt: UPDATED_AT,
    });
    const undated = knowledgeNode({ id: 'undated', title: 'Undated page' });
    const list = vi.fn(async () => ({ nodes: [dated, undated], nextCursor: null }));
    render(<KnowledgeBrowser client={knowledgeClient({ list })} parentId={null} />);

    const pages = await screen.findByRole('list', { name: 'Pages' });
    const datedButton = await within(pages).findByRole('button', {
      name: 'Reading room opening hours',
    });
    expect(datedButton).toBeVisible();

    const datedRow = datedButton.closest('li') ?? datedButton.parentElement;
    expect(datedRow).toHaveTextContent('2026');

    const undatedButton = within(pages).getByRole('button', { name: 'Undated page' });
    const undatedRow = undatedButton.closest('li') ?? undatedButton.parentElement;
    expect(undatedRow).not.toHaveTextContent('2026');

    expect(screen.queryByText(/^(Load earlier|Load more|Next)$/)).not.toBeInTheDocument();
  });

  it('offers Load earlier only for a real cursor and passes that cursor to list', async () => {
    const user = userEvent.setup();
    const newest = knowledgeNode({ id: 'newest', title: 'Newest page' });
    const older = knowledgeNode({ id: 'older', title: 'Older page' });
    const list = vi.fn(async (_parentId: string | null, cursor?: string) =>
      cursor === 'cursor-2'
        ? { nodes: [older], nextCursor: null }
        : { nodes: [newest], nextCursor: 'cursor-2' }
    );
    render(<KnowledgeBrowser client={knowledgeClient({ list })} parentId={null} />);

    const loadEarlier = await screen.findByRole('button', { name: 'Load earlier' });
    await user.click(loadEarlier);

    expect(list).toHaveBeenLastCalledWith(null, 'cursor-2');
    expect(await screen.findByRole('button', { name: 'Older page' })).toBeVisible();
  });
});

describe('KnowledgeBrowser preview', () => {
  it('shows the body returned by read when a page opens', async () => {
    const user = userEvent.setup();
    const page = knowledgeNode({ id: 'page-1', title: 'Reading room opening hours' });
    const body = 'The reading room opens at 09:00 on weekdays.';
    const read = vi.fn(async () => ({ node: page, body, version: 'rev-1' }));
    const list = async () => ({ nodes: [page], nextCursor: null });
    render(<KnowledgeBrowser client={knowledgeClient({ list, read })} parentId={null} />);

    await user.click(await screen.findByRole('button', { name: page.title }));

    expect(await screen.findByText(body)).toBeVisible();
  });

  it('uses the host content URL for an image and never the body as the image source', async () => {
    const user = userEvent.setup();
    const image = knowledgeNode({
      id: 'floor-plan',
      title: 'Floor plan',
      kind: 'file',
      mediaType: 'image/png',
    });
    const body = 'data:image/png;base64,AAAA';
    const read = vi.fn(async () => ({
      node: image,
      body,
      version: 'v1',
      contentUrl: IMAGE_CONTENT_URL,
    }));
    const list = async () => ({ nodes: [image], nextCursor: null });
    render(<KnowledgeBrowser client={knowledgeClient({ list, read })} parentId={null} />);

    await user.click(await screen.findByRole('button', { name: image.title }));

    const renderedImage = await screen.findByRole('img');
    expect(renderedImage).toHaveAttribute('src', IMAGE_CONTENT_URL);
    expect(renderedImage.getAttribute('src')).not.toContain('base64');
  });

  it('offers Download for a PDF preview', async () => {
    const user = userEvent.setup();
    const pdf = knowledgeNode({
      id: 'handbook',
      title: 'Handbook',
      kind: 'file',
      mediaType: 'application/pdf',
    });
    const read = vi.fn(async () => ({
      node: pdf,
      body: null,
      version: 'v1',
      contentUrl: PDF_CONTENT_URL,
    }));
    const list = async () => ({ nodes: [pdf], nextCursor: null });
    render(<KnowledgeBrowser client={knowledgeClient({ list, read })} parentId={null} />);

    await user.click(await screen.findByRole('button', { name: pdf.title }));

    const links = screen.queryAllByRole('link', { name: 'Download' });
    const buttons = screen.queryAllByRole('button', { name: 'Download' });
    expect(links.length + buttons.length).toBe(1);
  });
});

describe('KnowledgeBrowser search', () => {
  it('shows the snippet returned for the typed search query', async () => {
    const user = userEvent.setup();
    const page = knowledgeNode({ id: 'page-1', title: 'Reading room opening hours' });
    const snippet = 'The reading room opens at 09:00 on weekdays.';
    const search = vi.fn(async (query: string) =>
      query === 'reading'
        ? { nodes: [{ node: page, snippet }], nextCursor: null }
        : { nodes: [], nextCursor: null }
    );
    render(<KnowledgeBrowser client={knowledgeClient({ search })} parentId={null} />);

    const field = await screen.findByRole('textbox', { name: 'Search' });
    await user.type(field, 'reading{Enter}');

    expect(await screen.findByText(snippet)).toBeVisible();
    expect(search.mock.calls.some(([query]) => query === 'reading')).toBe(true);
  });
});

describe('KnowledgeBrowser editing', () => {
  it('edits an open text page and saves with the version read returned', async () => {
    const user = userEvent.setup();
    const page = knowledgeNode({ id: 'page-1', title: 'Reading room opening hours' });
    const read = vi.fn(async () => ({ node: page, body: 'Original body.', version: 'rev-1' }));
    const saveText = vi.fn(async () => ({ version: 'rev-2' }));
    const list = async () => ({ nodes: [page], nextCursor: null });
    render(<KnowledgeBrowser client={knowledgeClient({ list, read, saveText })} parentId={null} />);

    await user.click(await screen.findByRole('button', { name: page.title }));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));

    const editor = await screen.findByRole('textbox', { name: 'Page body' });
    expect(editor).toHaveValue('Original body.');
    await user.clear(editor);
    await user.type(editor, 'Updated body.');

    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('Updated body.')).toBeVisible();
    expect(screen.queryByRole('textbox', { name: 'Page body' })).not.toBeInTheDocument();
    expect(saveText).toHaveBeenCalledWith('page-1', 'Updated body.', 'rev-1');

    await user.click(screen.getByRole('button', { name: 'Edit' }));
    expect(await screen.findByRole('textbox', { name: 'Page body' })).toHaveValue('Updated body.');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('Updated body.')).toBeVisible();
    expect(screen.queryByRole('textbox', { name: 'Page body' })).not.toBeInTheDocument();
    expect(saveText).toHaveBeenLastCalledWith('page-1', 'Updated body.', 'rev-2');
  });

  it('keeps paragraphs, a list and an indented code block when editing one word', async () => {
    const user = userEvent.setup();
    const page = knowledgeNode({ id: 'page-1', title: 'Trail notes' });
    let body =
      'Nine o’clock.\r\n\r\nPack for the trail.\n\n- Compass\n- Map\n\n~~~js\r\n  return route;\r\n~~~\n';
    const expected = body.replace('Nine', 'Ten').replaceAll('\r\n', '\n');
    const client = knowledgeClient({
      list: async () => ({ nodes: [page], nextCursor: null }),
      read: async () => ({ node: page, body, version: 'original' }),
      saveText: async (_, text) => {
        body = text;
        return { version: 'edited' };
      },
    });
    render(<KnowledgeBrowser client={client} parentId={null} />);
    await user.click(await screen.findByRole('button', { name: page.title }));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await user.type(screen.getByRole('textbox', { name: 'Page body' }), 'Ten', {
      initialSelectionStart: 0,
      initialSelectionEnd: 4,
    });
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(body).toBe(expected);
  });

  it('keeps uniform Windows line breaks when adding a paragraph', async () => {
    const user = userEvent.setup();
    const page = knowledgeNode({ id: 'page-1', title: 'Trail' });
    let body = 'One\r\nTwo';
    render(
      <KnowledgeBrowser
        parentId={null}
        client={knowledgeClient({
          list: async () => ({ nodes: [page], nextCursor: null }),
          read: async () => ({ node: page, body, version: 'original' }),
          saveText: async (_, text) => {
            body = text;
            return { version: 'edited' };
          },
        })}
      />
    );
    await user.click(await screen.findByRole('button', { name: page.title }));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await user.type(screen.getByRole('textbox', { name: 'Page body' }), '{Enter}{Enter}Three');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(body).toBe('One\r\nTwo\r\n\r\nThree');
  });

  it('shows the current version when save reports a version conflict', async () => {
    const user = userEvent.setup();
    const page = knowledgeNode({ id: 'page-1', title: 'Reading room opening hours' });
    const read = vi.fn(async () => ({ node: page, body: 'Original body.', version: 'rev-1' }));
    const saveText = vi
      .fn()
      .mockRejectedValueOnce({ kind: 'version-conflict', currentVersion: 'rev-9' });
    const list = async () => ({ nodes: [page], nextCursor: null });
    render(<KnowledgeBrowser client={knowledgeClient({ list, read, saveText })} parentId={null} />);

    await user.click(await screen.findByRole('button', { name: page.title }));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await screen.findByRole('textbox', { name: 'Page body' });

    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText(/rev-9/)).toBeVisible();
  });
});

describe('KnowledgeBrowser import', () => {
  it('passes the chosen File object to importFile', async () => {
    const user = userEvent.setup();
    const list = vi.fn(async () => ({ nodes: [], nextCursor: null }));
    const importFile = vi.fn(async () => knowledgeNode({ id: 'imported', title: 'Imported' }));
    render(<KnowledgeBrowser client={knowledgeClient({ list, importFile })} parentId={null} />);

    const input = await screen.findByLabelText('Import file');
    await waitFor(() => expect(list).toHaveBeenCalled());
    expect(input).toBeInstanceOf(HTMLInputElement);
    const file = new File(['notes'], 'notes.txt', { type: 'text/plain' });
    await user.upload(input as HTMLInputElement, file);

    expect(importFile).toHaveBeenCalledWith(null, file);
    const pages = screen.getByRole('list', { name: 'Pages' });
    expect(await within(pages).findByRole('button', { name: 'Imported' })).toBeVisible();
  });
});

describe('KnowledgeBrowser folders and search pages', () => {
  it('opens a folder and returns to the parent with Back', async () => {
    const user = userEvent.setup();
    const folder = knowledgeNode({ id: 'folder-1', title: 'Policies', kind: 'folder' });
    const child = knowledgeNode({
      id: 'child-1',
      title: 'Leave policy',
      parentId: 'folder-1',
    });
    const rootPage = knowledgeNode({ id: 'page-1', title: 'Home note' });
    const list = vi.fn(async (parentId: string | null) =>
      parentId === 'folder-1'
        ? { nodes: [child], nextCursor: null }
        : { nodes: [folder, rootPage], nextCursor: null }
    );
    render(<KnowledgeBrowser client={knowledgeClient({ list })} parentId={null} />);

    await user.click(await screen.findByRole('button', { name: 'Policies' }));

    expect(await screen.findByRole('button', { name: 'Leave policy' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Home note' })).not.toBeInTheDocument();
    expect(list).toHaveBeenCalledWith('folder-1');

    await user.click(screen.getByRole('button', { name: 'Back' }));

    expect(await screen.findByRole('button', { name: 'Home note' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Leave policy' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Back' })).not.toBeInTheDocument();
  });

  it('appends earlier search snippets without listing the folder again', async () => {
    const user = userEvent.setup();
    const first = knowledgeNode({ id: 'alpha', title: 'Alpha policy' });
    const older = knowledgeNode({ id: 'beta', title: 'Beta policy' });
    const list = vi.fn(async () => ({ nodes: [], nextCursor: null }));
    const search = vi.fn(async (query: string, cursor?: string) => {
      if (cursor === 'cursor-2') {
        return { nodes: [{ node: older, snippet: 'Older snippet' }], nextCursor: null };
      }
      if (query === 'policy') {
        return { nodes: [{ node: first, snippet: 'First snippet' }], nextCursor: 'cursor-2' };
      }
      return { nodes: [], nextCursor: null };
    });
    render(<KnowledgeBrowser client={knowledgeClient({ list, search })} parentId={null} />);

    const field = await screen.findByRole('textbox', { name: 'Search' });
    await user.type(field, 'policy{Enter}');
    expect(await screen.findByText('First snippet')).toBeVisible();
    const listCalls = list.mock.calls.length;

    await user.click(await screen.findByRole('button', { name: 'Load earlier' }));

    expect(await screen.findByText('Older snippet')).toBeVisible();
    expect(screen.getByText('First snippet')).toBeVisible();
    expect(search).toHaveBeenCalledWith('policy', 'cursor-2');
    expect(list.mock.calls.length).toBe(listCalls);
  });
});

/**
 * Installs the phone breakpoint and returns a restore function.
 *
 * @returns Restores the previous `matchMedia`.
 */
function installPhoneMatchMedia(): () => void {
  const original = window.matchMedia;
  window.matchMedia = (query: string): MediaQueryList =>
    ({
      matches: query === '(max-width: 799px)',
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
      addListener: () => undefined,
      removeListener: () => undefined,
    }) as MediaQueryList;
  return () => {
    window.matchMedia = original;
  };
}

describe('KnowledgeBrowser phone preview', () => {
  it('keeps the host extension in the preview when the phone list is hidden', async () => {
    const user = userEvent.setup();
    const restore = installPhoneMatchMedia();
    const page = knowledgeNode({ id: 'page-1', title: 'Alpha note' });
    const read = vi.fn(async () => ({ node: page, body: 'Alpha note body.', version: 'rev-1' }));
    const list = async () => ({ nodes: [page], nextCursor: null });
    try {
      render(
        <KnowledgeBrowser
          client={knowledgeClient({ list, read })}
          parentId={null}
          extensions={{
            node: (node) => <span>Host controls for {node.title}</span>,
          }}
        />
      );
      await screen.findByRole('button', { name: 'Search' });
      await user.click(await screen.findByRole('button', { name: 'Alpha note' }));
      const preview = await screen.findByRole('article', { name: 'Preview' });
      expect(within(preview).getByText('Host controls for Alpha note')).toBeVisible();
      expect(within(preview).queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
      expect(within(preview).queryByText('Alpha note body.')).not.toBeInTheDocument();
    } finally {
      restore();
    }
  });

  it('shows and hides Search from the phone disclosure', async () => {
    const user = userEvent.setup();
    const restore = installPhoneMatchMedia();
    try {
      render(<KnowledgeBrowser client={knowledgeClient()} parentId={null} />);
      const toggle = await screen.findByRole('button', { name: 'Search' });
      await waitFor(() =>
        expect(screen.queryByRole('textbox', { name: 'Search' })).not.toBeInTheDocument()
      );

      await user.click(toggle);
      expect(await screen.findByRole('textbox', { name: 'Search' })).toBeVisible();

      await user.click(screen.getByRole('button', { name: 'Search' }));
      await waitFor(() =>
        expect(screen.queryByRole('textbox', { name: 'Search' })).not.toBeInTheDocument()
      );
    } finally {
      restore();
    }
  });

  it('returns to the list and resumes the draft while a save is still waiting', async () => {
    const restore = installPhoneMatchMedia();
    try {
      const user = userEvent.setup();
      const page = knowledgeNode({ id: 'one', title: 'Trail' });
      const client = knowledgeClient({
        list: async () => ({ nodes: [page], nextCursor: null }),
        read: async () => ({ node: page, body: 'Map', version: 'v1' }),
        saveText: () => new Promise<never>(() => {}),
      });
      render(<KnowledgeBrowser client={client} parentId={null} />);
      await user.click(await screen.findByRole('button', { name: page.title }));
      await user.click(await screen.findByRole('button', { name: 'Edit' }));
      await user.type(screen.getByRole('textbox', { name: 'Page body' }), ' notes');
      await user.click(screen.getByRole('button', { name: 'Save' }));
      await user.click(screen.getByRole('button', { name: 'Back' }));
      expect(screen.queryByRole('article', { name: 'Preview' })).not.toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: page.title }));
      expect(screen.getByRole('textbox', { name: 'Page body' })).toHaveValue('Map notes');
    } finally {
      restore();
    }
  });

  it('returns from the phone reading pane with Back', async () => {
    const user = userEvent.setup();
    const restore = installPhoneMatchMedia();
    const page = knowledgeNode({ id: 'page-1', title: 'Alpha note' });
    const read = vi.fn(async () => ({ node: page, body: 'Alpha note body.', version: 'rev-1' }));
    const list = async () => ({ nodes: [page], nextCursor: null });
    try {
      render(<KnowledgeBrowser client={knowledgeClient({ list, read })} parentId={null} />);
      await screen.findByRole('button', { name: 'Search' });
      await user.click(await screen.findByRole('button', { name: 'Alpha note' }));
      const preview = await screen.findByRole('article', { name: 'Preview' });
      expect(within(preview).getByText('Alpha note body.')).toBeVisible();

      await user.click(screen.getByRole('button', { name: 'Back' }));

      await waitFor(() =>
        expect(screen.queryByRole('article', { name: 'Preview' })).not.toBeInTheDocument()
      );
      expect(screen.getByRole('button', { name: 'Alpha note' })).toBeVisible();
    } finally {
      restore();
    }
  });
});

describe('KnowledgeBrowser extensions', () => {
  it('renders the node extension only when the host passes it', async () => {
    const page = knowledgeNode({ id: 'page-1', title: 'Reading room opening hours' });
    const list = async () => ({ nodes: [page], nextCursor: null });
    const { unmount } = render(
      <KnowledgeBrowser
        client={knowledgeClient({ list })}
        parentId={null}
        extensions={{
          node: (node) => <span>Host extension for {node.title}</span>,
        }}
      />
    );

    expect(await screen.findByText('Host extension for Reading room opening hours')).toBeVisible();

    unmount();
    render(<KnowledgeBrowser client={knowledgeClient({ list })} parentId={null} />);

    expect(await screen.findByRole('list', { name: 'Pages' })).toBeVisible();
    expect(screen.queryByText(/Host extension for/)).not.toBeInTheDocument();
  });
});

// DESIGN.md §9.12–9.13. A reply belongs to the view that requested it.
describe('KnowledgeBrowser while requests overlap', () => {
  function pending<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: Error) => void;
    const promise = new Promise<T>((success, failure) => {
      resolve = success;
      reject = failure;
    });
    return { promise, resolve, reject };
  }

  const first = knowledgeNode({ id: 'first', title: 'First page' });
  const second = knowledgeNode({ id: 'second', title: 'Second page' });
  const folder = knowledgeNode({ id: 'notes', title: 'Notes', kind: 'folder' });
  const list = async () => ({ nodes: [first, second, folder], nextCursor: null });
  const read = async (id: string) => ({
    node: id === first.id ? first : second,
    body: id,
    version: 'original',
  });
  const result = { nodes: [{ node: second, snippet: 'Latest result' }], nextCursor: null };

  function browse(overrides: Partial<KnowledgeClient>) {
    const user = userEvent.setup();
    const client = knowledgeClient({ list, read, ...overrides });
    render(<KnowledgeBrowser client={client} parentId={null} />);
    return {
      click: async (name: string) => user.click(await screen.findByRole('button', { name })),
      search: async (text: string) => {
        const field = screen.getByRole('textbox', { name: 'Search' });
        await user.clear(field);
        await user.type(field, `${text}{Enter}`);
      },
      type: async (text: string) =>
        user.type(await screen.findByRole('textbox', { name: 'Page body' }), text),
    };
  }

  it('keeps the latest search results and their end of list when the first search finishes last', async () => {
    const earlier = pending<KnowledgeSearchPage>();
    const { search } = browse({
      search: async (text) => (text === 'old' ? earlier.promise : result),
    });
    await search('old');
    await search('new');
    expect(await screen.findByText('Latest result')).toBeVisible();
    await act(async () =>
      earlier.resolve({ nodes: [{ node: first, snippet: 'Old result' }], nextCursor: 'more' })
    );
    expect(screen.getByText('Latest result')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Load earlier' })).not.toBeInTheDocument();
  });

  it('keeps the page opened last and its draft when the first read finishes', async () => {
    const earlier = pending<KnowledgeRead>();
    const { click, type } = browse({
      read: (id) => (id === first.id ? earlier.promise : read(id)),
    });
    await click(first.title);
    await click(second.title);
    await click('Edit');
    await type(' draft');
    const old = await read(first.id);
    await act(async () => earlier.resolve(old));
    expect(screen.getByRole('textbox', { name: 'Page body' })).toHaveValue('second draft');
    expect(screen.getByRole('heading', { name: second.title })).toBeVisible();
  });

  it('keeps the second folder and its cursor when the first folder finishes last', async () => {
    const earlier = pending<KnowledgeListPage>();
    const other = knowledgeNode({ id: 'maps', title: 'Maps', kind: 'folder' });
    const { click } = browse({
      list: async (parent, cursor) => {
        if (parent === folder.id) return earlier.promise;
        if (parent === other.id) {
          return cursor === 'maps-next'
            ? { nodes: [first], nextCursor: null }
            : { nodes: [second], nextCursor: 'maps-next' };
        }
        return { nodes: [folder, other], nextCursor: null };
      },
    });
    await click(folder.title);
    await click(other.title);
    expect(await screen.findByRole('button', { name: second.title })).toBeVisible();
    await act(async () => earlier.resolve({ nodes: [], nextCursor: null }));
    expect(screen.getByRole('button', { name: second.title })).toBeVisible();
    await click('Load earlier');
    expect(await screen.findByRole('button', { name: first.title })).toBeVisible();
  });

  it('keeps earlier folder pages out of a later search', async () => {
    const earlier = pending<KnowledgeListPage>();
    const { click, search } = browse({
      list: async (_, cursor) =>
        cursor ? earlier.promise : { nodes: [folder], nextCursor: 'more' },
      search: async () => result,
    });
    await click('Load earlier');
    await search('new');
    expect(await screen.findByText('Latest result')).toBeVisible();
    await act(async () => earlier.resolve({ nodes: [first], nextCursor: 'older' }));
    expect(screen.queryByRole('button', { name: first.title })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load earlier' })).not.toBeInTheDocument();
  });

  it('leaves a new page and its draft open when the previous save finishes', async () => {
    const saved = pending<{ version: string }>();
    const folderPage = knowledgeNode({ id: 'middle', title: 'Another page' });
    const { click, type } = browse({
      list: async () => ({ nodes: [first, folderPage, second], nextCursor: null }),
      read: async (id) =>
        id === folderPage.id ? { node: folderPage, body: 'other', version: 'old' } : read(id),
      saveText: () => saved.promise,
    });
    await click(first.title);
    await click('Edit');
    await type(' edit');
    await click('Save');
    await click(folderPage.title);
    await click(second.title);
    expect(screen.getByRole('textbox', { name: 'Page body' })).toHaveValue('first edit');
    await act(async () => saved.resolve({ version: 'saved' }));
    await click('Edit');
    await type(' draft');
    expect(screen.getByRole('heading', { name: second.title })).toBeVisible();
    expect(screen.getByRole('textbox', { name: 'Page body' })).toHaveValue('second draft');
  });

  it('does not report an abandoned search failure in the folder opened next', async () => {
    const earlier = pending<never>();
    const { click, search } = browse({
      list: async (parent) =>
        parent ? { nodes: [second], nextCursor: null } : { nodes: [folder], nextCursor: null },
      search: () => earlier.promise,
    });
    await search('old');
    await click(folder.title);
    expect(await screen.findByRole('button', { name: second.title })).toBeVisible();
    await act(async () => earlier.reject(new Error('Unavailable')));
    expect(screen.queryByText(/could not search/i)).not.toBeInTheDocument();
  });

  it('keeps typing during a save and saves the new text against the returned version', async () => {
    const saved = pending<{ version: string }>();
    const { click, type } = browse({
      saveText: async (_, body, version) => {
        if (body === 'first edit') return saved.promise;
        if (version !== 'saved') throw { kind: 'version-conflict', currentVersion: 'saved' };
        return { version: 'next' };
      },
    });
    await click(first.title);
    await click('Edit');
    await type(' edit');
    await click('Save');
    await click(second.title);
    await type(' continued');
    await act(async () => saved.resolve({ version: 'saved' }));
    expect(screen.getByRole('textbox', { name: 'Page body' })).toHaveValue('first edit continued');
    await click('Save');
    expect(await screen.findByText('first edit continued')).toBeVisible();
  });

  it('keeps the draft through failed search and read, and retries the requested list', async () => {
    let available = false;
    const { click, search, type } = browse({
      search: async () => {
        if (!available) throw new Error('Offline');
        return result;
      },
      read: async (id) => {
        if (id === second.id) throw new Error('Offline');
        return read(id);
      },
    });
    await click(first.title);
    await click('Edit');
    await type(' draft');
    await search('later');
    expect(await screen.findByText(/could not search/i)).toBeVisible();
    expect(screen.queryByRole('button', { name: first.title })).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Page body' })).toHaveValue('first draft');
    available = true;
    await click('Retry');
    await click(second.title);
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not open/i);
    expect(screen.getByRole('textbox', { name: 'Page body' })).toHaveValue('first draft');
  });

  it('keeps a failed search visible when an import completes', async () => {
    const files = pending<KnowledgeNode>();
    const lookup = pending<never>();
    const { search } = browse({ search: () => lookup.promise, importFile: () => files.promise });
    await search('later');
    await userEvent.upload(screen.getByLabelText('Import file'), new File(['data'], 'data.txt'));
    await act(async () => lookup.reject(new Error('Offline')));
    await act(async () => files.resolve(second));
    expect(screen.getByText(/could not search/i)).toBeVisible();
    expect(screen.queryByRole('button', { name: second.title })).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(second.title);
  });

  it('keeps earlier search hits when the host refreshes its folder snapshot', async () => {
    const search = async (_text: string, cursor?: string) =>
      cursor ? result : { nodes: [{ node: first, snippet: 'First result' }], nextCursor: 'more' };
    const browser = () => (
      <KnowledgeBrowser client={knowledgeClient({ list, search })} parentId={null} />
    );
    const view = render(browser());
    const user = userEvent.setup();
    await user.type(screen.getByRole('textbox', { name: 'Search' }), 'trail{Enter}');
    await user.click(await screen.findByRole('button', { name: 'Load earlier' }));
    expect(await screen.findByText('Latest result')).toBeVisible();
    view.rerender(browser());
    await act(async () => {});
    expect(screen.getByText('Latest result')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Load earlier' })).not.toBeInTheDocument();
  });

  it('keeps the draft when a save fails across earlier and later page choices', async () => {
    const opened = pending<KnowledgeRead>();
    const saved = pending<never>();
    const { click, type } = browse({
      read: (id) => (id === first.id ? read(id) : opened.promise),
      saveText: () => saved.promise,
    });
    await click(first.title);
    await click('Edit');
    await type(' edit');
    await click(second.title);
    await click('Save');
    await click(second.title);
    await act(async () => saved.reject(new Error('Offline')));
    await act(async () => opened.resolve(await read(second.id)));
    expect(screen.getByRole('alert')).toHaveTextContent(/could not save/i);
    expect(screen.getByRole('textbox', { name: 'Page body' })).toHaveValue('first edit');
  });
});
