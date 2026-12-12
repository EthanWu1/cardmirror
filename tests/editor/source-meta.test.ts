/** Card from URL: outlet names from an address, and byline / date / title
 *  lines at the top of pasted text. Invented names and sites. */
import { describe, expect, it } from 'vitest';
import { extractUrlMeta, outletFromUrl } from '../../src/editor/source-meta.js';

const now = new Date(2026, 11, 8);

describe('outletFromUrl', () => {
  it('names a known outlet, subdomains included', () => {
    expect(outletFromUrl('https://www.nytimes.com/2024/03/05/x.html')).toBe('New York Times');
    expect(outletFromUrl('https://edition.cnn.com/x')).toBe('CNN');
    expect(outletFromUrl('gao.gov/products/gao-24-1')).toBe('Government Accountability Office');
  });

  it('falls back to the bare host', () => {
    expect(outletFromUrl('https://www.lantern.example/a/b?c=1')).toBe('lantern.example');
  });

  it('does not match a host that only ends with a known name', () => {
    expect(outletFromUrl('https://notnytimes.com/x')).toBe('notnytimes.com');
  });
});

describe('extractUrlMeta', () => {
  it('reads a title, byline and date from the head of a paste', () => {
    const m = extractUrlMeta(['Harbour Towns Agree a Winter Truce', 'By Ann Lee and Bo Park', 'March 5, 2024', 'Two rival towns signed a deal on Monday.'], 'https://lantern.example/x', now);
    expect(m).not.toBeNull();
    expect(m!.title).toBe('Harbour Towns Agree a Winter Truce');
    expect(m!.author).toBe('Ann Lee and Bo Park');
    expect(m!.date).toMatchObject({ year: 2024, month: 3, day: 5 });
    expect(m!.publication).toBe('lantern.example');
    expect(m!.consumed).toEqual([0, 1, 2]);
  });

  it('takes a date from the byline line', () => {
    const m = extractUrlMeta(['By Ann Lee | Updated March 5, 2024', 'Body text follows here.'], 'https://www.reuters.com/x', now);
    expect(m!.author).toBe('Ann Lee');
    expect(m!.date?.year).toBe(2024);
    expect(m!.publication).toBe('Reuters');
  });

  it('is null without a date', () => {
    expect(extractUrlMeta(['By Ann Lee', 'Body text follows here.'], 'https://lantern.example/x', now)).toBeNull();
  });

  it('stops at the first line of body text', () => {
    const m = extractUrlMeta(['March 5, 2024', 'Two rival towns signed a deal on Monday.', 'By Ann Lee'], 'https://lantern.example/x', now);
    expect(m!.author).toBeNull();
    expect(m!.consumed).toEqual([0]);
  });
});
