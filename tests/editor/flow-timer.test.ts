// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { mayLoadSpeech, speechLengthsMs, speechMinutesFor } from '../../src/editor/flow/flow-timer.js';
import { followFlowSpeech } from '../../src/editor/flow-integration.js';
import { settings } from '../../src/editor/settings.js';
import { getTimerState, getVisibleRemainingMs, loadSpeechPreset, pauseTimer, startTimer } from '../../src/editor/timer-state.js';

describe('speech lengths', () => {
  it('knows each format and level', () => {
    expect(speechMinutesFor('policy', '1AC', 'highSchool')).toBe(8);
    expect(speechMinutesFor('policy', '2NR', 'college')).toBe(6);
    expect(speechMinutesFor('ld', '1NC', 'college')).toBe(7);
    expect(speechMinutesFor('pf', 'AF', 'pomodoro')).toBe(2);
    expect(speechMinutesFor('pf', 'CX', 'college')).toBeNull();
    expect(speechLengthsMs('pf', 'college').sort()).toEqual([120000, 180000, 240000]);
  });
});

describe('mayLoadSpeech', () => {
  const idle = { mode: 'speech', running: false, stopwatch: false, speechRemainingMs: 0 };
  it('never touches a running or count-up clock', () => {
    expect(mayLoadSpeech({ ...idle, running: true }, 6, [], null)).toBe(false);
    expect(mayLoadSpeech({ ...idle, stopwatch: true }, 6, [], null)).toBe(false);
  });
  it('leaves a speech paused part-way alone', () => {
    expect(mayLoadSpeech({ ...idle, speechRemainingMs: 200_000 }, 6, [360_000], null)).toBe(false);
  });
  it('replaces a zero, full-length, or self-loaded clock, or a paused prep', () => {
    expect(mayLoadSpeech(idle, 6, [], null)).toBe(true);
    expect(mayLoadSpeech({ ...idle, speechRemainingMs: 480_000 }, 6, [480_000], null)).toBe(true);
    expect(mayLoadSpeech({ ...idle, speechRemainingMs: 240_000 }, 6, [], 240_000)).toBe(true);
    expect(mayLoadSpeech({ ...idle, mode: 'affPrep', speechRemainingMs: 1 }, 6, [], null)).toBe(true);
    expect(mayLoadSpeech({ ...idle, speechRemainingMs: 360_000 }, 6, [], null)).toBe(false);
  });
});

describe('timer follows the Flow (setting)', () => {
  afterEach(() => {
    if (getTimerState().running) pauseTimer();
    settings.set('flowTimerFollowsColumn', false);
  });

  it('is off by default', () => {
    expect(settings.get('flowTimerFollowsColumn')).toBe(false);
    loadSpeechPreset(0);
    expect(followFlowSpeech({ format: 'ld', label: '1NC' })).toBe(false);
  });

  it('loads the speech length when on, and never while running', () => {
    settings.set('flowTimerFollowsColumn', true);
    settings.set('timerProfile', 'highSchool');
    loadSpeechPreset(0);
    expect(followFlowSpeech({ format: 'ld', label: '1NC' })).toBe(true);
    expect(getVisibleRemainingMs(getTimerState())).toBe(7 * 60_000);
    expect(followFlowSpeech({ format: 'ld', label: '1AR' })).toBe(true);
    expect(getVisibleRemainingMs(getTimerState())).toBe(4 * 60_000);
    startTimer();
    expect(followFlowSpeech({ format: 'ld', label: '2NR' })).toBe(false);
    expect(getTimerState().running).toBe(true);
  });
});
