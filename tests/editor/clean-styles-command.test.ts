// @vitest-environment jsdom
/**
 * Clean .docx Styles — the fork's home screen shows no Clean tile, so the
 * style cleaner is reached as a command (Search Everything / keybindings).
 * Locks down the registry plumbing: registered, labeled, unbound, grouped,
 * offered in the discovery surfaces, and routed through the context.
 */
import { describe, it, expect } from 'vitest';
import {
  RIBBON_COMMAND_IDS,
  RIBBON_COMMAND_LABELS,
  RIBBON_COMMAND_ALIASES,
  DEFAULT_RIBBON_KEYS,
  getRibbonCommand,
  type RibbonContext,
} from '../../src/editor/ribbon-commands.js';
import { RIBBON_GROUPS } from '../../src/editor/ribbon-groups.js';
import { isRibbonCommandAvailable } from '../../src/editor/ribbon-availability.js';

describe('cleanStyles command', () => {
  it('is registered with a label, unbound by default, and in the File group', () => {
    expect(RIBBON_COMMAND_IDS).toContain('cleanStyles');
    expect(RIBBON_COMMAND_LABELS.cleanStyles).toBe('Clean .docx Styles…');
    expect(DEFAULT_RIBBON_KEYS.cleanStyles).toBe('');
    expect(RIBBON_GROUPS.find((g) => g.title === 'File')?.commands).toContain('cleanStyles');
  });

  it('is offered in the command palette and searchable as the style cleaner', () => {
    expect(isRibbonCommandAvailable('cleanStyles')).toBe(true);
    expect(RIBBON_COMMAND_ALIASES.cleanStyles).toEqual(expect.arrayContaining(['style cleaner']));
  });

  it('dispatches to ctx.cleanStyles only when a dispatch fn is present', () => {
    let calls = 0;
    const ctx = { cleanStyles: () => { calls++; } } as unknown as RibbonContext;
    const cmd = getRibbonCommand('cleanStyles', ctx);
    expect(cmd(null as never, undefined)).toBe(true);
    expect(calls).toBe(0);
    expect(cmd(null as never, () => {})).toBe(true);
    expect(calls).toBe(1);
  });
});
