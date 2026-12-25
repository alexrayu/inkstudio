import { useCallback } from 'react';
import type { CanvasDimensions, LayerItem } from '../../types/editor';
import { useDocumentStore } from '../../stores';
import { nativeRasterizeVectorLayer, syncNativeLayers } from '../../utils/nativeEngineBridge';
import { toNativeVectorStrokes } from '../drawing/useVectorDrawing';
import { drawText } from './drawText';
import type { LayerManagerContext } from './types';

export interface LiveDocument {
  layers: LayerItem[];
  activeLayerId: string;
  dimensions: CanvasDimensions;
}

/**
 * Layers as they are now, for work that goes on after a wait. A list from before the wait would
 * take back what changed meanwhile, such as the content moved by a canvas resize.
 */
export function useLiveLayers({
  activeSessionIdRef,
  activeLayerIdRef,
  dimensionsRef,
  layersRef,
}: LayerManagerContext) {
  /** Also finds a document in a tab that is no longer the active one, but not a closed one. */
  const liveDocument = useCallback(
    (docId: string | null): LiveDocument | undefined =>
      docId === activeSessionIdRef.current
        ? {
            layers: layersRef.current,
            activeLayerId: activeLayerIdRef.current,
            dimensions: dimensionsRef.current,
          }
        : useDocumentStore.getState().documents.find((d) => d.id === docId),
    [activeLayerIdRef, activeSessionIdRef, dimensionsRef, layersRef]
  );

  const syncLiveLayers = useCallback(
    async (docId: string) => {
      const live = liveDocument(docId);
      if (live) await syncNativeLayers(docId, live.layers, live.activeLayerId);
    },
    [liveDocument]
  );

  /** Draws the text or the strokes of a layer. A failure, as on a locked one, only gets logged. */
  const drawLiveLayer = useCallback(
    async (docId: string, layerId: string) => {
      const live = liveDocument(docId);
      const layer = live?.layers.find((l) => l.id === layerId);
      if (!live || !layer) return;
      try {
        if (layer.type === 'text' && layer.textData) {
          await drawText({ layersRef, dimensionsRef, activeSessionIdRef }, layer, live.dimensions, docId);
        } else if (layer.type === 'vector') {
          const paths = toNativeVectorStrokes(layer.vectorStrokes ?? []);
          await nativeRasterizeVectorLayer(layerId, paths, false, docId);
        }
      } catch (err) {
        console.warn(`[Layers] Drawing "${layer.name}" failed:`, err);
      }
    },
    [activeSessionIdRef, dimensionsRef, layersRef, liveDocument]
  );

  return { liveDocument, syncLiveLayers, drawLiveLayer };
}
