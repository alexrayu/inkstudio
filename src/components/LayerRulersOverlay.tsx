import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { Move, RotateCw } from 'lucide-react';
import { CanvasDimensions, LayerItem } from '../types/editor';
import { LayerRuler, Vector2D } from '../types/perspective';
import { CanvasNavigationHandle } from '../hooks/useCanvasNavigation';
import { canvasToScreen, screenToCanvas } from '../utils/canvasUtils';
import { getStraightRulerDirection } from '../utils/straightRulerMath';
import {
  AppliedLayerRuler,
  LayerRulerHandle,
  dragLayerRuler,
  rulersForLayer,
} from '../utils/layerRulers';
import { useI18n } from '../i18n';
import { getEffectivePhysicalDpr } from '../utils/interfaceScale';

interface LayerRulersOverlayProps {
  layers: LayerItem[];
  activeLayerId: string;
  /** Layers that the animation hides on this frame */
  celVisibility?: Record<string, boolean>;
  onChangeRulers: (layerId: string, change: (rulers: LayerRuler[]) => LayerRuler[]) => void;
  dimensions: CanvasDimensions;
  pan: { x: number; y: number };
  zoom: number;
  rotation: number;
  flipX?: boolean;
  flipY?: boolean;
  navigation?: CanvasNavigationHandle;
  viewportRef: React.RefObject<HTMLDivElement | null>;
}

const ROTATE_HANDLE_DISTANCE = 72;
const GUIDE_HANDLE_INSET = 28;
const PARALLEL_LINE_DISTANCE = 64;
const RADIAL_LINES = 24;

const HANDLES: Record<LayerRuler['kind'], LayerRulerHandle[]> = {
  radial: ['move'],
  parallel: ['move', 'rotate'],
  concentric: ['move', 'rotate', 'radiusX', 'radiusY'],
  guide: ['move'],
};

const keyOf = ({ layerId, ruler }: AppliedLayerRuler, handle = '') =>
  `${layerId}/${ruler.id}/${handle}`;

/** The end of a line inside the viewport, so that the handle of a guide is not in the picture. */
function guideHandlePosition(p: Vector2D, dir: Vector2D, width: number, height: number): Vector2D {
  const limits = [
    { at: p.x, step: dir.x, max: width - GUIDE_HANDLE_INSET },
    { at: p.y, step: dir.y, max: height - GUIDE_HANDLE_INSET },
  ].filter((l) => Math.abs(l.step) > 1e-6);
  const start = Math.max(
    ...limits.map((l) => ((l.step > 0 ? GUIDE_HANDLE_INSET : l.max) - l.at) / l.step)
  );
  return { x: p.x + dir.x * start, y: p.y + dir.y * start };
}

