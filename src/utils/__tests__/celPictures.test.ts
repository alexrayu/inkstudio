import { describe, expect, it } from 'vitest';
import type { LayerItem } from '../../types/editor';
import { getCelPicture } from '../celPictures';

const layer = (id: string, more: Partial<LayerItem> = {}): LayerItem => ({
  id,
  name: id,
  type: 'raster',
  visible: true,
  opacity: 1,
  blendMode: 'normal',
  locked: false,
  parentId: null,
  thumbnailUrl: `data:${id}`,
  ...more,
});
const folder = (id: string, more: Partial<LayerItem> = {}) =>
  layer(id, { type: 'folder', thumbnailUrl: undefined, ...more });

describe('getCelPicture', () => {
  it('shows a layer even when its eye is off', () => {
    const picture = getCelPicture([layer('a', { visible: false })], {}, 'a', 0);
    expect(picture.map((p) => p.url)).toEqual(['data:a']);
    expect(getCelPicture([layer('a')], {}, 'gone', 0)).toEqual([]);
  });

  it('stacks the visible layers of a folder from bottom to top', () => {
    const layers = [
      folder('cel', { opacity: 0.5 }),
      layer('lines', { parentId: 'cel' }),
      layer('sketch', { parentId: 'cel', visible: false }),
      folder('colors', { parentId: 'cel', opacity: 0.5 }),
      layer('fill', { parentId: 'colors' }),
      layer('other'),
    ];
    const picture = getCelPicture(layers, {}, 'cel', 0);
    expect(picture.map((p) => [p.id, p.opacity])).toEqual([
      ['fill', 0.25],
      ['lines', 0.5],
    ]);
  });

  it('cuts clipped layers and masks', () => {
    const layers = [
      folder('cel'),
      layer('shade', { parentId: 'cel', clipped: true }),
      layer('fill', { parentId: 'cel', maskThumbnailUrl: 'data:mask' }),
    ];
    const [fill, shade] = getCelPicture(layers, {}, 'cel', 0);
    expect(fill.masks).toEqual([{ url: 'data:mask', mode: 'luminance' }]);
    expect(shade.masks).toEqual([{ url: 'data:fill', mode: 'alpha' }, ...fill.masks]);
    layers[2].visible = false;
    expect(getCelPicture(layers, {}, 'cel', 0)).toEqual([]);
  });

  it('shows the drawing of a symbol that belongs to the frame', () => {
    const layers = [
      folder('cel'),
      layer('open', { parentId: 'cel' }),
      layer('closed', { parentId: 'cel' }),
    ];
    const symbols = [
      {
        layerId: 'cel',
        keys: [
          { frame: 0, drawing: 'open', easing: 'hold' as const },
          { frame: 4, drawing: 'closed', easing: 'hold' as const },
        ],
      },
    ];
    const at = (frame: number) => getCelPicture(layers, { symbols }, 'cel', frame).map((p) => p.id);
    expect(at(1)).toEqual(['open']);
    expect(at(5)).toEqual(['closed']);
  });
});
