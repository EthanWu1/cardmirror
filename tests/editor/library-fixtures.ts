/**
 * Invented pages shaped like each library vendor's results and document
 * pages (no real data, no real accounts). Used by library-parse.test.ts.
 */

const P = 'hcpl.idm.oclc.org';
export const GALE_BASE = `https://go-gale-com.${P}/ps/basicSearch.do?prodId=AONE`;
export const NEWSBANK_BASE = `https://infoweb-newsbank-com.${P}/apps/news/results?p=NewsBank`;
export const EBSCO_BASE = `https://web-p-ebscohost-com.${P}/ehost/resultsadvanced?vid=1`;
export const PROQUEST_BASE = `https://www-proquest-com.${P}/naturalscience/results/ABC/1`;

export const GALE_RESULTS = `<!doctype html><html><head><title>Search Results</title></head><body>
<div class="search-results"><ol class="documentList">
  <li class="document-list-item">
    <h3 class="title"><a class="documentLink" href="/ps/retrieve.do?tabID=T002&resultListType=RESULT_LIST&docId=GALE%7CA100000001&prodId=AONE">Carbon Pricing and Growth: An Invented Study</a></h3>
    <div class="author">Alda Fictional; Bram Madeup</div>
    <div class="publication">Journal of Imaginary Economics</div>
    <div class="date">Mar. 3, 2021</div>
    <p class="snippet">A made-up abstract about carbon pricing.</p>
  </li>
  <li class="document-list-item">
    <h3 class="title"><a class="documentLink" href="https://go-gale-com.${P}/ps/retrieve.do?docId=GALE%7CA100000002">Second Invented Article</a></h3>
    <div class="publication">Fake Weekly</div>
    <div class="date">2019</div>
  </li>
</ol></div></body></html>`;

export const NEWSBANK_RESULTS = `<html><body><div class="search-hits">
  <article class="search-hits__hit">
    <h3 class="search-hits__hit__title"><a href="/apps/news/document-view?p=NewsBank&docref=news/1000000000000001">Bayou flood plan invented headline</a></h3>
    <ul class="search-hits__hit__meta">
      <li class="search-hits__hit__meta__item search-hits__hit__meta__item--source">Houston Chronicle (TX)</li>
      <li class="search-hits__hit__meta__item search-hits__hit__meta__item--display-date">June 2, 2022</li>
      <li class="search-hits__hit__meta__item search-hits__hit__meta__item--author">Casey Invented</li>
    </ul>
    <div class="search-hits__hit__prime-text">The invented city council voted…</div>
  </article>
</div></body></html>`;

export const EBSCO_RESULTS = `<html><body><ol class="result-list">
  <li class="result-list-li"><div class="result-list-record">
    <a class="title-link" href="/ehost/detail/detail?vid=2&sid=x&bdata=JnNpdGU9ZWhvc3QtbGl2ZQ%3d%3d#AN=99999999&db=tma">The Invented Cover Story</a>
    <div class="display-info">By: Dana Notreal. Time. 3/12/1999, Vol. 153 Issue 10, p40. 3p.</div>
  </div></li>
</ol></body></html>`;

export const PROQUEST_RESULTS = `<html><body><ul class="resultItems">
  <li class="resultItem ltr">
    <div class="truncatedResultsTitle"><a id="citationDocTitleLink_1" href="/naturalscience/docview/123456789/abstract/ABC/1?accountid=7">Invented Natural Science Paper</a></div>
    <div class="titleAuthorETC">Evan Fakename. Imaginary Science Letters; New York Vol. 12, Iss. 3, (Apr 2020): 55-60.</div>
    <div class="abstract">Invented abstract text.</div>
  </li>
</ul></body></html>`;

/** Unknown markup: only document-shaped links. */
export const GALE_UNKNOWN_MARKUP = `<html><body><div class="xyz"><div class="r">
  <span><a href="/apps/doc/A111/AONE?u=txshrpub100186&sid=bookmark">Fallback Found Title</a></span>
  <span class="source-name">Fallback Journal</span>
</div><a href="/ps/help.do">Help</a></div></body></html>`;

export const HOSTILE_RESULTS = `<html><body><ol class="documentList">
  <li class="document-list-item">
    <h3><a class="documentLink" href="/ps/retrieve.do?id=1">&lt;img src=x onerror=alert(1)&gt;Title<script>window.__pwned=1</script></a></h3>
    <div class="author">&lt;b&gt;Mallory&lt;/b&gt;</div>
    <p class="snippet"><img src=x onerror="window.__pwned=2">snippet<iframe src="javascript:alert(3)"></iframe></p>
  </li>
  <li class="document-list-item"><h3><a class="documentLink" href="javascript:alert(4)">JS link</a></h3></li>
  <li class="document-list-item"><h3><a class="documentLink" href="https://evil.example.com/ps/retrieve.do?id=9">Off-proxy link</a></h3></li>
  <li class="document-list-item"><h3><a class="documentLink" href="http://go-gale-com.${P}/ps/retrieve.do?id=8">Plain http link</a></h3></li>
</ol></body></html>`;

export const GALE_DOC_URL = `https://go-gale-com.${P}/ps/i.do?p=AONE&u=txshrpub100186&id=GALE%7CA100000001&v=2.1&it=r`;
export const GALE_DOC = `<html><head><title>Carbon Pricing and Growth - Gale Academic OneFile</title></head><body>
<div class="document-header"><h1 class="documentTitle">Carbon Pricing and Growth: An Invented Study</h1></div>
<div class="citation-info">
  <p>Author: Fictional, Alda</p>
  <p>Date: Mar. 3, 2021</p>
  <p>From: Journal of Imaginary Economics (Vol. 12, Issue 4)</p>
  <p>Publisher: Gale</p>
</div>
<div id="documentText">
  <p>First invented paragraph about carbon pricing and growth, long enough to be the body of the article text here.</p>
  <div class="advertisement">Subscribe to our newsletter today!</div>
  <p>Second invented paragraph, which continues the argument with more made-up words so that it is clearly text.</p>
  <p>Third invented paragraph closing the made-up article with a final thought on pricing and growth policy.</p>
</div>
<div class="source-citation">Source Citation: Gale Academic OneFile, link.gale.com/apps/doc/A100000001/AONE</div>
</body></html>`;

export const EBSCO_DOC = `<html><body><dl>
  <dt>Title:</dt><dd>The Invented Cover Story</dd>
  <dt>Authors:</dt><dd>Notreal, Dana</dd>
  <dt>Source:</dt><dd>Time; 3/12/1999, Vol. 153 Issue 10, p40, 3p</dd>
  <dt>Database:</dt><dd>EBSCOhost Time Magazine Archive</dd>
</dl><section id="FullText"><p>Invented full text of the cover story paragraph one, written for this test and nothing else at all.</p>
<p>Invented full text paragraph two, also made up so that the clean-up has something to read in the test.</p></section></body></html>`;
