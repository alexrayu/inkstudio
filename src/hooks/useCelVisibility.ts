import { useMemo } from 'react';
import { AnimationTimeline, LayerItem } from '../types/editor';
import { useLayerMotionStore } from '../stores';
import { buildCelVisibilityOverrides } from '../utils/animationEngine';
import { getDrawingVisibility } from '../utils/layerSymbols';

/** Which layers the animation shows or hides on the current frame. */
export function useCelVisibility(
  animationTimeline: AnimationTimeline | null | undefined,
  layers: LayerItem[],
  activeLayerId: string | null | undefined
): Record<string, boolean> {
  const selectedMotionLayerId = useLayerMotionStore((s) => s.selectedLayerId);
  return useMemo(() => {
    if (!animationTimeline) return {};
    const { currentFrame, isPlaying } = animationTimeline;
    const isDrawing = !isPlaying && !selectedMotionLayerId;
    const layerIds = new Set(layers.map((l) => l.id));
    return {
      ...buildCelVisibilityOverrides(animationTimeline, currentFrame, layerIds),
      ...getDrawingVisibility(
        animationTimeline,
        layers,
        currentFrame,
        isDrawing ? activeLayerId : null
      ),
    };
  }, [animationTimeline, layers, activeLayerId, selectedMotionLayerId]);
}
