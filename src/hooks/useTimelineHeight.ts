import { useEffect, useRef, useState, type PointerEvent, type RefObject } from 'react';
import { AUDIO_ROW_HEIGHT } from '../components/AnimationAudioTracks';
import { getTimelineLayout, clampTimelineHeight } from '../utils/timelineLayout';

const STORAGE_KEY = 'inkstudio:timelineHeight';

function readHeight(): number {
  try {
    const value = Number(localStorage.getItem(STORAGE_KEY));
    return Number.isFinite(value) ? value : 0;
  } catch {
    return 0;
  }
}

/** The height of the timeline: dragged at its top edge, and never most of a small workspace. */
export function useTimelineHeight(
  rootRef: RefObject<HTMLDivElement | null>,
  rowCount: number,
  fixedHeight: number,
  hasPictures: boolean
) {
  const [height, setHeight] = useState(readHeight);
  const [workspaceHeight, setWorkspaceHeight] = useState<number | null>(null);
  const dragRef = useRef<{ pointerId: number; y: number; height: number } | null>(null);

  useEffect(() => {
    const workspace = rootRef.current?.offsetParent;
    if (!workspace || typeof ResizeObserver === 'undefined') return;
    const measure = () => setWorkspaceHeight(workspace.clientHeight || null);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(workspace);
    return () => observer.disconnect();
  }, [rootRef]);

  const save = (next: number) => {
    setHeight(next);
    try {
      localStorage.setItem(STORAGE_KEY, String(next));
    } catch {
      // Only the next start forgets it
    }
  };

  const endDrag = (e: PointerEvent) => {
    if (dragRef.current?.pointerId !== e.pointerId) return;
    dragRef.current = null;
    save(height);
  };

  return {
    ...getTimelineLayout({
      height,
      rowCount,
      rowHeight: AUDIO_ROW_HEIGHT,
      fixedHeight,
      workspaceHeight,
      hasPictures,
    }),
    resizeHandleProps: {
      onPointerDown: (e: PointerEvent) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        e.currentTarget.setPointerCapture?.(e.pointerId);
        const start = clampTimelineHeight(height, rowCount, AUDIO_ROW_HEIGHT);
        dragRef.current = { pointerId: e.pointerId, y: e.clientY, height: start };
      },
      onPointerMove: (e: PointerEvent) => {
        const drag = dragRef.current;
        if (drag?.pointerId !== e.pointerId) return;
        setHeight(clampTimelineHeight(drag.height + drag.y - e.clientY, rowCount, AUDIO_ROW_HEIGHT));
      },
      onPointerUp: endDrag,
      onPointerCancel: endDrag,
      onDoubleClick: () => save(0),
    },
  };
}
