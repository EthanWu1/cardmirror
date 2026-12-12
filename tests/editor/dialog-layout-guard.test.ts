/**
 * Dialog layout guard (style.css → "Dialog system"): every modal dialog
 * stays inside the window at any size — e.g. an 800×560 laptop window —
 * with its body scrolling and its buttons always on screen, and nothing
 * spilling sideways.
 *
 * The contract, per dialog class:
 *  - the scrim (overlay) pads the window by --pmd-dialog-margin;
 *  - the guard rule caps max-width / max-height to the window
 *    (calc(100vw|100vh - 2 * margin)) and scrolls vertically only;
 *  - no other rule sets a raw max-width / max-height on the dialog — a
 *    family narrows the cap with --pmd-dialog-max-w / --pmd-dialog-max-h;
 *  - min-width / min-height never force the dialog past a small window
 *    (≤ 360px / 320px, or wrapped in min() / a % / viewport unit);
 *  - the scroller is declared: either the dialog itself (its button row
 *    sticks to the bottom) or a body element that flexes and scrolls.
 *
 * Every dialog class the code creates must be listed in DIALOGS — covered,
 * or pending with a reason — so a new dialog cannot skip the guard.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = process.cwd();
const css = readFileSync(resolve(ROOT, 'src/editor/style.css'), 'utf8');

// ---- tiny CSS reader: flat list of { selectors, decls } (media blocks flattened)
interface Rule {
  selectors: string[];
  decls: Map<string, string>;
}
function parseCss(text: string): Rule[] {
  const src = text.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules: Rule[] = [];
  const walk = (s: string): void => {
    let i = 0;
    while (i < s.length) {
      const open = s.indexOf('{', i);
      if (open < 0) return;
      const prelude = s.slice(i, open).trim();
      let depth = 1;
      let j = open + 1;
      while (j < s.length && depth > 0) {
        if (s[j] === '{') depth++;
        else if (s[j] === '}') depth--;
        j++;
      }
      const body = s.slice(open + 1, j - 1);
      if (prelude.startsWith('@')) {
        if (/^@(media|supports|layer)/.test(prelude)) walk(body);
      } else {
        const decls = new Map<string, string>();
        for (const part of body.split(';')) {
          const c = part.indexOf(':');
          if (c < 0) continue;
          decls.set(part.slice(0, c).trim(), part.slice(c + 1).trim());
        }
        rules.push({ selectors: splitSelectors(prelude), decls });
      }
      i = j;
    }
  };
  walk(src);
  return rules;
}
function splitSelectors(prelude: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of prelude) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
/** The compound selector an element must match itself (the last one). */
function subject(sel: string): string {
  let depth = 0;
  let last = 0;
  for (let i = 0; i < sel.length; i++) {
    const ch = sel[i]!;
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (depth === 0 && /[\s>+~]/.test(ch)) last = i + 1;
  }
  return sel.slice(last);
}
const hasClass = (compound: string, cls: string): boolean =>
  new RegExp(`\\.${cls}(?![\\w-])`).test(compound.replace(/:(?:not|has)\([^)]*\)/g, ''));

const rules = parseCss(css);

// ---- what the code creates
function walkSrc(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walkSrc(p, out);
    else if (/\.ts$/.test(name)) out.push(readFileSync(p, 'utf8'));
  }
}
const sources: string[] = [];
walkSrc(resolve(ROOT, 'src'), sources);
const code = sources.join('\n');
const discovered = new Set<string>();
for (const m of code.matchAll(/\bpmd-[a-z0-9-]+-dialog(?:-wide)?(?![\w-])/g)) discovered.add(m[0]);
// Dialog roots whose class name does not end in -dialog.
for (const extra of ['pmd-confirm', 'pmd-selfref-picker', 'pmd-voice-calibrate', 'pmd-file-tool-progress']) {
  if (code.includes(`'${extra}'`) || code.includes(`'${extra} `) || code.includes(` ${extra}'`)) discovered.add(extra);
}

type Entry =
  | { overlay: string; scroller: 'self'; footer?: string }
  | { overlay: string; scroller: string; footer?: string; footerInBody?: boolean }
  | { extends: string }
  | { pending: string };

/** Every dialog class the code creates. A modifier (`extends`) inherits its
 *  base's scrim, scroller and footer; its own rules are still checked. */
