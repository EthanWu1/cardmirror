// Read and cut visual harness. Run in the dev app's page (vite dev server,
// a document open): it opens the reader on an invented article, with no
// network. `window.__rc.error()` shows the error state instead.
(async () => {
  const m = await import('/src/editor/source-reader-ui.ts');
  const article = {
    meta: {
      authors: [{ name: 'Mara Quill', qual: 'Senior Fellow at the Harbor Institute' }],
      date: { year: 2025, month: 6, day: 2 },
      title: 'Tidal Grids and the Coming Storm Season',
      publication: 'The Lantern',
      url: 'https://lantern.example/2025/tidal-grids',
    },
    paragraphs: [
      'Coastal grids face a harder summer than any on record, and the operators who run them have said so in plain terms for months. Three of the five largest utilities on the bay filed emergency plans in April.',
      'Operators say storage, not generation, is the weak point. Batteries installed after the 2021 outages drain in hours when a storm parks over the bay for two days, and the diesel backups behind them were sized for a smaller load.',
      'The fix is not cheap. A study by the Harbor Institute puts the cost of a two-day reserve at $4.1 billion, most of it in long-duration storage that has not yet been built at this scale anywhere in the region.',
      'Regulators have until March to act on the storage plan. Three of five commissioners have not said how they will vote, and the two who have are split.',
      'If nothing changes, the operators warn, rolling outages during the next long storm are not a risk but a schedule.',
    ],
    unchecked: [],
  };
  const origin = { kind: 'page', label: 'Text from the web page', note: '' };
  window.__rc = {
    m,
    open: () => m.openSourceReader(null, { article, origin }),
    error: () =>
      m.openSourceReader(null, { source: 'https://lantern.example/paywalled' }, { fetcher: async () => ({ ok: false, error: 'The site asks you to sign in to read this.' }) }),
    loading: () => m.openSourceReader(null, { source: 'https://lantern.example/slow' }, { fetcher: () => new Promise(() => {}) }),
    select: (pa, a, pb, b) => {
      const pA = document.querySelector(`.pmd-sr-para[data-para="${pa}"]`);
      const pB = document.querySelector(`.pmd-sr-para[data-para="${pb}"]`);
      // Character offsets through any mark spans.
      const at = (p, n) => {
        const w = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
        for (let t = w.nextNode(); t; t = w.nextNode()) {
          if (n <= t.length) return [t, n];
          n -= t.length;
        }
        return [p, p.childNodes.length];
      };
      const r = document.createRange();
      r.setStart(...at(pA, a));
      r.setEnd(...at(pB, b));
      const s = document.getSelection();
      s.removeAllRanges();
      s.addRange(r);
      document.querySelector('.pmd-sr-scroll').focus();
    },
  };
  window.__rc.open();
  return 'ok';
})();
