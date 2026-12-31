/**
 * Where the stylus is right now, shared by palm rejection and the multi-touch gestures.
 *
 * Two sources feed it: DOM `PointerEvent`s with `pointerType === 'pen'`, and on Linux the Rust
 * event `native-engine://pen-activity`. There GDK hands the pen to the native engine before
 * WebKit sees it (and WebKitGTK reports what is left as a mouse), so without that event the
 * frontend would never know a pen is in use while a palm rests on the touchscreen.
 */

export const EVENT_PEN_ACTIVITY = 'native-engine://pen-activity';

/** Windows only: the pen hovers through WinTab, where the page sees nothing but a mouse. */
export const EVENT_PEN_HOVER = 'native-engine://pen-hover';

/** A mouse click this soon after the last sign of the pen is one of its side buttons. */
export const PEN_SIDE_BUTTON_WINDOW_MS = 1500;

/** Touches this soon after the pen lifts are still the hand that was drawing. */
export const TOUCH_NAV_PEN_LIFT_DEBOUNCE_MS = 120;

export type PenActivityPhase = 'hover' | 'down' | 'up';
export type PenActivitySource = 'dom' | 'native';

interface PenActivityState {
  lastActivityMs: number;
  inContact: boolean;
  lastContactEndMs: number;
}

const state: PenActivityState = {
  lastActivityMs: -Infinity,
  inContact: false,
  lastContactEndMs: -Infinity,
};

/** Kept apart from `state`, so that it has no say in palm rejection. */
let lastHoverMs = -Infinity;

const contactStartListeners = new Set<(source: PenActivitySource) => void>();

const nowPerfMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

export function getPenActivity(): Readonly<PenActivityState> {
  return state;
}

export function notePenActivity(phase: PenActivityPhase, source: PenActivitySource = 'dom'): void {
  const now = nowPerfMs();
  state.lastActivityMs = now;
  if (phase === 'down') {
    const started = !state.inContact;
    state.inContact = true;
    if (started) {
      for (const listener of Array.from(contactStartListeners)) listener(source);
    }
  } else if (state.inContact) {
    state.inContact = false;
    state.lastContactEndMs = now;
  }
}

/** Forgets a contact whose lift can no longer arrive (window blur). */
export function clearPenContact(): void {
  state.inContact = false;
}

export function resetPenActivity(): void {
  state.lastActivityMs = -Infinity;
  state.inContact = false;
  state.lastContactEndMs = -Infinity;
  lastHoverMs = -Infinity;
}

export function notePenHover(): void {
  lastHoverMs = nowPerfMs();
}

/** `true` while the pen is in use, so that a mouse button can only come from the pen itself. */
export function isPenNearby(nowMs: number = nowPerfMs()): boolean {
  return (
    state.inContact ||
    nowMs - Math.max(state.lastActivityMs, lastHoverMs) <= PEN_SIDE_BUTTON_WINDOW_MS
  );
}

/** Runs `listener` each time the pen tip touches down; returns the unsubscribe function. */
export function subscribePenContactStart(
  listener: (source: PenActivitySource) => void
): () => void {
  contactStartListeners.add(listener);
  return () => {
    contactStartListeners.delete(listener);
  };
}

/**
 * `true` while the pen draws or has only just lifted. A hovering pen does not count, so two-finger
 * navigation with the other hand keeps working.
 */
export function isPenBlockingTouchGestures(nowMs: number = nowPerfMs()): boolean {
  return state.inContact || nowMs - state.lastContactEndMs <= TOUCH_NAV_PEN_LIFT_DEBOUNCE_MS;
}

/** Subscribes to the Rust event; returns the unsubscribe function. */
export function installNativePenActivityBridge(): () => void {
  return listenNative<PenActivityPhase>(EVENT_PEN_ACTIVITY, (phase) =>
    notePenActivity(phase, 'native')
  );
}

/**
 * Stops native drags (HTML drag and drop, links, images, selected text) while the pen is in use.
 * GTK 3 starts them on the window under the mouse; with a pen there is none, and the NULL surface
 * it sends instead breaks the Wayland connection, which ends the app.
 */
export function installPenDragGuard(): () => void {
  const onDragStart = (e: DragEvent) => {
    if (isPenNearby()) e.preventDefault();
  };
  window.addEventListener('dragstart', onDragStart, { capture: true });
  return () => window.removeEventListener('dragstart', onDragStart, { capture: true });
}

/** Subscribes to `EVENT_PEN_HOVER`; returns the unsubscribe function. */
export function installNativePenHoverBridge(): () => void {
  return listenNative<unknown>(EVENT_PEN_HOVER, notePenHover);
}

function listenNative<T>(name: string, handle: (payload: T) => void): () => void {
  let disposed = false;
  let unlisten: (() => void) | null = null;
  void import('@tauri-apps/api/event')
    .then(({ listen }) =>
      listen<T>(name, (event) => {
        if (!disposed) handle(event.payload);
      })
    )
    .then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    })
    .catch((err) => console.warn(`Native pen bridge unavailable (${name}):`, err));
  return () => {
    disposed = true;
    unlisten?.();
    unlisten = null;
  };
}
