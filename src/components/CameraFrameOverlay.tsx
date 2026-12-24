import React, { useEffect, useRef, useState } from 'react';
import {
  ROTATE_CURSOR_CSS,
  type CameraTransformState,
  type CanvasNavigationHandle,
} from '../hooks/useCanvasNavigation';
import type {
  AnimationCamera,
  AnimationTimeline,
  CameraPose,
  CanvasDimensions,
} from '../types/editor';
import { useAnimationCameraStore } from '../stores/useAnimationCameraStore';
import {
  getActiveCamera,
  getCameraCorners,
  getCameraPose,
  setCameraKey,
} from '../utils/animationCamera';
import { getRotatedResizeCursor } from '../utils/canvasResizeCrop';
import { screenToCanvas } from '../utils/canvasUtils';
import { isNavigationPointerDown } from './CanvasResizeOverlay';

/** All in screen px */
const HANDLE_SIZE = 10;
const HANDLE_HIT_RADIUS = 14;
const ROTATE_HANDLE_DISTANCE = 28;
const DRAG_THRESHOLD = 3;
const ROTATION_SNAP_DEG = 15;

type Point = { x: number; y: number };
type DragMode = 'move' | 'zoom' | 'rotate';

const toRad = (deg: number) => (deg * Math.PI) / 180;

/** Canvas point as seen from the center of the picture, along its sides */
function toPicture(point: Point, pose: CameraPose): Point {
  const dx = point.x - pose.x;
  const dy = point.y - pose.y;
  const cos = Math.cos(toRad(pose.rotation));
  const sin = Math.sin(toRad(pose.rotation));
  return { x: dx * cos + dy * sin, y: dy * cos - dx * sin };
}

/** What a drag that starts on this canvas point does, `null` outside the frame. */
export function hitTestCameraFrame(
  camera: AnimationCamera,
  pose: CameraPose,
  point: Point,
  viewZoom: number
): DragMode | null {
  const p = toPicture(point, pose);
  const halfW = camera.width / pose.zoom / 2;
  const halfH = camera.height / pose.zoom / 2;
  const isNear = (x: number, y: number, radius: number) =>
    Math.hypot(p.x - x, p.y - y) * viewZoom <= radius;
  if (isNear(0, -halfH - ROTATE_HANDLE_DISTANCE / viewZoom, HANDLE_HIT_RADIUS)) return 'rotate';
  // A small frame keeps some room in the middle to move it
  const cornerRadius = Math.max(
    HANDLE_SIZE / 2,
    Math.min(HANDLE_HIT_RADIUS, Math.min(halfW, halfH) * viewZoom * 0.7)
  );
  if (isNear(p.x < 0 ? -halfW : halfW, p.y < 0 ? -halfH : halfH, cornerRadius)) return 'zoom';
  return Math.abs(p.x) <= halfW && Math.abs(p.y) <= halfH ? 'move' : null;
}

/** Pose after dragging from `from` to `to`, both on the canvas. */
export function dragCameraPose(
  pose: CameraPose,
  mode: DragMode,
  from: Point,
  to: Point,
  constrain: boolean
): CameraPose {
  if (mode === 'move') {
    let dx = to.x - from.x;
    let dy = to.y - from.y;
    if (constrain) {
      if (Math.abs(dx) > Math.abs(dy)) dy = 0;
      else dx = 0;
    }
    return { ...pose, x: pose.x + dx, y: pose.y + dy };
  }
  if (mode === 'zoom') {
    const before = Math.hypot(from.x - pose.x, from.y - pose.y);
    const after = Math.hypot(to.x - pose.x, to.y - pose.y);
    return { ...pose, zoom: (pose.zoom * before) / Math.max(1e-3, after) };
  }
  const angle = (p: Point) => (Math.atan2(p.y - pose.y, p.x - pose.x) * 180) / Math.PI;
  // The shorter way round; full turns are typed in as a number
  const turn = ((((angle(to) - angle(from)) % 360) + 540) % 360) - 180;
  const rotation = pose.rotation + turn;
  return {
    ...pose,
    rotation: constrain ? Math.round(rotation / ROTATION_SNAP_DEG) * ROTATION_SNAP_DEG : rotation,
  };
}

