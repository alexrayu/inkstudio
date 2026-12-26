import { LayerItem } from '../types/editor';
import {
  LayerRuler,
  LayerRulerKind,
  LayerRulerScope,
  PerspectiveRuler,
  Vector2D,
} from '../types/perspective';
import { normalizeRulerAngle, snapAngleToStep } from './straightRulerMath';

/** Rulers that can be added to a layer. Merged layers can have more. */
export const MAX_LAYER_RULERS = 100;
const MAX_WIRE_RULERS = 1000;
const MAX_COORDINATE = 1e7;
const MIN_RADIUS = 4;
const KINDS: ReadonlyArray<LayerRulerKind> = ['radial', 'parallel', 'concentric', 'guide'];
const SCOPES: ReadonlyArray<LayerRulerScope> = ['layer', 'folder', 'all'];

export function createLayerRuler(
  kind: LayerRulerKind,
  dimensions: { width: number; height: number },
  angle = 0
): LayerRuler {
  const radius = Math.round(Math.min(dimensions.width, dimensions.height) / 4);
  return {
    id: `ruler-${crypto.randomUUID()}`,
    kind,
    scope: 'layer',
    visible: true,
    snapEnabled: true,
    locked: false,
    x: Math.round(dimensions.width / 2),
    y: Math.round(dimensions.height / 2),
    angle,
    radiusX: radius,
    radiusY: radius,
  };
}

export interface AppliedLayerRuler {
  layerId: string;
  ruler: LayerRuler;
  /** The layer or the ruler is locked. */
  locked: boolean;
}

function getFolders(byId: Map<string, LayerItem>, id: string): Set<string> {
  const folders = new Set<string>();
  let parent = byId.get(id)?.parentId;
  while (parent && !folders.has(parent)) {
    folders.add(parent);
    parent = byId.get(parent)?.parentId;
  }
  return folders;
}

function isSpreadPage(id: string): boolean {
  return /^spread-(left|right)-/.test(id);
}

/**
 * The rulers for the copy of a layer in a copied folder. The copy of a page of a spread is an
 * ordinary folder, from where they would reach over to the other page.
 */
export function copiedRulers(
  layers: LayerItem[],
  layer: LayerItem,
  copiedFolderId: string
): LayerRuler[] | undefined {
  if (!layer.rulers?.length) return layer.rulers;
  const byId = new Map(layers.map((l) => [l.id, l]));
  const page = getSpreadPage(byId, layer.id);
  // Outside of all pages, or copied within one
  if (!page || getFolders(byId, copiedFolderId).has(page)) return layer.rulers;
  if (layer.id === page) return layer.rulers?.map((ruler) => ({ ...ruler, scope: 'layer' }));
  return layer.rulers?.map((ruler) => (ruler.scope === 'all' ? { ...ruler, scope: 'folder' } : ruler));
}

/** The folder of the page of a spread that a layer belongs to, like `spread_page_of` in the engine. */
function getSpreadPage(byId: Map<string, LayerItem>, id: string): string | undefined {
  return [id, ...getFolders(byId, id)].filter(isSpreadPage).pop();
}

/**
 * Rulers to show while a layer is active, like `Document::rulers_for_layer` in the engine.
 * `celVisibility` has the layers that the animation hides on this frame.
 */
export function rulersForLayer(
  layers: LayerItem[],
  activeLayerId: string,
  celVisibility: Record<string, boolean> = {}
): AppliedLayerRuler[] {
  if (!layers.some((l) => l.rulers?.length)) return [];
  const byId = new Map(layers.map((l) => [l.id, l]));
  const isHidden = (id: string) => byId.get(id)?.visible === false || celVisibility[id] === false;
  const activeFolders = getFolders(byId, activeLayerId);
  const activePage = getSpreadPage(byId, activeLayerId);
  return layers.flatMap((layer) => {
    if (!layer.rulers?.length || isHidden(layer.id)) return [];
    if ([...getFolders(byId, layer.id)].some(isHidden)) return [];
    const page = getSpreadPage(byId, layer.id);
    const isSamePage = !page || page === activePage;
    const applies = {
      // For a folder, everything in it
      layer: layer.id === activeLayerId || activeFolders.has(layer.id),
      folder: isSamePage && (!layer.parentId || activeFolders.has(layer.parentId)),
      all: isSamePage,
    };
    return layer.rulers
      .filter((ruler) => ruler.visible && applies[ruler.scope])
      .map((ruler) => ({ layerId: layer.id, ruler, locked: layer.locked || ruler.locked }));
  });
}

/**
 * The rulers of layers that become one in this folder, like `merged_rulers` in the engine. The new
 * layer is as visible as `shownLikeId`.
 */
