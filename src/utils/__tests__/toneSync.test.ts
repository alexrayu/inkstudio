import { expect, it } from 'vitest';
import type { LayerItem } from '../../types/editor';
import { sanitizeWireLayerPatch, serializeLayerForWire } from '../collabSyncUtils';
import { sanitizeTonePatch } from '../toneCatalog';

it('shares the white between tone dots with collaborators', () => {
  const layer = { id: 'a', name: 'A', type: 'raster', toneEnabled: true, toneWhite: true } as LayerItem;
  expect(serializeLayerForWire(layer).toneWhite).toBe(true);
  expect(sanitizeWireLayerPatch({ toneWhite: false }).toneWhite).toBe(false);
  expect(sanitizeWireLayerPatch({ toneWhite: 'yes' }).toneWhite).toBeUndefined();
});

it('keeps imported frequencies and angles when a layer is shared or pasted', () => {
  for (const [toneFrequency, toneAngle] of [[42.5, 135], [10, 0], [120.25, 179]]) {
    const tone = { toneFrequency, toneAngle };
    expect(sanitizeWireLayerPatch(tone)).toMatchObject(tone);
    expect(sanitizeTonePatch(tone)).toEqual(tone);
  }
  expect(sanitizeWireLayerPatch({ toneFrequency: 1e9, toneAngle: -5 })).toMatchObject({
    toneFrequency: 1200,
    toneAngle: 0,
  });
});
