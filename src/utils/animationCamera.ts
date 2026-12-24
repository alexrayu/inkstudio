import type {
  AnimationCamera,
  AnimationCameraKey,
  AnimationTimeline,
  CameraEasing,
  CameraPose,
  CanvasDimensions,
} from '../types/editor';
import type { NativeFlattenView } from './nativeEngineBridge';
import { MAX_CANVAS_DIM } from './canvasResizeCrop';

export const CAMERA_EASINGS: CameraEasing[] = ['linear', 'ease', 'ease-in', 'ease-out', 'hold'];
export const MIN_CAMERA_ZOOM = 0.02;
export const MAX_CAMERA_ZOOM = 32;
export const MIN_CAMERA_SIZE = 16;
export const MAX_CAMERA_SIZE = MAX_CANVAS_DIM;
const MAX_CAMERA_KEYS = 2000;
const MAX_ROTATION = 36_000;

type Size = Pick<CanvasDimensions, 'width' | 'height'>;

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

/** A camera that shows the whole canvas, so that turning it on changes nothing yet. */
export function createAnimationCamera(canvas: Size): AnimationCamera {
  return {
    enabled: true,
    width: canvas.width,
    height: canvas.height,
    keys: [
      { frame: 0, x: canvas.width / 2, y: canvas.height / 2, zoom: 1, rotation: 0, easing: 'ease' },
    ],
  };
}

export function getActiveCamera(
  timeline: Pick<AnimationTimeline, 'camera'> | null | undefined
): AnimationCamera | null {
  const camera = timeline?.camera;
  return camera?.enabled && camera.keys.length > 0 ? camera : null;
}

function ease(t: number, easing: CameraEasing): number {
  switch (easing) {
    case 'hold':
      return 0;
    case 'ease':
      return t * t * (3 - 2 * t);
    case 'ease-in':
      return t * t;
    case 'ease-out':
      return t * (2 - t);
    default:
      return t;
  }
}

/** Index of the last key at or before `frame`, -1 before the first one. */
function findKeyIndex(keys: AnimationCameraKey[], frame: number): number {
  let index = -1;
  while (index + 1 < keys.length && keys[index + 1].frame <= frame) index++;
  return index;
}

/**
 * Where the camera is on a frame. The visible size changes by the same factor every frame, which
 * looks like a steady zoom, and the center follows it so that the corners of the picture move in
 * straight lines and a point that both keys show at the same place stays there.
 */
export function getCameraPose(camera: AnimationCamera, frame: number): CameraPose {
  const { keys } = camera;
  const index = findKeyIndex(keys, frame);
  const from = keys[Math.max(0, index)];
  const to = keys[index + 1];
  if (index < 0 || !to || from.frame === frame) {
    return { x: from.x, y: from.y, zoom: from.zoom, rotation: from.rotation };
  }
  const t = ease((frame - from.frame) / (to.frame - from.frame), from.easing);
  const ratio = from.zoom / to.zoom;
  const s = Math.abs(ratio - 1) < 1e-4 ? t : (1 - ratio ** t) / (1 - ratio);
  return {
    x: from.x + (to.x - from.x) * s,
    y: from.y + (to.y - from.y) * s,
    zoom: from.zoom / ratio ** t,
    rotation: from.rotation + (to.rotation - from.rotation) * t,
  };
}

export function getCameraKey(camera: AnimationCamera, frame: number): AnimationCameraKey | undefined {
  return camera.keys.find((key) => key.frame === frame);
}

/** The center stays on the canvas, so the picture can't get lost next to it. */
export function clampCameraPose(pose: CameraPose, canvas: Size): CameraPose {
  return {
    x: clamp(pose.x, 0, canvas.width),
    y: clamp(pose.y, 0, canvas.height),
    zoom: clamp(pose.zoom, MIN_CAMERA_ZOOM, MAX_CAMERA_ZOOM),
    rotation: clamp(pose.rotation, -MAX_ROTATION, MAX_ROTATION),
  };
}

