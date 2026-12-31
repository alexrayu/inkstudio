import { useCallback, useEffect, useRef, useState } from 'react';
import type React from 'react';
import { acquireWorkspaceInteractionLock } from '../utils/workspacePointerGuard';

const DRAG_THRESHOLD_PX = 5;
const EDGE_SCROLL_ZONE_PX = 22;
const EDGE_SCROLL_PX_PER_MS = 0.3;
/** The pointer rests this long at an edge before the list scrolls. */
const EDGE_REST_MS = 350;

/** Ends the drag in progress, whichever list it belongs to. */
let cancelActiveDrag: (() => void) | null = null;

/** Escape cancels the drag and nothing else, also while the key repeats. */
export function installReorderEscape(): void {
  let isHeld = false;
  window.addEventListener(
    'keydown',
    (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      isHeld = cancelActiveDrag !== null || (isHeld && e.repeat);
      if (!isHeld) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      cancelActiveDrag?.();
    },
    { capture: true }
  );
}

// On load, so ahead of the canvas tools: they would drop their own work on Escape
if (typeof window !== 'undefined') installReorderEscape();

export interface PointerReorder {
  /** Key of the item being dragged, once the pointer has moved far enough. */
  draggedKey: string | null;
  /** Key of the item it would be dropped on; `null` over itself or outside the list. */
  targetKey: string | null;
  /** Props of an item. All items need the same parent. */
  itemProps: (key: string) => React.HTMLAttributes<HTMLElement> & { 'data-reorder-key': string };
}

/** The closest parent that scrolls, and along which axis. */
function findScroller(list: HTMLElement | null): { el: HTMLElement; vertical: boolean } | null {
  for (let el = list; el; el = el.parentElement) {
    const isTall = el.scrollHeight > el.clientHeight;
    const isWide = el.scrollWidth > el.clientWidth;
    if (!isTall && !isWide) continue;
    const { overflowX, overflowY } = window.getComputedStyle(el);
    if (isTall && /auto|scroll/.test(overflowY)) return { el, vertical: true };
    if (isWide && /auto|scroll/.test(overflowX)) return { el, vertical: false };
  }
  return null;
}

/** Drops the click that the browser sends right after the release. */
function swallowNextClick(): void {
  const onClick = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };
  window.addEventListener('click', onClick, { capture: true });
  setTimeout(() => window.removeEventListener('click', onClick, { capture: true }), 0);
}

// A pen would pan the list like a finger does, and the browser would take the drag away
const handlePointerEnter = (e: React.PointerEvent<HTMLElement>) => {
  if (e.pointerType === 'pen') e.currentTarget.style.touchAction = 'none';
};
const handlePointerLeave = (e: React.PointerEvent<HTMLElement>) => {
  e.currentTarget.style.touchAction = '';
};

/**
 * Drag to reorder with mouse or pen; a finger scrolls the list. It uses pointer events because the
 * desktop shell takes over native drags, and one started with a pen ends the app on Wayland (see
 * `installPenDragGuard`). A press that never leaves its item stays a click.
 */