/** Shows the rulers that apply to the active layer, with handles to change them. */
export const LayerRulersOverlay: React.FC<LayerRulersOverlayProps> = (props) => {
  const { layers, activeLayerId, dimensions, pan, zoom, rotation, flipX, flipY } = props;
  const { celVisibility, navigation, viewportRef } = props;
  const { t } = useI18n();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const handlesRef = useRef(new Map<string, HTMLDivElement>());
  const dragRef = useRef<{
    key: string;
    pointerId: number;
    layerId: string;
    handle: LayerRulerHandle;
    start: Vector2D;
    before: LayerRuler;
    ruler: LayerRuler;
  } | null>(null);

  // The handle under the last right press: a long press with a pen or finger opens a context menu too
  const rightPressRef = useRef<string | null>(null);
  useEffect(() => {
    const forget = () => {
      rightPressRef.current = null;
    };
    window.addEventListener('pointerdown', forget, true);
    return () => window.removeEventListener('pointerdown', forget, true);
  }, []);

  const applied = useMemo(
    () => rulersForLayer(layers, activeLayerId, celVisibility),
    [layers, activeLayerId, celVisibility]
  );
  const stateRef = useRef({ props, applied });
  stateRef.current = { props, applied };

  const getCamera = useCallback(() => {
    const p = stateRef.current.props;
    return (
      p.navigation?.getCameraState() ?? {
        pan: p.pan,
        zoom: p.zoom,
        rotation: p.rotation,
        flipX: p.flipX,
        flipY: p.flipY,
      }
    );
  }, []);

  const render = useCallback(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!canvas || !ctx || !rect) return;
    const dpr = getEffectivePhysicalDpr();
    const width = Math.max(1, Math.round(rect.width * dpr));
    const height = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);

    const { applied: shown, props: current } = stateRef.current;
    const cam = getCamera();
    const toScreen = (x: number, y: number) =>
      canvasToScreen(x, y, cam.pan, cam.zoom, cam.rotation, current.dimensions, cam.flipX, cam.flipY);
    const line = (p: Vector2D, dir: Vector2D, from: number, to: number) => {
      ctx.moveTo(p.x + dir.x * from, p.y + dir.y * from);
      ctx.lineTo(p.x + dir.x * to, p.y + dir.y * to);
    };

    for (const item of shown) {
      const drag = dragRef.current;
      const ruler = drag && drag.key.startsWith(keyOf(item)) ? drag.ruler : item.ruler;
      const center = toScreen(ruler.x, ruler.y);
      const reach =
        Math.hypot(rect.width, rect.height) +
        Math.hypot(center.x - rect.width / 2, center.y - rect.height / 2);
      const axis = getStraightRulerDirection(ruler.angle);
      const ahead = toScreen(ruler.x + axis.x * 100, ruler.y + axis.y * 100);
      const length = Math.hypot(ahead.x - center.x, ahead.y - center.y) || 1;
      const dir = { x: (ahead.x - center.x) / length, y: (ahead.y - center.y) / length };
      const ellipsePoint = (angle: number, size = 1) => {
        const u = Math.cos(angle) * ruler.radiusX * size;
        const v = Math.sin(angle) * ruler.radiusY * size;
        return toScreen(ruler.x + u * axis.x - v * axis.y, ruler.y + u * axis.y + v * axis.x);
      };

      ctx.setLineDash(ruler.snapEnabled ? [] : [6, 4]);
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgba(168, 85, 247, 0.35)';
      ctx.beginPath();
      if (ruler.kind === 'radial') {
        for (let i = 0; i < RADIAL_LINES; i++) {
          const angle = (i * 2 * Math.PI) / RADIAL_LINES;
          line(center, { x: Math.cos(angle), y: Math.sin(angle) }, 16, reach);
        }
      } else if (ruler.kind === 'parallel') {
        const normal = { x: -dir.y, y: dir.x };
        const count = Math.min(100, Math.ceil(reach / PARALLEL_LINE_DISTANCE));
        for (let i = -count; i <= count; i++) {
          const at = i * PARALLEL_LINE_DISTANCE;
          line({ x: center.x + normal.x * at, y: center.y + normal.y * at }, dir, -reach, reach);
        }
      } else if (ruler.kind === 'concentric') {
        for (const size of [0.5, 1, 1.5, 2]) {
          for (let i = 0; i <= 96; i++) {
            const p = ellipsePoint((i * Math.PI) / 48, size);
            if (i === 0) ctx.moveTo(p.x, p.y);
            else ctx.lineTo(p.x, p.y);
          }
        }
      }
      ctx.stroke();
      if (ruler.kind === 'guide' || ruler.kind === 'parallel') {
        ctx.strokeStyle = 'rgba(168, 85, 247, 0.9)';
        ctx.beginPath();
        line(center, dir, -reach, reach);
        ctx.stroke();
      }

      const positions: Record<LayerRulerHandle, () => Vector2D> = {
        move: () =>
          ruler.kind === 'guide' ? guideHandlePosition(center, dir, rect.width, rect.height) : center,
        // On the other side of the center than the radius handles
        rotate: () => ({
          x: center.x - dir.x * ROTATE_HANDLE_DISTANCE,
          y: center.y - dir.y * ROTATE_HANDLE_DISTANCE,
        }),
        radiusX: () => ellipsePoint(0),
        radiusY: () => ellipsePoint(Math.PI / 2),
      };
      for (const handle of HANDLES[ruler.kind]) {
        const el = handlesRef.current.get(keyOf(item, handle));
        if (!el) continue;
        const { x, y } = positions[handle]();
        el.style.transform = `translate3d(${x}px, ${y}px, 0) translate(-50%, -50%)`;
      }
    }
  }, [getCamera, viewportRef]);

  // The handle of a drag can go away before the pen lifts, without a pointer event
  useLayoutEffect(() => {
    const drag = dragRef.current;
    if (drag && !applied.some((item) => !item.locked && drag.key.startsWith(keyOf(item)))) {
      dragRef.current = null;
    }
  }, [applied]);

  useLayoutEffect(render, [render, applied, dimensions, pan, zoom, rotation, flipX, flipY]);

  useEffect(() => navigation?.subscribeCamera(render), [navigation, render]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(render);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [render, viewportRef]);

  const pointerInDocument = (e: React.PointerEvent): Vector2D | null => {
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!rect) return null;
    const cam = getCamera();
    return screenToCanvas(
      e.clientX,
      e.clientY,
      rect,
      cam.pan,
      cam.zoom,
      cam.rotation,
      dimensions,
      cam.flipX,
      cam.flipY
    );
  };

  const startDrag = (item: AppliedLayerRuler, handle: LayerRulerHandle, e: React.PointerEvent) => {
    e.stopPropagation();
    const isRightPress = e.button === 2 || (e.button === 0 && e.ctrlKey);
    rightPressRef.current = isRightPress ? keyOf(item, handle) : null;
    const start = pointerInDocument(e);
    if (e.button !== 0 || isRightPress || !start || dragRef.current) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    const { layerId, ruler } = item;
    const key = keyOf(item, handle);
    dragRef.current = { key, pointerId: e.pointerId, layerId, handle, start, before: ruler, ruler };
  };

  const moveDrag = (e: React.PointerEvent) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const pointer = pointerInDocument(e);
    if (!pointer) return;
    drag.ruler = dragLayerRuler(drag.handle, drag.before, drag.start, pointer, e.shiftKey);
    render();
  };

  // One undo step for the whole drag
  const endDrag = (e: React.PointerEvent) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    if (e.type === 'pointerup' && drag.ruler !== drag.before) {
      const { x, y, angle, radiusX, radiusY } = drag.ruler;
      props.onChangeRulers(drag.layerId, (rulers) =>
        rulers.map((r) => (r.id === drag.before.id ? { ...r, x, y, angle, radiusX, radiusY } : r))
      );
    }
    render();
  };

  if (applied.length === 0) return null;

  const titles: Record<LayerRulerHandle, string> = {
    move: t('Drag to move ruler, right-click to remove it'),
    rotate: t('Drag to rotate ruler (hold Shift for 15° snap)'),
    radiusX: t('Drag to change the radius (hold Shift for a circle)'),
    radiusY: t('Drag to change the radius (hold Shift for a circle)'),
  };

  return (
    <div
      data-testid="layer-rulers-overlay"
      className="absolute inset-0 pointer-events-none z-30 overflow-hidden select-none"
    >
      <canvas ref={canvasRef} className="absolute inset-0 w-full h-full pointer-events-none" />
      {applied
        .filter((item) => !item.locked)
        .flatMap((item) =>
          HANDLES[item.ruler.kind].map((handle) => {
            const key = keyOf(item, handle);
            return (
              <div
                key={key}
                ref={(el) => {
                  if (el) handlesRef.current.set(key, el);
                  else handlesRef.current.delete(key);
                }}
                data-testid={`layer-ruler-${handle}`}
                data-native-occluder="true"
                title={titles[handle]}
                onPointerDown={(e) => startDrag(item, handle, e)}
                onPointerMove={moveDrag}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
                onLostPointerCapture={endDrag}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  const isPressed = rightPressRef.current === key;
                  rightPressRef.current = null;
                  if (handle !== 'move' || !isPressed) return;
                  props.onChangeRulers(item.layerId, (rulers) =>
                    rulers.filter((r) => r.id !== item.ruler.id)
                  );
                }}
                className="absolute top-0 left-0 w-5 h-5 rounded-full pointer-events-auto cursor-move touch-none bg-ui-floating border-2 border-purple-500 text-ui-primary shadow-ui-floating flex items-center justify-center"
              >
                {handle === 'move' && <Move className="w-2.5 h-2.5" />}
                {handle === 'rotate' && <RotateCw className="w-2.5 h-2.5" />}
              </div>
            );
          })
        )}
    </div>
  );
};
