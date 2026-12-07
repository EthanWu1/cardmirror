// @vitest-environment jsdom
/**
 * Native Flow (Create Flow and friends) is cross-platform, so it must stay
 * in the discovery surfaces everywhere; only the legacy Excel / Verbatim
 * Flow bridge is Windows-only. `createFlow` used to be the Excel bridge's
 * id, and the gate kept hiding it off Windows after it became the native
 * Flow — while listing the Windows-only `createLegacyExcelFlow`.
 */
import { describe, it, expect } from 'vitest';
import { isRibbonCommandAvailable, availableRibbonCommandIds } from '../../src/editor/ribbon-availability.js';
import { RIBBON_GROUPS } from '../../src/editor/ribbon-groups.js';

const nativeFlowGroup = RIBBON_GROUPS.find((g) => g.title === 'Flow')!;
const legacyFlowGroup = RIBBON_GROUPS.find((g) => g.title === 'Legacy Excel Flow Bridge')!;

describe('Flow command availability (no Electron host)', () => {
  it('lists every native Flow command, Create Flow included', () => {
    expect(nativeFlowGroup.commands).toContain('createFlow');
    for (const id of nativeFlowGroup.commands) {
      expect(isRibbonCommandAvailable(id), id).toBe(true);
      expect(availableRibbonCommandIds(), id).toContain(id);
    }
  });

  it('hides every legacy Excel Flow bridge command off the Windows desktop', () => {
    expect(legacyFlowGroup.commands).toContain('createLegacyExcelFlow');
    for (const id of legacyFlowGroup.commands) {
      expect(isRibbonCommandAvailable(id), id).toBe(false);
      expect(availableRibbonCommandIds(), id).not.toContain(id);
    }
  });

  it('hides the desktop-only evidence search on the web', () => {
    expect(isRibbonCommandAvailable('openEvidenceSearch')).toBe(false);
  });
});
