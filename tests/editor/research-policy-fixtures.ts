/**
 * Hand-written answers in the shape each policy source returns (Crossref's
 * /prefixes/{p}/works, WordPress /wp-json/wp/v2/posts, the Federal
 * Register's documents.json, OSTI's /api/v1/records). Every title, person,
 * report number and DOI suffix here is invented; only the sites' own host
 * names and DOI prefixes are real, because the parsers check them.
 */

export const RAND_PREFIX = JSON.stringify({
  status: 'ok',
  message: {
    'total-results': 3,
    items: [
      {
        DOI: '10.7249/RRA9999-1',
        title: ['Pretend Deterrence in an Imaginary Strait'],
        author: [
          { given: 'Marlo', family: 'Fenwhistle' },
          { given: 'Tibby', family: 'Quorne' },
        ],
        issued: { 'date-parts': [[2024, 5]] },
        publisher: 'RAND Corporation',
        type: 'edited-book',
        'is-referenced-by-count': 3,
        URL: 'https://doi.org/10.7249/rra9999-1',
      },
      {
        // Under another prefix: not RAND's, dropped.
        DOI: '10.5555/zz.not-rand',
        title: ['A Stray Record'],
        issued: { 'date-parts': [[2020]] },
        publisher: 'Fictional Press',
        type: 'report',
      },
      {
        // A university press book with a RAND DOI: its own publisher, not marked free.
        DOI: '10.7249/cbz1234',
        title: ['Make-Believe Wars: A Book'],
        issued: { 'date-parts': [[2021]] },
        publisher: 'Oxford University Press',
        type: 'book',
      },
    ],
  },
});

export const CHATHAM_PREFIX = JSON.stringify({
  status: 'ok',
  message: {
    items: [
      {
        DOI: '10.55317/9780000000001',
        title: ['Invented Climate Finance for Nowhere'],
        author: [{ given: 'Perpetua', family: 'Lindqvist-Ovo' }],
        issued: { 'date-parts': [[2023, 3, 6]] },
        publisher: 'Royal Institute of International Affairs',
        type: 'report',
      },
    ],
  },
});

export const WP_ATLANTIC = JSON.stringify([
  {
    date: '2025-02-11T09:30:00',
    link: 'https://www.atlanticcouncil.org/blogs/new-atlanticist/imaginary-alliance-burden-sharing/',
    title: { rendered: 'Imaginary alliance burden&#8209;sharing <img src=x onerror="alert(1)">is overdue' },
    excerpt: { rendered: '<p>An invented argument about pretend allies and the money they do not spend [&hellip;]</p>\n' },
  },
  {
    // A note about a staff appearance: not a source, skipped.
    date: '2025-01-02T10:00:00',
    link: 'https://www.atlanticcouncil.org/insight-impact/in-the-news/someone-spoke-somewhere/',
    title: { rendered: 'Someone spoke somewhere' },
    excerpt: { rendered: '' },
  },
  {
    // Another host: dropped.
    date: '2025-01-03T10:00:00',
    link: 'https://elsewhere.example.com/not-theirs/',
    title: { rendered: 'Not their page' },
    excerpt: { rendered: '' },
  },
  {
    // A script link: dropped.
    date: '2025-01-04T10:00:00',
    link: 'javascript:alert(1)',
    title: { rendered: 'Bad link' },
    excerpt: { rendered: '' },
  },
]);

export const WP_NISKANEN = JSON.stringify([
  {
    date: '2024-09-17T12:08:09',
    link: 'https://www.niskanencenter.org/a-pretend-carbon-levy-for-nowhere/',
    title: { rendered: 'A pretend carbon levy for Nowhere&#8217;s budget' },
    excerpt: { rendered: '<p>Made-up analysis of a made-up levy.</p>' },
  },
]);

export const FED_REGISTER = JSON.stringify({
  description: "Documents matching 'pretend reactors'",
  count: 2,
  results: [
    {
      title: 'Imaginary Reactor Licensing; Standard Pretend Approval',
      abstract: 'The Commission of Make-Believe issues a pretend approval for an invented reactor.',
      agencies: [{ raw_name: 'COMMISSION OF MAKE-BELIEVE', name: 'Commission of Make-Believe', id: 999, slug: 'commission-of-make-believe' }],
      publication_date: '2025-06-04',
      html_url: 'https://www.federalregister.gov/documents/2025/06/04/2025-99999/imaginary-reactor-licensing',
      pdf_url: 'https://www.govinfo.gov/content/pkg/FR-2025-06-04/pdf/2025-99999.pdf',
      type: 'Notice',
      document_number: '2025-99999',
    },
    {
      // Not a Federal Register page: dropped.
      title: 'Off-site copy',
      html_url: 'https://mirror.example.net/fr/1',
      type: 'Rule',
      publication_date: '2024-01-01',
    },
  ],
});

export const OSTI_RECORDS = JSON.stringify([
  {
    title: 'Toy Modular Reactors in an Invented Grid Model',
    authors: [
      'Quillon, Ada Mae [Nowhere National Laboratory (NNL), Elsewhere, ZZ (United States)] (ORCID:0000000000000000)',
      'Brask, Tovin [Nowhere National Laboratory (NNL), Elsewhere, ZZ (United States)]',
    ],
    publication_date: '2025-09-30T00:00:00Z',
    description: 'We model pretend reactors on a pretend grid.',
    doi: '10.2172/9999999',
    product_type: 'Technical Report',
    research_orgs: ['Nowhere National Laboratory (NNL), Elsewhere, ZZ (United States)'],
    links: [
      { rel: 'citation', href: 'https://www.osti.gov/biblio/9999999' },
      { rel: 'fulltext', href: 'https://www.osti.gov/servlets/purl/9999999' },
    ],
  },
  {
    // No usable link and no DOI: dropped.
    title: 'Orphan Record',
    authors: [],
    links: [{ rel: 'citation', href: 'https://elsewhere.example.org/x' }],
  },
]);