const DIALOGS: Record<string, Entry> = {
  'pmd-route-dialog': { overlay: 'pmd-route-overlay', scroller: 'self', footer: 'pmd-route-buttons' },
  'pmd-text-prompt-dialog': { extends: 'pmd-route-dialog' },
  'pmd-checklist-dialog': { extends: 'pmd-route-dialog' },
  'pmd-send-custom-dialog': { extends: 'pmd-route-dialog' },
  'pmd-caselist-dialog': { extends: 'pmd-route-dialog' },
  'pmd-scout-dialog': { extends: 'pmd-route-dialog' },
  'pmd-cfu-dialog': { extends: 'pmd-route-dialog' },
  'pmd-sr-paste-dialog': { extends: 'pmd-route-dialog' },
  'pmd-research-dialog': { extends: 'pmd-route-dialog' },
  'pmd-rin-dialog': { extends: 'pmd-route-dialog' },
  'pmd-learn-create-dialog': { extends: 'pmd-route-dialog' },
  'pmd-morph-dialog': { extends: 'pmd-route-dialog' },
  'pmd-pane-route-dialog': { extends: 'pmd-route-dialog' },
  'pmd-plugin-browse-dialog': { extends: 'pmd-route-dialog' },
  'pmd-plugin-settings-dialog': { extends: 'pmd-route-dialog' },
  'pmd-rejoin-dialog': { extends: 'pmd-route-dialog' },
  'pmd-selfref-picker': { extends: 'pmd-route-dialog' },
  'pmd-voice-calibrate': { extends: 'pmd-route-dialog' },
  'pmd-file-tool-progress': { extends: 'pmd-route-dialog' },
  'pmd-confirm': { overlay: 'pmd-confirm-backdrop', scroller: 'self', footer: 'pmd-confirm-actions' },
  'pmd-prompt-dialog': { overlay: 'pmd-prompt-overlay', scroller: 'self', footer: 'pmd-prompt-footer' },
  'pmd-settings-dialog': { overlay: 'pmd-settings-overlay', scroller: 'pmd-settings-list' },
  'pmd-clod-dialog': { overlay: 'pmd-clod-overlay', scroller: 'pmd-clod-body', footer: 'pmd-clod-footer' },
  'pmd-save-as-dialog': { overlay: 'pmd-save-as-overlay', scroller: 'pmd-save-as-body', footer: 'pmd-save-as-footer', footerInBody: true },
  'pmd-qc-add-dialog': { overlay: 'pmd-qc-add-overlay', scroller: 'pmd-qc-add-body', footer: 'pmd-qc-add-footer', footerInBody: true },
  'pmd-bulk-dialog': { overlay: 'pmd-bulk-overlay', scroller: 'pmd-bulk-body', footer: 'pmd-bulk-actions', footerInBody: true },
  'pmd-recover-dialog': { extends: 'pmd-bulk-dialog' },
  'pmd-recover-dialog-wide': { extends: 'pmd-bulk-dialog' },
  'pmd-card-preview-dialog': { extends: 'pmd-bulk-dialog' },
  'pmd-inbox-dialog': { extends: 'pmd-bulk-dialog' },
  'pmd-clean-prot-dialog': { extends: 'pmd-bulk-dialog' },
  'pmd-clean-overwrite-dialog': { extends: 'pmd-bulk-dialog' },
  'pmd-reference-dialog': { overlay: 'pmd-reference-overlay', scroller: 'pmd-reference-body' },
  'pmd-select-speech-dialog': { overlay: 'pmd-select-speech-overlay', scroller: 'pmd-select-speech-list', footer: 'pmd-select-speech-footer' },
  'pmd-list-pick-dialog': { overlay: 'pmd-list-pick-overlay', scroller: 'pmd-list-pick-list' },
  'pmd-goto-card-dialog': { extends: 'pmd-list-pick-dialog' },
  'pmd-bench-dialog': { overlay: 'pmd-bench-overlay', scroller: 'pmd-bench-list', footer: 'pmd-bench-footer' },
};

const isBase = (e: Entry): e is Extract<Entry, { overlay: string }> => 'overlay' in e;
const baseOf = (cls: string): string => {
  const e = DIALOGS[cls]!;
  return 'extends' in e ? e.extends : cls;
};

/** Rules whose subject compound carries `cls`. */
const subjectRules = (cls: string): Array<{ rule: Rule; sel: string }> => {
  const out: Array<{ rule: Rule; sel: string }> = [];
  for (const rule of rules)
    for (const sel of rule.selectors) if (hasClass(subject(sel), cls)) out.push({ rule, sel });
  return out;
};
const isGuard = (r: Rule): boolean =>
  /calc\(100vw - 2 \* var\(--pmd-dialog-margin\)\)/.test(r.decls.get('max-width') ?? '') &&
  /calc\(100vh - 2 \* var\(--pmd-dialog-margin\)\)/.test(r.decls.get('max-height') ?? '');

