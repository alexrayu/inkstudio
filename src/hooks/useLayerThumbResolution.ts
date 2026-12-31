import { useEffect, useRef, useState } from 'react';
import { createStore } from '../stores/createStore';
import { useDocumentStore, useUiStore } from '../stores';
import type { LayerThumbSize } from '../types/appearance';
import {
  isNativeCanvasActive,
  setNativeThumbnailSize,
  subscribeNativeCanvasActive,
} from '../utils/nativeEngineBridge';

const DEFAULT_DIM = 64;
const LARGE_DIM = 160;
const HUGE_DIM = 320;
const LARGE_DIMS: Partial<Record<LayerThumbSize, number>> = { xlarge: LARGE_DIM, huge: HUGE_DIM };

/** What the pictures on the cels of the open timeline need */
const useCelPictureDim = createStore<{ dim: number }>(() => ({ dim: DEFAULT_DIM }));

/** Has the engine render thumbnails sharp enough for cel pictures of this size, 0 for none. */
export function useCelPictureResolution(longestSide: number): void {
  const pixels = longestSide * (globalThis.devicePixelRatio || 1);
  const dim = pixels > LARGE_DIM ? HUGE_DIM : pixels > DEFAULT_DIM ? LARGE_DIM : DEFAULT_DIM;
  useEffect(() => {
    useCelPictureDim.setState({ dim });
    return () => useCelPictureDim.setState({ dim: DEFAULT_DIM });
  }, [dim]);
}

/** Has the engine render sharper layer thumbnails while the Layers panel or the timeline shows large ones. */
export function useLayerThumbResolution(): void {
  const panelDim = useUiStore(
    (s) => LARGE_DIMS[s.appSettings.appearance.layerThumbSize ?? 'standard'] ?? DEFAULT_DIM
  );
  const dim = Math.max(panelDim, useCelPictureDim((s) => s.dim));
  const docId = useDocumentStore((s) => s.activeDocumentId);
  const [isNative, setIsNative] = useState(isNativeCanvasActive);
  const sentDimRef = useRef(DEFAULT_DIM);

  useEffect(() => subscribeNativeCanvasActive(() => setIsNative(isNativeCanvasActive())), []);

  useEffect(() => {
    if (!isNative || !docId) return;
    if (dim === DEFAULT_DIM && sentDimRef.current === DEFAULT_DIM) return;
    sentDimRef.current = dim;
    void setNativeThumbnailSize(docId, dim);
  }, [dim, docId, isNative]);
}
