/**
 * Fake GDELT DOC 2.0 artlist answers, in the live answer's shape
 * ({"articles": [{url, url_mobile, title, seendate, socialimage, domain,
 * language, sourcecountry}]}). Every outlet, headline and address is
 * invented (example.* and .test domains, plus a few well-known outlet
 * domains with made-up paths to test outlet names and the paywall list).
 */

const row = (url: string, title: string, seendate: string, domain: string, language = 'English', sourcecountry = 'United States'): Record<string, string> => ({
  url,
  url_mobile: '',
  title,
  seendate,
  socialimage: '',
  domain,
  language,
  sourcecountry,
});

export const GDELT_ARTLIST = JSON.stringify({
  articles: [
    row('https://news.example.com/2026/12/zorbium-levy-cuts-emissions', 'Zorbium levy cuts emissions , study finds - News Example', '20261205T101500Z', 'news.example.com'),
    // The same page again (www and a tracking query): merged.
    row('https://www.news.example.com/2026/12/zorbium-levy-cuts-emissions/?utm_source=feed', 'Zorbium levy cuts emissions , study finds', '20261205T103000Z', 'news.example.com'),
    row('https://www.nytimes.com/2026/11/20/climate/zorbium-levy.html', 'The fight over the zorbium levy', '20261120T080000Z', 'nytimes.com'),
    // The same story at another outlet (same headline): merged, "also in".
    row('https://wire.example.org/zorbium-levy-cuts-emissions', 'Zorbium levy cuts emissions, study finds', '20261205T120000Z', 'wire.example.org'),
    row('https://journal.example.de/zorbium', 'Zorbium-Abgabe senkt Emissionen', '20261206T090000Z', 'journal.example.de', 'German', 'Germany'),
    row('https://old.example.net/zorbium-history', 'A short history of zorbium pricing', '20260915T000000Z', 'old.example.net'),
    row('javascript:alert(1)', 'Hostile address dropped', '20261201T000000Z', 'evil.test'),
    row('https://short.example.com/x', 'Short', '20261201T000000Z', 'short.example.com'),
    row('https://www.theguardian.com/environment/2026/dec/01/zorbium-levy-explainer', 'Zorbium levy: what it means <b>for you</b>', '20261201T000000Z', 'theguardian.com'),
  ],
});

/** A search with no match: GDELT answers an empty object. */
export const GDELT_EMPTY = '{}';

/** GDELT's busy note is plain text, not JSON. */
export const GDELT_BUSY_TEXT = 'Please limit requests to one every 5 seconds.';