export function usePointerReorder(onReorder: (from: string, to: string) => void): PointerReorder {
  const [draggedKey, setDraggedKey] = useState<string | null>(null);
  const [targetKey, setTargetKey] = useState<string | null>(null);
  const onReorderRef = useRef(onReorder);
  const stopRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    onReorderRef.current = onReorder;
  }, [onReorder]);

  useEffect(() => () => stopRef.current?.(), []);

  const start = useCallback((e: React.PointerEvent<HTMLElement>, key: string) => {
    if (e.button !== 0 || e.pointerType === 'touch') return;
    stopRef.current?.();
    const { pointerId, clientX: startX, clientY: startY } = e;
    const sawButtonDown = (e.buttons & 1) !== 0;
    const list = e.currentTarget.parentElement;
    // A button inside the item does not drag it, and sliding off that button is no click either
    const pressed = (e.target as HTMLElement | null)?.closest?.('button');
    const innerButton = pressed && pressed !== e.currentTarget ? pressed : null;
    let x = startX;
    let y = startY;
    let target: string | null = null;
    let hasLeftItem = false;
    let isCancelled = false;
    let releaseLock: (() => void) | null = null;

    const updateTarget = () => {
      if (!releaseLock) return;
      const item = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-reorder-key]');
      const over = item && item.parentElement === list ? item.dataset.reorderKey : undefined;
      if (over !== key) hasLeftItem = true;
      target = over === undefined || over === key ? null : over;
      setTargetKey(target);
    };

    // Scrolls once the pointer rests at an edge, for as long as it stays there
    let scroller: ReturnType<typeof findScroller> = null;
    let frame = 0;
    let lastFrame = 0;
    let direction = 0;
    let rest = { x: startX, y: startY, since: 0 };
    const edgeUnderPointer = () => {
      if (!scroller) return 0;
      const box = scroller.el.getBoundingClientRect();
      if (x < box.left || x > box.right || y < box.top || y > box.bottom) return 0;
      const [toStart, toEnd] = scroller.vertical
        ? [y - box.top, box.bottom - y]
        : [x - box.left, box.right - x];
      if (Math.min(toStart, toEnd) >= EDGE_SCROLL_ZONE_PX) return 0;
      return toStart < toEnd ? -1 : 1;
    };
    const scrollAtEdge = (now: number) => {
      frame = 0;
      const edge = edgeUnderPointer();
      if (edge !== direction) direction = now - rest.since < EDGE_REST_MS ? 0 : edge;
      if (!edge || !scroller) return;
      const step = direction * Math.min(now - lastFrame, 50) * EDGE_SCROLL_PX_PER_MS;
      if (scroller.vertical) scroller.el.scrollTop += step;
      else scroller.el.scrollLeft += step;
      requestScrollFrame(now);
    };
    const requestScrollFrame = (now: number) => {
      lastFrame = now;
      frame = window.requestAnimationFrame(scrollAtEdge);
    };

    const endDrag = () => {
      window.removeEventListener('scroll', updateTarget, { capture: true });
      window.cancelAnimationFrame(frame);
      releaseLock?.();
      releaseLock = null;
      target = null;
      if (cancelActiveDrag === cancel) cancelActiveDrag = null;
      setDraggedKey(null);
      setTargetKey(null);
    };
    const stop = () => {
      endDrag();
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerdown', handleNextDown, { capture: true });
      window.removeEventListener('pointerup', handleUp, { capture: true });
      window.removeEventListener('pointercancel', handleCancel, { capture: true });
      window.removeEventListener('blur', stop);
      stopRef.current = null;
    };
    // The button is still down: the release must not click the item
    const cancel = () => {
      isCancelled = true;
      endDrag();
    };
    const finish = () => {
      updateTarget();
      const dropKey = target;
      stop();
      const isOffButton = innerButton && !innerButton.contains(document.elementFromPoint(x, y));
      if (hasLeftItem || isCancelled || isOffButton) swallowNextClick();
      if (dropKey !== null) onReorderRef.current(key, dropKey);
    };
    const handleMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      // The release got lost, as it can when a pen lifts
      if (sawButtonDown && (ev.buttons & 1) === 0) {
        finish();
        return;
      }
      if (isCancelled || innerButton) return;
      x = ev.clientX;
      y = ev.clientY;
      if (!releaseLock) {
        if (Math.hypot(x - startX, y - startY) < DRAG_THRESHOLD_PX) return;
        releaseLock = acquireWorkspaceInteractionLock('pointer-reorder');
        cancelActiveDrag = cancel;
        scroller = findScroller(list);
        setDraggedKey(key);
      }
      updateTarget();
      const now = performance.now();
      // A hand that trembles still rests
      if (!rest.since || Math.hypot(x - rest.x, y - rest.y) > 4) rest = { x, y, since: now };
      if (!frame) requestScrollFrame(now);
    };
    const handleUp = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      x = ev.clientX;
      y = ev.clientY;
      finish();
    };
    // The release got lost without a move after it
    const handleNextDown = (ev: PointerEvent) => {
      if (ev.pointerId === pointerId && ev.button === 0) stop();
    };
    const handleCancel = (ev: PointerEvent) => {
      if (ev.pointerId === pointerId) stop();
    };

    stopRef.current = stop;
    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerdown', handleNextDown, { capture: true });
    window.addEventListener('scroll', updateTarget, { capture: true });
    window.addEventListener('pointerup', handleUp, { capture: true });
    window.addEventListener('pointercancel', handleCancel, { capture: true });
    window.addEventListener('blur', stop);
  }, []);

  const itemProps = (key: string) => ({
    'data-reorder-key': key,
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => start(e, key),
    onPointerEnter: handlePointerEnter,
    onPointerLeave: handlePointerLeave,
  });

  return { draggedKey, targetKey, itemProps };
}
