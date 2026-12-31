import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PEN_SIDE_BUTTON_WINDOW_MS,
  TOUCH_NAV_PEN_LIFT_DEBOUNCE_MS,
  clearPenContact,
  getPenActivity,
  installPenDragGuard,
  isPenBlockingTouchGestures,
  notePenActivity,
  resetPenActivity,
  subscribePenContactStart,
} from '../penActivity';
import { shouldRejectTouchDrawingStroke } from '../../components/canvasArea/useCanvasPointerHandlers';

describe('pen activity shared by palm rejection and touch gestures', () => {
  let now = 0;

  beforeEach(() => {
    now = 10_000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    resetPenActivity();
  });

  afterEach(() => {
    resetPenActivity();
    vi.restoreAllMocks();
  });

  it('blocks gestures while the pen draws and just after it lifts, but not while it hovers', () => {
    expect(isPenBlockingTouchGestures()).toBe(false);
    notePenActivity('hover', 'native');
    expect(isPenBlockingTouchGestures()).toBe(false);
    notePenActivity('down', 'native');
    now += 60_000;
    expect(isPenBlockingTouchGestures()).toBe(true);
    notePenActivity('up', 'native');
    now += TOUCH_NAV_PEN_LIFT_DEBOUNCE_MS;
    expect(isPenBlockingTouchGestures()).toBe(true);
    now += 1;
    expect(isPenBlockingTouchGestures()).toBe(false);
  });

  it('recovers from a lost lift on the next hover or on blur', () => {
    notePenActivity('down', 'native');
    notePenActivity('hover', 'native');
    expect(getPenActivity().inContact).toBe(false);
    notePenActivity('down', 'native');
    clearPenContact();
    expect(getPenActivity().inContact).toBe(false);
  });

  it('announces each contact once, with its source', () => {
    const seen: string[] = [];
    const off = subscribePenContactStart((source) => seen.push(source));
    notePenActivity('down', 'native');
    notePenActivity('down', 'dom');
    notePenActivity('up');
    notePenActivity('down');
    off();
    notePenActivity('up');
    notePenActivity('down');
    expect(seen).toEqual(['native', 'dom']);
  });

  it('rejects a palm during a pen stroke longer than the proximity window', () => {
    notePenActivity('down', 'native');
    now += 10_000;
    const palm = {
      pointerType: 'touch',
      tool: 'brush' as const,
      nowMs: now,
      lastPenActivityMs: getPenActivity().lastActivityMs,
      isPenInContact: getPenActivity().inContact,
      contactWidth: 12,
      contactHeight: 12,
    };
    expect(shouldRejectTouchDrawingStroke({ ...palm, mode: 'smart' })).toBe(true);
    expect(shouldRejectTouchDrawingStroke({ ...palm, mode: 'off' })).toBe(false);
  });

  it('stops native drags while the pen is in use, and lets the mouse drag', () => {
    vi.stubGlobal('window', new EventTarget());
    const isStopped = () => !window.dispatchEvent(new Event('dragstart', { cancelable: true }));
    const remove = installPenDragGuard();
    expect(isStopped()).toBe(false);

    // The report of the press may come later than the drag, the one of the hover does not
    notePenActivity('hover', 'native');
    expect(isStopped()).toBe(true);
    notePenActivity('down', 'native');
    now += PEN_SIDE_BUTTON_WINDOW_MS * 10;
    expect(isStopped()).toBe(true);

    notePenActivity('up', 'native');
    now += PEN_SIDE_BUTTON_WINDOW_MS + 1;
    expect(isStopped()).toBe(false);

    notePenActivity('down', 'native');
    remove();
    expect(isStopped()).toBe(false);
    vi.unstubAllGlobals();
  });
});
