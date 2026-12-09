/**
 * Hand-written answers in the shape each scholarly service returns. Every
 * paper, person, journal and DOI here is invented.
 */

export const OPENALEX_SEARCH = JSON.stringify({
  meta: { count: 2 },
  results: [
    {
      id: 'https://openalex.org/W1000000001',
      doi: 'https://doi.org/10.5555/zz.2025.001',
      title: 'Imaginary Levies and the Invented Economy',
      display_name: 'Imaginary Levies and the Invented Economy',
      publication_date: '2025-03-14',
      publication_year: 2025,
      type: 'article',
      cited_by_count: 41,
      authorships: [
        {
          author: { id: 'https://openalex.org/A900000001', display_name: 'Wren Quillfeather' },
          institutions: [{ display_name: 'University of Nowhere' }],
        },
        { author: { id: 'https://openalex.org/A900000002', display_name: 'Pell Marchbank' }, institutions: [] },
      ],
      primary_location: {
        is_oa: false,
        landing_page_url: 'https://journal.example.org/article/001',
        pdf_url: null,
        source: { display_name: 'Journal of Pretend Economics', type: 'journal', is_in_doaj: false, host_organization_name: 'Fictional Press' },
      },
      best_oa_location: {
        is_oa: true,
        landing_page_url: 'https://repo.example.edu/handle/77',
        pdf_url: 'https://repo.example.edu/bitstream/77/paper.pdf',
        source: { display_name: 'Nowhere Repository', type: 'repository' },
      },
      locations: [
        { is_oa: false, landing_page_url: 'https://journal.example.org/article/001', source: { display_name: 'Journal of Pretend Economics' } },
        { is_oa: true, landing_page_url: 'https://arxiv.org/abs/2501.00001', pdf_url: 'https://arxiv.org/pdf/2501.00001', source: { display_name: 'arXiv' } },
      ],
      open_access: { is_oa: true, oa_url: 'https://repo.example.edu/handle/77?view=full' },
      ids: { pmcid: 'https://www.ncbi.nlm.nih.gov/pmc/articles/PMC1234567' },
      biblio: { volume: '12', issue: '3', first_page: '45', last_page: '67' },
      abstract_inverted_index: { We: [0], study: [1], imaginary: [2], levies: [3] },
    },
    {
      id: 'https://openalex.org/W1000000002',
      doi: 'https://doi.org/10.5555/zz.2019.777',
      title: 'A Paywalled Survey of Make-Believe Markets',
      publication_date: '2019-06-01',
      type: 'article',
      cited_by_count: 900,
      authorships: [{ author: { id: 'https://openalex.org/A900000003', display_name: 'Ozzie Tumbleweed' }, institutions: [] }],
      primary_location: {
        landing_page_url: 'https://journal.example.org/article/777',
        source: { display_name: 'Review of Nonexistent Studies', type: 'journal', is_in_doaj: true },
      },
      best_oa_location: null,
      locations: [],
      open_access: { is_oa: false, oa_url: null },
      ids: {},
      biblio: {},
    },
  ],
});

export const SEMANTIC_SCHOLAR_SEARCH = JSON.stringify({
  total: 2,
  data: [
    {
      paperId: 'abc123',
      title: 'Imaginary levies and the invented economy',
      authors: [{ name: 'Wren Quillfeather' }, { name: 'Pell Marchbank' }],
      year: 2025,
      publicationDate: '2025-03-14',
      venue: 'J. Pretend Econ.',
      journal: { name: 'Journal of Pretend Economics', volume: '12', pages: '45-67' },
      externalIds: { DOI: '10.5555/ZZ.2025.001', ArXiv: '2501.00001' },
      openAccessPdf: { url: 'https://s2.example.org/pdf/abc123.pdf' },
      citationCount: 44,
      publicationTypes: ['JournalArticle'],
    },
    {
      paperId: 'def456',
      title: 'Toy Models of Pretend Pricing',
      authors: [{ name: 'Juniper Ashgrove' }],
      year: 2024,
      publicationDate: null,
      venue: '',
      externalIds: { ArXiv: '2402.09999', PubMedCentral: '7654321' },
      openAccessPdf: null,
      citationCount: 3,
      publicationTypes: null,
    },
  ],
});

export const CROSSREF_SEARCH = JSON.stringify({
  status: 'ok',
  message: {
    items: [
      {
        DOI: '10.5555/zz.2019.777',
        title: ['A Paywalled Survey of Make-Believe Markets'],
        author: [{ given: 'Ozzie', family: 'Tumbleweed', affiliation: [{ name: 'Institute of Hypotheticals' }] }],
        issued: { 'date-parts': [[2019, 6, 1]] },
        'container-title': ['Review of Nonexistent Studies'],
        publisher: 'Fictional Press',
        type: 'journal-article',
        'is-referenced-by-count': 880,
        URL: 'https://doi.org/10.5555/zz.2019.777',
        volume: '4',
        page: '1-20',
      },
      {
        DOI: '10.5555/zz.report.5',
        title: ['Field Notes on Fake Fiscal Policy'],
        subtitle: ['A Working Paper'],
        author: [{ name: 'Ministry of Imaginary Finance' }],
        issued: { 'date-parts': [[2023]] },
        type: 'report',
        'is-referenced-by-count': 0,
      },
    ],
  },
});

export const ARXIV_SEARCH = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <title>ArXiv Query</title>
  <entry>
    <id>http://arxiv.org/abs/2402.09999v2</id>
    <published>2024-02-10T00:00:00Z</published>
    <title>Toy Models of
      Pretend Pricing</title>
    <summary>We build toy models.</summary>
    <author><name>Juniper Ashgrove</name><arxiv:affiliation>Polytechnic of Elsewhere</arxiv:affiliation></author>
  </entry>
  <entry>
    <id>http://arxiv.org/abs/2410.12345v1</id>
    <published>2024-10-01T00:00:00Z</published>
    <title>Speculative Taxation in Dream Worlds</title>
    <summary>A dream.</summary>
    <author><name>Basil Nettlefold</name></author>
    <arxiv:doi>10.5555/zz.dream.1</arxiv:doi>
  </entry>
</feed>`;

export const OPENALEX_AUTHORS = JSON.stringify({
  results: [
    { id: 'https://openalex.org/A900000001', works_count: 58, summary_stats: { h_index: 21 } },
    { id: 'https://openalex.org/A900000003', works_count: 12, summary_stats: { h_index: 5 } },
  ],
});

export const OPENALEX_REFERENCES = JSON.stringify({
  id: 'https://openalex.org/W1000000001',
  referenced_works: ['https://openalex.org/W1000000002', 'https://openalex.org/W1000000003'],
});