/** Camera to show and edit right now: `null` when it is off or already fills the view. */
function useShownCamera(timeline: AnimationTimeline | null | undefined): AnimationCamera | null {
  const draft = useAnimationCameraStore((s) => s.draft);
  const isLookingThrough = useAnimationCameraStore((s) => s.isLookingThrough);
  const camera = getActiveCamera(timeline);
  return camera && !isLookingThrough ? (draft ?? camera) : null;
}

interface CameraFrameOverlayProps {
  timeline: AnimationTimeline | null | undefined;
  dimensions: CanvasDimensions;
  /** Zoom of the canvas view */
  zoom: number;
}

/** Outline of the camera picture, drawn in canvas coordinates. */
export const CameraFrameOverlay: React.FC<CameraFrameOverlayProps> = ({
  timeline,
  dimensions,
  zoom,
}) => {
  const camera = useShownCamera(timeline);
  const isSelected = useAnimationCameraStore((s) => s.isSelected);
  if (!camera || !timeline) return null;

  const pose = getCameraPose(camera, timeline.currentFrame);
  const corners = getCameraCorners(camera, pose);
  const outline = `M${corners.map((p) => `${p.x} ${p.y}`).join('L')}Z`;
  const canvas = `M0 0H${dimensions.width}V${dimensions.height}H0Z`;
  const px = 1 / Math.max(0.01, zoom);
  const isEditable = isSelected && !timeline.isPlaying;
  const topX = (corners[0].x + corners[1].x) / 2;
  const topY = (corners[0].y + corners[1].y) / 2;
  const rad = toRad(pose.rotation);
  const handleX = topX + Math.sin(rad) * ROTATE_HANDLE_DISTANCE * px;
  const handleY = topY - Math.cos(rad) * ROTATE_HANDLE_DISTANCE * px;

  return (
    <svg
      data-testid="camera-frame-overlay"
      width={dimensions.width}
      height={dimensions.height}
      viewBox={`0 0 ${dimensions.width} ${dimensions.height}`}
      className="absolute inset-0 pointer-events-none overflow-visible"
    >
      {/* Only while editing: it would change the colors one draws with */}
      {isEditable && (
        <path d={`${canvas}${outline}`} fillRule="evenodd" fill="#000" fillOpacity={0.4} />
      )}
      <path d={outline} fill="none" stroke="#000" strokeOpacity="0.5" strokeWidth={3 * px} />
      <path d={outline} fill="none" stroke="var(--ui-accent)" strokeWidth={1.5 * px} />
      {isEditable && (
        <g fill="var(--ui-accent)" stroke="#fff" strokeWidth={1.5 * px}>
          <line x1={topX} y1={topY} x2={handleX} y2={handleY} stroke="var(--ui-accent)" />
          <circle cx={handleX} cy={handleY} r={5.5 * px} />
          {corners.map((p, i) => (
            <rect
              key={i}
              x={p.x - (HANDLE_SIZE / 2) * px}
              y={p.y - (HANDLE_SIZE / 2) * px}
              width={HANDLE_SIZE * px}
              height={HANDLE_SIZE * px}
              transform={`rotate(${pose.rotation} ${p.x} ${p.y})`}
            />
          ))}
        </g>
      )}
    </svg>
  );
};

interface CameraFrameBackdropProps {
  timeline: AnimationTimeline | null | undefined;
  onUpdateTimeline?: (timeline: AnimationTimeline) => void;
  dimensions: CanvasDimensions;
  viewportRef: React.RefObject<HTMLDivElement | null>;
  view: CameraTransformState;
  navigation?: CanvasNavigationHandle;
  isNavigationActive: boolean;
}

/**
 * Takes the pointer while the camera is selected: drag inside the frame to move it, a corner to
 * zoom, the handle above it to rotate. A click next to the frame ends the editing.
 */
