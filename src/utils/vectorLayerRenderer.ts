import {
  CanvasDimensions,
  LayerItem,
  TextLayerData,
} from '../types/editor';
import { computeMangaTextLayout, renderMangaTextToCanvas } from './mangaTextEngine';
import { releaseTemporaryCanvas } from './tauriEnv';
import {
  clearNativeLayer,
  commitNativeTextLayer,
  ingestNativeDirtyRect,
  requestNativeThumbnails,
} from './nativeEngineBridge';
import { useDocumentStore } from '../stores';

/**
 * Renders non-destructive TextLayerData onto a 2D canvas context.
 */
export function renderTextLayerData(
  ctx: CanvasRenderingContext2D,
  textData: TextLayerData
): void {
  if (!textData.text || !textData.text.trim()) return;
  renderMangaTextToCanvas(ctx, textData.text, textData.x, textData.y, {
    fontSize: textData.fontSize,
    fontFamily: textData.fontFamily,
    writingMode: textData.writingMode || 'horizontal-tb',
    bold: textData.bold,
    italic: textData.italic,
    underline: textData.underline,
    align: textData.align,
    color: textData.color,
    outline: textData.outline,
    outlineColor: textData.outlineColor,
    outlineWidth: textData.outlineWidth,
    lineHeightRatio: textData.lineSpacing,
    letterSpacing: textData.letterSpacing,
    tateChuYoko: textData.tateChuYoko,
    opacity: textData.opacity,
    maxWidth: textData.maxWidth,
    anchorTopLeft: true,
  });
}

/**
 * Computes approximate hit-test bounding box for a non-destructive text layer in document coordinates.
 */
export function getTextLayerBounds(textData: TextLayerData): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  const layout = computeMangaTextLayout(textData.text || ' ', {
    fontSize: textData.fontSize,
    fontFamily: textData.fontFamily,
    writingMode: textData.writingMode || 'horizontal-tb',
    bold: textData.bold,
    italic: textData.italic,
    underline: textData.underline,
    align: textData.align,
    lineHeightRatio: textData.lineSpacing,
    letterSpacing: textData.letterSpacing,
    tateChuYoko: textData.tateChuYoko,
    maxWidth: textData.maxWidth,
    anchorTopLeft: true,
  });
  return {
    x: textData.x,
    y: textData.y,
    width: Math.max(24, Math.ceil(layout.width)),
    height: Math.max(24, Math.ceil(layout.height)),
  };
}

/**
 * Tests whether a canvas point hits a non-destructive text layer.
 */
export function hitTestTextLayer(
  textData: TextLayerData,
  pt: { x: number; y: number },
  padding = 12
): boolean {
  const b = getTextLayerBounds(textData);
  return (
    pt.x >= b.x - padding &&
    pt.x <= b.x + b.width + padding &&
    pt.y >= b.y - padding &&
    pt.y <= b.y + b.height + padding
  );
}

/**
 * Top-down hit test across all visible non-destructive text layers.
 */
export function hitTestEditableVectorLayer(
  layers: LayerItem[],
  pt: { x: number; y: number },
  isLayerVisible: (layer: LayerItem) => boolean,
  filterType?: 'text'
): LayerItem | null {
  for (const layer of layers) {
    if (!isLayerVisible(layer) || layer.locked) continue;
    if (filterType && layer.type !== filterType) continue;
    if (layer.type === 'text' && layer.textData && hitTestTextLayer(layer.textData, pt)) {
      return layer;
    }
  }
  return null;
}

interface TextLayerChunk {
  x: number;
  y: number;
  width: number;
  height: number;
  bytes: Uint8Array;
}

/**
 * Draws a text layer inside a tight bounding box, in chunks of at most 1024x1024, so WebView2
 * never allocates a full-document canvas. Empty chunks are left out. `null` without a canvas.
 */
function renderTextLayerChunks(
  textData: TextLayerData | undefined,
  dimensions: CanvasDimensions
): TextLayerChunk[] | null {
  if (!textData) return [];
  const b = getTextLayerBounds(textData);
  const pad = Math.ceil(Math.max(32, (textData.outlineWidth ?? 0) * 4 + textData.fontSize));
  const minX = Math.max(0, Math.floor(b.x - pad));
  const minY = Math.max(0, Math.floor(b.y - pad));
  const maxX = Math.min(dimensions.width, Math.ceil(b.x + b.width + pad));
  const maxY = Math.min(dimensions.height, Math.ceil(b.y + b.height + pad));
  if (maxX <= minX || maxY <= minY) return [];

  const CHUNK = 1024;
  const chunks: TextLayerChunk[] = [];
  const scratch = document.createElement('canvas');
  scratch.width = Math.min(CHUNK, maxX - minX);
  scratch.height = Math.min(CHUNK, maxY - minY);
  const ctx = scratch.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    releaseTemporaryCanvas(scratch);
    return null;
  }

  for (let y = minY; y < maxY; y += CHUNK) {
    const height = Math.min(CHUNK, maxY - y);
    for (let x = minX; x < maxX; x += CHUNK) {
      const width = Math.min(CHUNK, maxX - x);
      if (scratch.width !== width) scratch.width = width;
      if (scratch.height !== height) scratch.height = height;
      ctx.clearRect(0, 0, width, height);
      ctx.save();
      ctx.translate(-x, -y);
      renderTextLayerData(ctx, textData);
      ctx.restore();
      const { data } = ctx.getImageData(0, 0, width, height);
      if (data.some((v) => v !== 0)) {
        chunks.push({ x, y, width, height, bytes: new Uint8Array(data) });
      }
    }
  }
  releaseTemporaryCanvas(scratch);
  return chunks;
}

/**
 * Re-renders a text layer from its text data into Rust `ink-engine` tiles, without an undo step.
 * Edits of the user go through [commitTextLayer] instead.
 */
export async function syncVectorObjectLayerToGrid(
  layer: LayerItem,
  dimensions: CanvasDimensions,
  explicitDocId?: string | null
): Promise<void> {
  if (typeof document === 'undefined' || layer.type !== 'text') return;
  if (dimensions.width <= 0 || dimensions.height <= 0) return;
  const docId = explicitDocId ?? useDocumentStore.getState().activeDocumentId;
  if (!docId) return;
  const chunks = renderTextLayerChunks(layer.textData, dimensions);
  if (!chunks) return;

  await clearNativeLayer(docId, layer.id, false);
  for (const chunk of chunks) {
    await ingestNativeDirtyRect({ docId, layerId: layer.id, ...chunk, recordHistory: false });
  }
  await requestNativeThumbnails(docId, [layer.id]);
}

/** Stores the text of a layer and its drawing as one undo step. */
export async function commitTextLayer(
  layer: LayerItem,
  dimensions: CanvasDimensions,
  explicitDocId?: string | null
): Promise<void> {
  const docId = explicitDocId ?? useDocumentStore.getState().activeDocumentId;
  if (typeof document === 'undefined' || !docId) return;
  const chunks = renderTextLayerChunks(layer.textData, dimensions);
  if (!chunks) throw new Error('Text could not be drawn');
  await commitNativeTextLayer({ docId, layer, chunks });
  await requestNativeThumbnails(docId, [layer.id]);
}
