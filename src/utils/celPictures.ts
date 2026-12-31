import type { AnimationTimeline, LayerItem } from '../types/editor';
import { isFolderLikeLayer } from '../types/editor';
import { getDrawingVisibility } from './layerSymbols';

export interface CelPictureMask {
  url: string;
  /** Layer masks are gray pictures, a layer that others are clipped to has transparency */
  mode: 'alpha' | 'luminance';
}

/** A thumbnail that is a part of a cel */
export interface CelPictureLayer {
  id: string;
  url: string;
  opacity: number;
  blendMode: string;
  masks: CelPictureMask[];
}

/** The thumbnails that make up a cel, from bottom to top: its own, or those of the layers in its folder. */
export function getCelPicture(
  layers: LayerItem[],
  timeline: Pick<AnimationTimeline, 'symbols'>,
  celId: string,
  frame: number
): CelPictureLayer[] {
  const cel = layers.find((l) => l.id === celId);
  if (!cel) return [];
  const drawings = timeline.symbols?.length ? getDrawingVisibility(timeline, layers, frame) : {};
  const picture: CelPictureLayer[] = [];

  const withMask = (masks: CelPictureMask[], layer: LayerItem): CelPictureMask[] =>
    layer.maskThumbnailUrl && layer.maskEnabled !== false
      ? [...masks, { url: layer.maskThumbnailUrl, mode: 'luminance' }]
      : masks;

  const add = (layer: LayerItem, opacity: number, around: CelPictureMask[]) => {
    const masks = withMask(around, layer);
    const shown = opacity * layer.opacity;
    if (!isFolderLikeLayer(layer)) {
      if (layer.thumbnailUrl) {
        const { id, thumbnailUrl: url, blendMode } = layer;
        picture.push({ id, url, opacity: shown, blendMode, masks });
      }
      return;
    }
    let base: LayerItem | null = null;
    for (const child of layers.filter((l) => l.parentId === layer.id).reverse()) {
      if (!child.clipped) base = child;
      const isShown = (l: LayerItem) => l.visible && drawings[l.id] !== false;
      if (!isShown(child) || (child.clipped && base && !isShown(base))) continue;
      if (child.clipped && base?.thumbnailUrl) {
        add(child, shown, withMask([...masks, { url: base.thumbnailUrl, mode: 'alpha' }], base));
      } else {
        add(child, shown, masks);
      }
    }
  };
  // The timeline decides when a cel is visible, not its eye in the Layers panel
  add(cel, 1, []);
  return picture;
}