export const CameraFrameBackdrop: React.FC<CameraFrameBackdropProps> = ({
  timeline,
  onUpdateTimeline,
  dimensions,
  viewportRef,
  view,
  navigation,
  isNavigationActive,
}) => {
  const camera = useShownCamera(timeline);
  const isSelected = useAnimationCameraStore((s) => s.isSelected);
  const [cursor, setCursor] = useState('default');
  const endDragRef = useRef<(() => void) | null>(null);
  const latestRef = useRef({ timeline, onUpdateTimeline });
  latestRef.current = { timeline, onUpdateTimeline };

  useEffect(() => () => endDragRef.current?.(), []);

  if (!camera || !timeline || !isSelected || isNavigationActive) return null;

  const getView = () => navigation?.getCameraState() ?? view;
  const toCanvas = (e: { clientX: number; clientY: number }) => {
    const { pan, zoom, rotation, flipX, flipY } = getView();
    const rect = viewportRef.current?.getBoundingClientRect() ?? new DOMRect();
    return screenToCanvas(
      e.clientX, e.clientY, rect, pan, zoom, rotation, dimensions, flipX, flipY
    );
  };
  const frame = timeline.currentFrame;
  const pose = getCameraPose(camera, frame);

  const updateCursor = (e: React.PointerEvent) => {
    if (endDragRef.current || timeline.isPlaying) return;
    const point = toCanvas(e);
    const { zoom, rotation, flipX, flipY } = getView();
    const mode = hitTestCameraFrame(camera, pose, point, zoom);
    if (mode === 'zoom') {
      const p = toPicture(point, pose);
      const corner = p.x * p.y > 0 ? 'se' : 'ne';
      const turn = flipX === flipY ? pose.rotation : -pose.rotation;
      setCursor(getRotatedResizeCursor(corner, rotation + turn, flipX, flipY));
    } else {
      setCursor(mode === 'move' ? 'move' : mode === 'rotate' ? ROTATE_CURSOR_CSS : 'default');
    }
  };

  const startDrag = (e: React.PointerEvent) => {
    if (isNavigationPointerDown(e, isNavigationActive)) return;
    e.preventDefault();
    e.stopPropagation();
    if (timeline.isPlaying) return;
    endDragRef.current?.();
    const from = toCanvas(e);
    const mode = hitTestCameraFrame(camera, pose, from, getView().zoom);
    if (!mode) {
      useAnimationCameraStore.setState({ isSelected: false });
      return;
    }

    const { clientX, clientY, pointerId } = e;
    let isDragging = false;
    let current = pose;
    const finish = (save: boolean) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKeyDown, true);
      endDragRef.current = null;
      const { draft } = useAnimationCameraStore.getState();
      useAnimationCameraStore.setState({ draft: null });
      const { timeline: now, onUpdateTimeline: update } = latestRef.current;
      if (save && draft && now) update?.({ ...now, camera: draft });
    };
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      if (!isDragging) {
        if (Math.hypot(ev.clientX - clientX, ev.clientY - clientY) < DRAG_THRESHOLD) return;
        isDragging = true;
      }
      const next = dragCameraPose(pose, mode, from, toCanvas(ev), ev.shiftKey);
      if (mode === 'rotate' && !ev.shiftKey) {
        // Go on past half a turn instead of jumping to the other side
        next.rotation += Math.round((current.rotation - next.rotation) / 360) * 360;
      }
      current = next;
      useAnimationCameraStore.setState({ draft: setCameraKey(camera, frame, next, dimensions) });
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId === pointerId) finish(true);
    };
    const onCancel = () => finish(false);
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return;
      ev.preventDefault();
      ev.stopPropagation();
      finish(false);
    };
    endDragRef.current = onCancel;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKeyDown, true);
  };

  return (
    <div
      data-testid="camera-frame-backdrop"
      onPointerDown={startDrag}
      onPointerMove={updateCursor}
      style={{ cursor }}
      className="absolute inset-0 z-[18] touch-none"
    />
  );
};
