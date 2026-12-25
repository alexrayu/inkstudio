import type { CanvasDimensions, LayerItem } from '../../types/editor';
import { useDocumentStore } from '../../stores';
import { deepEqualWireValue } from '../../utils/collabSyncUtils';
import { ensureTextFont, getPrivateFonts } from '../../utils/privateFonts';
import { syncVectorObjectLayerToGrid } from '../../utils/vectorLayerRenderer';
import type { LayerManagerContext } from './types';

/**
 * Draws a text that does not come from the editor. An added font that is not loaded yet does not
 * hold it up: the text is drawn with a substitute, and again once the font is there if it is still
 * the text of that layer.
 */
export function drawText(
  { layersRef, activeSessionIdRef }: Pick<LayerManagerContext, 'layersRef' | 'activeSessionIdRef'>,
  layer: LayerItem,
  dims: CanvasDimensions,
  docId: string
): Promise<void> {
  const { version } = getPrivateFonts();
  const drawn = syncVectorObjectLayerToGrid(layer, dims, docId);
  void ensureTextFont(layer.textData?.fontFamily)
    // Both drawings are several commands, which must not mix
    ?.then(() => drawn.catch(() => {}))
    .then(() => {
      if (getPrivateFonts().version === version) return undefined;
      const layers =
        docId === activeSessionIdRef.current
          ? layersRef.current
          : useDocumentStore.getState().documents.find((d) => d.id === docId)?.layers;
      const live = layers?.find((l) => l.id === layer.id);
      if (!live || !deepEqualWireValue(live.textData, layer.textData)) return undefined;
      return syncVectorObjectLayerToGrid(live, dims, docId);
    })
    .catch((err) => console.warn('[Layers] Drawing a text again failed:', err));
  return drawn;
}