export function mergedRulers(
  layers: LayerItem[],
  mergedIds: Set<string>,
  parentId: string | null | undefined,
  shownLikeId?: string
): LayerRuler[] | undefined {
  const byId = new Map(layers.map((l) => [l.id, l]));
  const rulers = layers
    .filter((l) => mergedIds.has(l.id) && l.rulers?.length)
    .flatMap((layer) => {
      const path = [layer.id, ...getFolders(byId, layer.id)];
      const kept = parentId ? path.indexOf(parentId) : -1;
      // What still hides the new layer does not switch off its rulers
      const isShown = (kept < 0 ? path : path.slice(0, kept)).every(
        (id) => id === shownLikeId || byId.get(id)?.visible !== false
      );
      const page = getSpreadPage(byId, layer.id);
      const isOffPage = page && page !== (parentId ? getSpreadPage(byId, parentId) : undefined);
      const isMoved = (layer.parentId ?? null) !== (parentId ?? null);
      // Where the new layer is, a ruler would apply to other layers
      const getScope = (scope: LayerRulerScope): LayerRulerScope => {
        if (isOffPage) return 'layer';
        if (scope === 'folder' && isMoved) return layer.parentId ? 'layer' : 'all';
        return scope;
      };
      return layer.rulers!.map((ruler, i): LayerRuler => ({
        ...ruler,
        id: `${layer.id}-ruler-${i}`,
        visible: ruler.visible && isShown,
        scope: getScope(ruler.scope),
      }));
    });
  return rulers.length > 0 ? rulers : undefined;
}

/**
 * Kinds of document rulers whose changes a `.clip` file does not get. It keeps the perspective
 * ruler it came with, whose points were `importedPoints`.
 */
export function rulersMissingInClip(
  doc: { perspectiveRuler?: PerspectiveRuler | null; straightRuler?: unknown },
  importedPoints: string | undefined
): string {
  const perspective = doc.perspectiveRuler;
  const isChanged = perspective
    ? importedPoints === undefined || JSON.stringify(perspective.vps) !== importedPoints
    : importedPoints !== undefined;
  return [isChanged && 'perspective', doc.straightRuler && 'straight']
    .filter(Boolean)
    .join();
}

export type LayerRulerHandle = 'move' | 'rotate' | 'radiusX' | 'radiusY';

/** The ruler after a drag of one of its handles. `isEven` is the Shift key. */
export function dragLayerRuler(
  handle: LayerRulerHandle,
  before: LayerRuler,
  start: Vector2D,
  pointer: Vector2D,
  isEven: boolean
): LayerRuler {
  if (handle === 'move') {
    return { ...before, x: before.x + pointer.x - start.x, y: before.y + pointer.y - start.y };
  }
  const [dx, dy] = [pointer.x - before.x, pointer.y - before.y];
  if (handle === 'rotate') {
    const from = Math.atan2(start.y - before.y, start.x - before.x);
    const angle = before.angle + ((Math.atan2(dy, dx) - from) * 180) / Math.PI;
    return { ...before, angle: isEven ? snapAngleToStep(angle) : normalizeRulerAngle(angle) };
  }
  const radius = Math.max(MIN_RADIUS, Math.hypot(dx, dy));
  return isEven
    ? { ...before, radiusX: radius, radiusY: radius }
    : { ...before, [handle]: radius };
}

/** Rulers from another computer. Damaged ones are left out. */
export function sanitizeLayerRulers(value: unknown): LayerRuler[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_WIRE_RULERS).flatMap((item): LayerRuler[] => {
    if (!item || typeof item !== 'object') return [];
    const src = item as Partial<LayerRuler>;
    const numbers = [src.x, src.y, src.angle, src.radiusX, src.radiusY];
    const isValid =
      typeof src.id === 'string' &&
      KINDS.includes(src.kind as LayerRulerKind) &&
      SCOPES.includes(src.scope as LayerRulerScope) &&
      numbers.every((n) => typeof n === 'number' && Math.abs(n) <= MAX_COORDINATE);
    if (!isValid) return [];
    const { id, kind, scope, x, y, angle, radiusX, radiusY } = src as LayerRuler;
    return [
      {
        id: id.slice(0, 128),
        kind,
        scope,
        visible: src.visible !== false,
        snapEnabled: src.snapEnabled !== false,
        locked: src.locked === true,
        x,
        y,
        angle,
        radiusX,
        radiusY,
      },
    ];
  });
}

/** Half axes and angle of an ellipse after the canvas was scaled by different factors. */
export function scaleEllipse(
  ruler: Pick<LayerRuler, 'angle' | 'radiusX' | 'radiusY'>,
  scaleX: number,
  scaleY: number
): Pick<LayerRuler, 'angle' | 'radiusX' | 'radiusY'> {
  const { angle, radiusX, radiusY } = ruler;
  if (Math.abs(scaleX - scaleY) < 1e-6) {
    return { angle, radiusX: radiusX * scaleX, radiusY: radiusY * scaleX };
  }
  const rad = (angle * Math.PI) / 180;
  const a = Math.cos(rad) * radiusX * scaleX;
  const b = -Math.sin(rad) * radiusY * scaleX;
  const c = Math.sin(rad) * radiusX * scaleY;
  const d = Math.cos(rad) * radiusY * scaleY;
  // Singular values of the matrix that turns the unit circle into the ellipse
  const sum = Math.hypot(a + d, c - b);
  const difference = Math.hypot(a - d, b + c);
  const axis = (Math.atan2(c - b, a + d) + Math.atan2(b + c, a - d)) / 2;
  return {
    angle: (axis * 180) / Math.PI,
    radiusX: (sum + difference) / 2,
    radiusY: Math.abs(sum - difference) / 2,
  };
}