/** px value of a plain length, or null when it is relative / computed. */
function plainPx(v: string): number | null {
  const m = /^(-?[\d.]+)(px|rem|em)$/.exec(v.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return m[2] === 'px' ? n : n * 16;
}

describe('dialog layout guard', () => {
  it('every dialog class the code creates is listed (covered or pending)', () => {
    const unknown = [...discovered].filter((c) => !(c in DIALOGS));
    expect(unknown, 'new dialog class: add it to DIALOGS and to the guard').toEqual([]);
    const stale = Object.keys(DIALOGS).filter((c) => !discovered.has(c));
    expect(stale, 'listed dialog no longer exists in src').toEqual([]);
  });

  it('pending entries say why', () => {
    for (const [cls, e] of Object.entries(DIALOGS)) if ('pending' in e) expect(e.pending.length, cls).toBeGreaterThan(10);
  });

  for (const [cls, entry] of Object.entries(DIALOGS)) {
    if ('pending' in entry) continue;
    describe(cls, () => {
      const base = baseOf(cls);
      const baseEntry = DIALOGS[base]!;

      it('its scrim pads the window by --pmd-dialog-margin', () => {
        if (!isBase(baseEntry)) throw new Error(`${base} must be a base entry`);
        const scrim = subjectRules(baseEntry.overlay).filter(({ rule }) => rule.decls.get('position') === 'fixed');
        expect(scrim.length, `${baseEntry.overlay} has a fixed scrim rule`).toBeGreaterThan(0);
        expect(scrim.some(({ rule }) => rule.decls.get('padding') === 'var(--pmd-dialog-margin)')).toBe(true);
        expect(scrim.some(({ rule }) => rule.decls.get('box-sizing') === 'border-box')).toBe(true);
      });

      it('the guard caps it to the window and scrolls vertically only', () => {
        const guards = subjectRules(base).filter(({ rule }) => isGuard(rule));
        expect(guards.length, `${base} is in the guard rule`).toBe(1);
        const g = guards[0]!.rule.decls;
        expect(g.get('box-sizing')).toBe('border-box');
        expect(g.get('overflow-x')).toBe('hidden');
        expect(g.get('overflow-y')).toBe('auto');
      });

      it('no rule overrides the cap with a raw max-width / max-height', () => {
        const offenders = subjectRules(cls)
          .filter(({ rule }) => !isGuard(rule))
          .filter(({ rule }) => rule.decls.has('max-width') || rule.decls.has('max-height'))
          .map(({ sel }) => sel);
        expect(offenders, 'use --pmd-dialog-max-w / --pmd-dialog-max-h instead').toEqual([]);
      });

      it('min-width / min-height never force it past a small window', () => {
        for (const { rule, sel } of subjectRules(cls)) {
          for (const [prop, limit] of [['min-width', 360], ['min-height', 320]] as const) {
            const v = rule.decls.get(prop);
            if (!v) continue;
            const px = plainPx(v);
            const ok = px === null ? /min\(|%|v[wh]|^0$|auto/.test(v) : px <= limit;
            expect(ok, `${sel} { ${prop}: ${v} }`).toBe(true);
          }
        }
      });

      if (!isBase(entry)) return;

      it('declares where it scrolls and keeps its buttons reachable', () => {
        if (entry.scroller === 'self') {
          if (entry.footer) {
            const sticky = rules.some(
              (r) => r.decls.get('position') === 'sticky' && r.decls.get('bottom') === '0' &&
                r.selectors.some((s) => hasClass(subject(s), entry.footer!) && s.includes(`.${cls}`)),
            );
            expect(sticky, `.${cls} > .${entry.footer} sticks to the bottom`).toBe(true);
          }
          return;
        }
        const body = subjectRules(entry.scroller).map(({ rule }) => rule);
        expect(body.some((r) => /auto|scroll/.test(r.decls.get('overflow-y') ?? r.decls.get('overflow') ?? '')),
          `.${entry.scroller} scrolls`).toBe(true);
        expect(body.some((r) => r.decls.get('min-height') === '0'), `.${entry.scroller} can shrink`).toBe(true);
        if (!entry.footer) return;
        if ('footerInBody' in entry && entry.footerInBody) {
          const sticky = rules.some(
            (r) => r.decls.get('position') === 'sticky' &&
              r.selectors.some((s) => hasClass(subject(s), entry.footer!) && s.includes(`.${entry.scroller}`)),
          );
          expect(sticky, `.${entry.scroller} > .${entry.footer} sticks to the bottom`).toBe(true);
        } else {
          const fixed = subjectRules(entry.footer!).some(({ rule }) => rule.decls.get('flex') === '0 0 auto');
          expect(fixed, `.${entry.footer} keeps its size`).toBe(true);
        }
      });
    });
  }
});
