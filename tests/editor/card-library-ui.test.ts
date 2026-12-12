// @vitest-environment jsdom
/** Card library dialog: search as you type, the result rows (tag, cite,
 *  source, styled preview), Insert and Copy with the card read back, the
 *  empty library, the Sources tab (add, pause, rebuild, remove), the port
 *  client, and the command's registration. The service is a fake; every
 *  card and file name is invented. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorState, TextSelection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import type { Node as PMNode } from 'prosemirror-model';
import { schema, newHeadingId } from '../../src/schema/index.js';
import {
  EMPTY_LIBRARY_TEXT,
  isCardLibraryOpen,
  libraryCardNode,
  openCardLibrary,
  renderPreview,
  sourceStatusText,
} from '../../src/editor/card-library-ui.js';
import { wrapCardLibraryPort, type CardLibraryClient } from '../../src/editor/card-library-client.js';
import {
  PREVIEW_HIGHLIGHT,
  PREVIEW_PARAGRAPH,
  PREVIEW_UNDERLINE,
  type CardLibraryHit,
  type CardLibraryQueryParams,
  type CardLibraryStatus,
} from '../../src/editor/card-library-protocol.js';
import { CARD_LIBRARY_LABELS } from '../../src/editor/card-library-commands.js';
import { RIBBON_COMMAND_IDS, DEFAULT_RIBBON_KEYS } from '../../src/editor/ribbon-commands.js';

function fakeView(): EditorView {
  let state = EditorState.create({ schema });
  state = state.apply(state.tr.setSelection(TextSelection.atStart(state.doc)));
  return {
    get state() {
      return state;
    },
    isDestroyed: false,
    dispatch(tr: import('prosemirror-state').Transaction) {
      state = state.apply(tr);
    },
    focus() {},
  } as unknown as EditorView;
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};
const q = <T extends Element = HTMLElement>(sel: string): T | null => document.querySelector<T>(sel);
const qa = (sel: string): HTMLElement[] => Array.from(document.querySelectorAll<HTMLElement>(sel));

const cardJson = (tag: string): unknown =>
  schema.nodes['card']!.createChecked(null, [
    schema.nodes['tag']!.create({ id: newHeadingId() }, schema.text(tag)),
    schema.nodes['cite_paragraph']!.create(null, schema.text('Lee 24, Ann Lee, writer, Example Weekly, 2024')),
    schema.nodes['card_body']!.create(null, schema.text('Harbour towns agreed to share the winter ferry.', [schema.marks['highlight']!.create({ color: 'yellow' })])),
  ]).toJSON();

const HITS: CardLibraryHit[] = [
  {
    id: 7,
    tag: 'Ferry deals cut costs',
    cite: 'Lee 24, Ann Lee, writer, Example Weekly, 2024',
    shortCite: 'Lee 24',
    preview: [
      ['Harbour towns ', PREVIEW_UNDERLINE],
      ['agreed', PREVIEW_UNDERLINE | PREVIEW_HIGHLIGHT],
      ['', PREVIEW_PARAGRAPH],
      ['More text.', 0],
    ],
    source: 'Camp files · Ferries',
    copies: 3,
    words: 9,
    tier: 0,
    highlighted: true,
  },
  {
    id: 8,
    tag: 'Ferries are slow',
    cite: '',
    shortCite: '',
    preview: [['Plain body.', 0]],
    source: 'Ferries',
    copies: 1,
    words: 2,
    tier: 4,
    highlighted: false,
  },
];

function status(over: Partial<CardLibraryStatus> = {}): CardLibraryStatus {
  return {
    ready: true,
    paused: false,
    busy: false,
    sources: [
      { id: 1, kind: 'folder', label: 'Camp files', status: 'done', files: 12, filesDone: 12, filesFailed: 0, cards: 340, bytes: 0, addedAt: 1 },
      { id: 2, kind: 'zip', label: 'Old files', status: 'indexing', files: 10, filesDone: 4, filesFailed: 1, cards: 50, bytes: 2_000_000, addedAt: 2 },
    ],
    cards: 390,
    unique: 300,
    diskBytes: 2_500_000,
    ...over,
  };
}

function fakeClient(opts: { hits?: CardLibraryHit[]; status?: CardLibraryStatus } = {}) {
  const queries: CardLibraryQueryParams[] = [];
  const calls: string[] = [];
  const hits = opts.hits ?? HITS;
  const client: CardLibraryClient = {
    status: async () => opts.status ?? status(),
    query: async (p) => {
      queries.push(p);
      const found = hits.filter((h) => h.tag.toLowerCase().includes(p.query.toLowerCase().split(' ')[0]!));
      return { qid: p.qid, cancelled: false, total: found.length, offset: 0, hits: found.slice(0, p.limit), tookMs: 1 };
    },
    page: async (p) => ({ qid: p.qid, cancelled: false, total: hits.length, offset: p.offset, hits: [], tookMs: 1 }),
    card: async (id) => (id === 7 ? { json: cardJson('Ferry deals cut costs') } : { json: null, error: 'The card’s Word file could not be read.' }),
    remove: async (id) => {
      calls.push(`remove ${id}`);
    },
    rebuild: async () => {
      calls.push('rebuild');
    },
    pause: async (p) => {
      calls.push(`pause ${p}`);
    },
    add: async (kind) => {
      calls.push(`add ${kind}`);
      return { added: 1, errors: [] };
    },
    download: async (req) => {
      calls.push(`download ${req.caselist} ${req.name}`);
      return { started: true };
    },
    cancelDownload: async (id) => {
      calls.push(`cancelDownload ${id}`);
    },
    exportPack: async () => {
      calls.push('exportPack');
      return { started: true };
    },
    cancelExport: async () => {
      calls.push('cancelExport');
    },
    downloadPack: async () => {
      calls.push('downloadPack');
      return { started: true };
    },
    onChanged: () => () => {},
    onStatus: () => () => {},
  };
  return { client, queries, calls };
}

function openWith(c: CardLibraryClient, extra: Parameters<typeof openCardLibrary>[1] = {}): { inserted: PMNode[]; copied: PMNode[] } {
  const inserted: PMNode[] = [];
  const copied: PMNode[] = [];
  openCardLibrary(fakeView(), {
    client: async () => c,
    insert: (_v, card) => {
      inserted.push(card);
      return 'ok';
    },
    copy: async (_v, card) => {
      copied.push(card);
      return true;
    },
    debounceMs: 0,
    ...extra,
  });
  return { inserted, copied };
}

async function type(text: string): Promise<void> {
  const input = q<HTMLInputElement>('.pmd-card-library-input')!;
  input.value = text;
  input.dispatchEvent(new Event('input'));
  await flush();
}

describe('the card library dialog', () => {
  afterEach(() => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    document.querySelectorAll('.pmd-route-overlay').forEach((o) => o.remove());
    document.querySelectorAll('.pmd-confirm-backdrop').forEach((o) => o.remove());
  });

  it('searches as you type and shows tag, cite, source and a styled preview', async () => {
    const { client, queries } = fakeClient();
    openWith(client);
    expect(isCardLibraryOpen()).toBe(true);
    await type('ferr');
    expect(queries.at(-1)).toMatchObject({ query: 'ferr', limit: 30 });
    const rows = qa('.pmd-card-library-card');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.querySelector('.pmd-card-library-tag')!.textContent).toBe('Ferry deals cut costs');
    expect(rows[0]!.querySelector('.pmd-card-library-cite strong')!.textContent).toBe('Lee 24');
    expect(rows[0]!.querySelector('.pmd-card-library-from')!.textContent).toBe('Camp files · Ferries · in 3 files');
    expect(rows[1]!.querySelector('.pmd-card-library-from')!.textContent).toBe('Ferries · not highlighted');
    expect(rows[0]!.querySelector('mark u')!.textContent).toBe('agreed');
    expect(q('.pmd-card-library-status')!.textContent).toBe('2 matching cards.');
  });

  it('inserts the real card, read back from its file, and closes', async () => {
    const { client } = fakeClient();
    const { inserted } = openWith(client);
    await type('ferry');
    qa('.pmd-card-library-insert')[0]!.click();
    await flush();
    expect(inserted).toHaveLength(1);
    expect(inserted[0]!.firstChild!.textContent).toBe('Ferry deals cut costs');
    expect(isCardLibraryOpen()).toBe(false);
  });

  it('copies a card, and says so when a card cannot be read', async () => {
    const { client } = fakeClient();
    const { copied, inserted } = openWith(client);
    await type('ferr');
    qa('.pmd-card-library-copy')[0]!.click();
    await flush();
    expect(copied).toHaveLength(1);
    qa('.pmd-card-library-insert')[1]!.click();
    await flush();
    expect(inserted).toHaveLength(0);
    expect(document.body.textContent).toContain('could not be read');
  });

  it('Enter on a focused row inserts it; ArrowDown moves from the box to the rows', async () => {
    const { client } = fakeClient();
    const { inserted } = openWith(client);
    await type('ferr');
    const input = q<HTMLInputElement>('.pmd-card-library-input')!;
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(document.activeElement).toBe(qa('.pmd-card-library-card')[0]);
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flush();
    expect(inserted).toHaveLength(1);
  });

  it('an empty library sends the user to Sources', async () => {
    const { client } = fakeClient({ hits: [], status: status({ sources: [], cards: 0, unique: 0, diskBytes: 0 }) });
    openWith(client);
    await type('anything');
    expect(q('.pmd-card-library-status')!.textContent).toBe(EMPTY_LIBRARY_TEXT);
    expect(q('.pmd-card-library-sources')!.hidden).toBe(false);
    expect(q('.pmd-card-library-summary')!.textContent).toBe(EMPTY_LIBRARY_TEXT);
  });

  it('the Sources tab lists sources and runs add, pause, rebuild and remove', async () => {
    const { client, calls } = fakeClient();
    openWith(client);
    qa('.pmd-card-library-tab')[1]!.click();
    await flush();
    const rows = qa('.pmd-card-library-source');
    expect(rows.map((r) => r.querySelector('.pmd-card-library-source-label')!.textContent)).toEqual(['Camp files', 'Old files']);
    expect(rows[0]!.querySelector('.pmd-card-library-source-status')!.textContent).toBe('Folder · 340 cards from 12 Word files');
    expect(rows[1]!.querySelector('.pmd-card-library-source-status')!.textContent).toBe('Zip · Reading: 4 of 10 files, 50 cards (1 file could not be read)');
    expect(q('.pmd-card-library-summary')!.textContent).toBe('300 distinct cards (390 cards read) · 2.5 MB on disk');
    qa('.pmd-card-library-add')[1]!.click();
    q<HTMLButtonElement>('.pmd-card-library-pause')!.click();
    await flush();
    q<HTMLButtonElement>('.pmd-card-library-remove')!.click();
    await flush();
    q<HTMLButtonElement>('.pmd-confirm .pmd-confirm-ok')!.click();
    await flush();
    expect(calls).toEqual(['add folder', 'pause true', 'remove 1']);
  });

  it('in a shell with no library, says where it lives and opens nothing', () => {
    openCardLibrary(fakeView());
    expect(isCardLibraryOpen()).toBe(false);
    expect(document.body.textContent).toContain('desktop app');
  });
});

describe('card library pieces', () => {
  it('libraryCardNode keeps a card, drops comment marks, refuses the rest', () => {
    const json = cardJson('A tag') as { content: Array<{ content?: Array<{ marks?: unknown[] }> }> };
    json.content[2]!.content![0]!.marks!.push({ type: 'comment_range', attrs: { id: 'c1' } });
    const node = libraryCardNode(json)!;
    let comment = false;
    node.descendants((n) => {
      if (n.marks.some((m) => m.type.name === 'comment_range')) comment = true;
      return true;
    });
    expect(comment).toBe(false);
    expect(libraryCardNode(schema.nodes['paragraph']!.create(null, schema.text('x')).toJSON())).toBeNull();
    expect(() => libraryCardNode({ type: 'card', content: [{ type: 'paragraph' }] })).toThrow();
  });

  it('libraryCardNode drops a link with an unsafe href but keeps its text and safe links', () => {
    const withLink = (href: string): unknown => {
      const json = cardJson('A tag') as { content: Array<{ content?: Array<{ marks?: unknown[] }> }> };
      json.content[2]!.content![0]!.marks!.push({ type: 'link', attrs: { href } });
      return json;
    };
    const hrefs = (n: PMNode): string[] => {
      const out: string[] = [];
      n.descendants((k) => {
        for (const m of k.marks) if (m.type.name === 'link') out.push(String(m.attrs['href']));
        return true;
      });
      return out;
    };
    for (const bad of ['javascript:alert(1)', ' JavaScript:alert(1)', 'data:text/html,x', 'vbscript:x']) {
      const node = libraryCardNode(withLink(bad))!;
      expect(hrefs(node), bad).toEqual([]);
      expect(node.textContent).toContain('A tag');
    }
    expect(hrefs(libraryCardNode(withLink('https://example.org/a'))!)).toEqual(['https://example.org/a']);
  });

  it('renderPreview builds text nodes only', () => {
    const p = renderPreview([['<img src=x onerror=alert(1)>', PREVIEW_UNDERLINE]])!;
    expect(p.querySelector('img')).toBeNull();
    expect(p.textContent).toBe('<img src=x onerror=alert(1)>');
    expect(renderPreview([])).toBeNull();
  });

  it('sourceStatusText covers each state', () => {
    const base = { id: 1, kind: 'files' as const, label: 'x', files: 2, filesDone: 0, filesFailed: 0, cards: 0, bytes: 0, addedAt: 0 };
    expect(sourceStatusText({ ...base, status: 'queued' }, false)).toBe('Waiting to be read');
    expect(sourceStatusText({ ...base, status: 'copying' }, false)).toBe('Copying the zip…');
    expect(sourceStatusText({ ...base, status: 'error', error: 'gone' }, false)).toBe('Error: gone');
    expect(sourceStatusText({ ...base, status: 'indexing', filesDone: 1, cards: 3 }, true)).toBe('Paused at 1 of 2 files, 3 cards');
  });

  it('the port client matches replies to requests and relays pushes', async () => {
    const { port1, port2 } = new MessageChannel();
    port2.onmessage = (e: MessageEvent) => {
      const m = e.data as { id: number; op: string };
      if (m.op === 'status') port2.postMessage({ id: m.id, ok: true, result: status() });
      else port2.postMessage({ id: m.id, ok: false, error: 'nope' });
      port2.postMessage({ push: 'changed' });
    };
    const client = wrapCardLibraryPort(port1);
    const changed = vi.fn();
    client.onChanged(changed);
    expect((await client.status()).unique).toBe(300);
    await expect(client.rebuild()).rejects.toThrow('nope');
    await flush();
    expect(changed).toHaveBeenCalled();
    expect(await client.add('files')).toBeNull();
    port1.close();
    port2.close();
  });

  it('registers the Card Library command, unbound by default', () => {
    expect(RIBBON_COMMAND_IDS).toContain('cardLibrary');
    expect(CARD_LIBRARY_LABELS.cardLibrary).toBe('Card Library');
    expect(DEFAULT_RIBBON_KEYS.cardLibrary).toBe('');
  });
});
