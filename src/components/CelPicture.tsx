import React, { memo, useMemo } from 'react';
import { isBackgroundLayerId } from '../hooks/layerManager/layerTreeOps';
import type { AnimationTimeline, LayerItem } from '../types/editor';
import { getCelPicture, type CelPictureLayer } from '../utils/celPictures';

export interface CelPictures {
  get: (celId: string, frame: number) => CelPictureLayer[];
  /** Width of the canvas divided by its height */
  aspect: number;
  /** Color of the paper, so that dark lines are visible in a dark interface */
  paper: string;
}

/** The drawings to show on the cels, `null` when they are turned off */
export function useCelPictures(
  isEnabled: boolean,
  layers: LayerItem[],
  symbols: AnimationTimeline['symbols'],
  dimensions: { width: number; height: number }
): CelPictures | null {
  const aspect = Math.max(1, dimensions.width) / Math.max(1, dimensions.height);
  return useMemo(() => {
    if (!isEnabled) return null;
    const color = layers.find((l) => isBackgroundLayerId(l.id))?.backgroundColor;
    const cache = new Map<string, CelPictureLayer[]>();
    return {
      aspect,
      paper: color && color !== 'transparent' ? color : '#ffffff',
      get: (celId, frame) => {
        // Only symbols look different from frame to frame
        const key = symbols?.length ? `${frame}:${celId}` : celId;
        let picture = cache.get(key);
        if (!picture) {
          picture = getCelPicture(layers, { symbols }, celId, frame);
          cache.set(key, picture);
        }
        return picture;
      },
    };
  }, [isEnabled, layers, symbols, aspect]);
}

function maskStyle({ masks }: CelPictureLayer): React.CSSProperties {
  if (masks.length === 0) return {};
  return {
    maskImage: masks.map((m) => `url("${m.url}")`).join(', '),
    maskMode: masks.map((m) => m.mode).join(', '),
    maskSize: '100% 100%',
    maskComposite: 'intersect',
  };
}

interface CelPictureProps {
  picture: CelPictureLayer[];
  aspect: number;
  paper: string;
  /** Room for the picture, px. All of the canvas is shown inside it. */
  maxWidth: number;
  maxHeight: number;
  testId?: string;
}

export const CelPicture = memo<CelPictureProps>(
  ({ picture, aspect, paper, maxWidth, maxHeight, testId }) => {
    const width = Math.min(maxWidth, maxHeight * aspect);
    if (picture.length === 0 || width < 4) return null;
    return (
      <div
        data-testid={testId}
        style={{ width, height: width / aspect, backgroundColor: paper }}
        className="relative isolate shrink-0 overflow-hidden rounded-[2px] pointer-events-none"
      >
        {picture.map((layer) => (
          <img
            key={layer.id}
            src={layer.url}
            alt=""
            draggable={false}
            style={{
              opacity: layer.opacity,
              // Modes that CSS doesn't have are shown as normal
              mixBlendMode: layer.blendMode as React.CSSProperties['mixBlendMode'],
              ...maskStyle(layer),
            }}
            className="absolute inset-0 w-full h-full select-none"
          />
        ))}
      </div>
    );
  }
);
CelPicture.displayName = 'CelPicture';