/** Changes the key on `frame`. Without one there, a new key keeps the rest of the movement. */
export function setCameraKey(
  camera: AnimationCamera,
  frame: number,
  patch: Partial<CameraPose & { easing: CameraEasing }>,
  canvas: Size
): AnimationCamera {
  const index = findKeyIndex(camera.keys, frame);
  const existing = index >= 0 && camera.keys[index].frame === frame;
  const base = { ...getCameraPose(camera, frame), ...patch };
  const key: AnimationCameraKey = {
    frame,
    ...clampCameraPose(base, canvas),
    easing: patch.easing ?? camera.keys[Math.max(0, index)].easing,
  };
  const keys = camera.keys.slice();
  keys.splice(existing ? index : index + 1, existing ? 1 : 0, key);
  return keys.length > MAX_CAMERA_KEYS ? camera : { ...camera, keys };
}

/** Easing of the movement that `frame` is part of. */
export function getCameraEasing(camera: AnimationCamera, frame: number): CameraEasing {
  return camera.keys[Math.max(0, findKeyIndex(camera.keys, frame))].easing;
}

export function setCameraEasing(
  camera: AnimationCamera,
  frame: number,
  easing: CameraEasing
): AnimationCamera {
  const index = Math.max(0, findKeyIndex(camera.keys, frame));
  if (camera.keys[index].easing === easing) return camera;
  return {
    ...camera,
    keys: camera.keys.map((key, i) => (i === index ? { ...key, easing } : key)),
  };
}

/** Where a key can be moved: between its neighbors, so that it never replaces another key. */
export function clampKeyFrame(
  camera: AnimationCamera,
  from: number,
  to: number,
  totalFrames: number
): number {
  const index = camera.keys.findIndex((key) => key.frame === from);
  if (index < 0) return from;
  const min = index > 0 ? camera.keys[index - 1].frame + 1 : 0;
  const next = camera.keys[index + 1];
  const max = Math.max(min, Math.min(totalFrames, next ? next.frame : totalFrames) - 1);
  return clamp(to, min, max);
}

export function moveCameraKey(
  camera: AnimationCamera,
  from: number,
  to: number,
  totalFrames: number
): AnimationCamera {
  const frame = clampKeyFrame(camera, from, to, totalFrames);
  if (frame === from) return camera;
  return {
    ...camera,
    keys: camera.keys.map((key) => (key.frame === from ? { ...key, frame } : key)),
  };
}

/** The last key stays: a camera has to be somewhere. */
export function removeCameraKey(camera: AnimationCamera, frame: number): AnimationCamera {
  const keys = camera.keys.filter((key) => key.frame !== frame);
  return keys.length === 0 || keys.length === camera.keys.length ? camera : { ...camera, keys };
}

/** Zoom at which a picture of this size just fits inside the canvas. */
function getFitZoom(size: Size, canvas: Size): number {
  return Math.max(size.width / canvas.width, size.height / canvas.height);
}

/** The largest upright picture inside the canvas. */
export function getFitPose(camera: AnimationCamera, canvas: Size): CameraPose {
  return {
    x: canvas.width / 2,
    y: canvas.height / 2,
    zoom: getFitZoom(camera, canvas),
    rotation: 0,
  };
}

/** Changes the size of the picture and zooms every key along, so it keeps showing the same part. */
export function resizeCameraPicture(
  camera: AnimationCamera,
  size: Size,
  canvas: Size
): AnimationCamera {
  const width = Math.round(clamp(size.width, MIN_CAMERA_SIZE, MAX_CAMERA_SIZE));
  const height = Math.round(clamp(size.height, MIN_CAMERA_SIZE, MAX_CAMERA_SIZE));
  if (width === camera.width && height === camera.height) return camera;
  const factor = getFitZoom({ width, height }, canvas) / getFitZoom(camera, canvas);
  return {
    ...camera,
    width,
    height,
    keys: camera.keys.map((key) => ({
      ...key,
      ...clampCameraPose({ ...key, zoom: key.zoom * factor }, canvas),
    })),
  };
}

/** Keeps the camera on the same part of the drawing when the canvas is cropped or scaled. */
export function transformCameraForResize(
  camera: AnimationCamera,
  canvas: Size,
  scaleContent: boolean,
  offsetX: number,
  offsetY: number,
  scaleX: number,
  scaleY: number
): AnimationCamera {
  const zoomFactor = scaleContent ? 1 / Math.sqrt(scaleX * scaleY) : 1;
  return {
    ...camera,
    keys: camera.keys.map((key) => ({
      ...key,
      ...clampCameraPose(
        {
          x: scaleContent ? key.x * scaleX : key.x + offsetX,
          y: scaleContent ? key.y * scaleY : key.y + offsetY,
          zoom: key.zoom * zoomFactor,
          rotation: key.rotation,
        },
        canvas
      ),
    })),
  };
}

export interface ViewTransform {
  pan: { x: number; y: number };
  zoom: number;
  rotation: number;
}

/**
 * Canvas view (see `formatArtboardTransform`) that shows the camera picture in a box of
 * `width` × `height` around `center`. The box must have the proportions of the picture.
 */
export function getCameraView(
  camera: AnimationCamera,
  pose: CameraPose,
  canvas: Size,
  box: { center: { x: number; y: number }; width: number }
): ViewTransform {
  const zoom = pose.zoom * (box.width / camera.width);
  const rad = (-pose.rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = (pose.x - canvas.width / 2) * zoom;
  const dy = (pose.y - canvas.height / 2) * zoom;
  return {
    pan: {
      x: box.center.x - (dx * cos - dy * sin),
      y: box.center.y - (dx * sin + dy * cos),
    },
    zoom,
    rotation: -pose.rotation,
  };
}

/** The same view for rendering a frame of `width` × `height` px in the engine. */
export function getCameraFlattenView(
  camera: AnimationCamera,
  frame: number,
  canvas: Size,
  size: Size
): NativeFlattenView {
  const center = { x: size.width / 2, y: size.height / 2 };
  const { pan, zoom, rotation } = getCameraView(camera, getCameraPose(camera, frame), canvas, {
    center,
    width: size.width,
  });
  return {
    width: size.width,
    height: size.height,
    camera: { panX: pan.x, panY: pan.y, zoom, rotation, flipX: false, flipY: false },
  };
}

/** Corners of the picture on the canvas, clockwise from the top left. */
export function getCameraCorners(
  camera: AnimationCamera,
  pose: CameraPose
): { x: number; y: number }[] {
  const rad = (pose.rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const halfW = camera.width / pose.zoom / 2;
  const halfH = camera.height / pose.zoom / 2;
  return [
    [-halfW, -halfH],
    [halfW, -halfH],
    [halfW, halfH],
    [-halfW, halfH],
  ].map(([x, y]) => ({ x: pose.x + x * cos - y * sin, y: pose.y + x * sin + y * cos }));
}

const isNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

/** A camera from a file or another person's computer. */
export function sanitizeAnimationCamera(raw: unknown): AnimationCamera | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const c = raw as Record<string, unknown>;
  if (!isNumber(c.width) || !isNumber(c.height) || !Array.isArray(c.keys)) return undefined;

  const byFrame = new Map<number, AnimationCameraKey>();
  for (const item of c.keys.slice(0, MAX_CAMERA_KEYS)) {
    if (!item || typeof item !== 'object') continue;
    const k = item as Record<string, unknown>;
    if (!isNumber(k.frame) || !isNumber(k.x) || !isNumber(k.y) || !isNumber(k.zoom)) continue;
    const frame = Math.round(clamp(k.frame, 0, 100_000));
    byFrame.set(frame, {
      frame,
      ...clampCameraPose(
        { x: k.x, y: k.y, zoom: k.zoom, rotation: isNumber(k.rotation) ? k.rotation : 0 },
        { width: MAX_CANVAS_DIM, height: MAX_CANVAS_DIM }
      ),
      easing: CAMERA_EASINGS.find((easing) => easing === k.easing) ?? 'linear',
    });
  }
  if (byFrame.size === 0) return undefined;
  return {
    enabled: c.enabled !== false,
    width: Math.round(clamp(c.width, MIN_CAMERA_SIZE, MAX_CAMERA_SIZE)),
    height: Math.round(clamp(c.height, MIN_CAMERA_SIZE, MAX_CAMERA_SIZE)),
    keys: [...byFrame.values()].sort((a, b) => a.frame - b.frame),
  };
}
