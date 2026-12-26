import { describe, expect, it, vi } from 'vitest';
import { LayerItem } from '../../types/editor';
import { LayerRuler, PerspectiveRuler } from '../../types/perspective';
import { computeMergeFolderLayers } from '../../hooks/layerManager/layerTreeOps';
import { transformLayerRulerForResize } from '../../hooks/layerManager/useLayerResize';
import { applyRemoteLayerPatch, diffWireLayerTrees, serializeLayerForWire } from '../collabSyncUtils';
import { layerRulerMenuItems } from '../layerRulerMenu';
import {
  MAX_LAYER_RULERS,
  copiedRulers,
  createLayerRuler,
  dragLayerRuler,
  mergedRulers,
  rulersForLayer,
  rulersMissingInClip,
  sanitizeLayerRulers,
} from '../layerRulers';

const size = { width: 1000, height: 800 };
const ruler = (patch: Partial<LayerRuler> = {}): LayerRuler => ({
  ...createLayerRuler('radial', size),
  ...patch,
});
const layer = (id: string, parentId: string | null, rulers?: LayerRuler[]): LayerItem =>
  ({ id, name: id, type: 'raster', visible: true, locked: false, parentId, rulers }) as LayerItem;

describe('rulersForLayer', () => {
  const layers = [
    layer('folder', null),
    layer('inner', 'folder'),
    layer('own', 'folder', [ruler({ id: 'own' })]),
    layer('shared', 'folder', [ruler({ id: 'shared', scope: 'folder' })]),
    layer('deep', 'inner', [ruler({ id: 'deep', scope: 'folder' })]),
    layer('every', 'inner', [ruler({ id: 'every', scope: 'all' })]),
    layer('root', null, [ruler({ id: 'root', scope: 'folder' })]),
  ];
  const ids = (list: LayerItem[], active: string) =>
    rulersForLayer(list, active).map((r) => r.ruler.id).sort().join(' ');

  // The same cases as `test_rulers_apply_by_layer_folder_and_visibility` in the engine
  it('follows the scope, folders and visibility', () => {
    expect(ids(layers, 'own')).toBe('every own root shared');
    expect(ids(layers, 'shared')).toBe('every root shared');
    expect(ids(layers, 'deep')).toBe('deep every root shared');
    expect(ids(layers, 'root')).toBe('every root');
    const group = [layer('folder', null, [ruler({ id: 'group' })]), ...layers.slice(1)];
    expect(ids(group, 'own')).toBe('every group own root shared');
    expect(ids(group, 'deep')).toBe('deep every group root shared');
    expect(ids(group, 'root')).toBe('every root');
    const spread = [
      layer('spread-left-1', null),
      layer('in', 'spread-left-1', [ruler({ id: 'left', scope: 'all' })]),
      layer('spread-right-1', null),
      layer('other', 'spread-right-1'),
      layer('outside', null, [ruler({ id: 'both', scope: 'all' })]),
    ];
    expect(ids(spread, 'in')).toBe('both left');
    expect(ids(spread, 'other')).toBe('both');
    expect(ids(spread, 'outside')).toBe('both');
    // The page folder itself has no parent, but keeps to its page
    const onPage = [{ ...spread[0], rulers: [ruler({ id: 'page', scope: 'folder' })] }, ...spread.slice(1)];
    expect(ids(onPage, 'in')).toBe('both left page');
    expect(ids(onPage, 'other')).toBe('both');
    // A page that was split before can hold a folder of that spread
    const again = spread.map((l) => (l.id === 'in' ? { ...l, parentId: 'spread-right-0' } : l));
    again.splice(1, 0, layer('spread-right-0', 'spread-left-1'), layer('beside', 'spread-left-1'));
    expect(ids(again, 'beside')).toBe('both left');
    // Once the other page is one layer, the rulers still keep to their page
    expect(ids(spread.filter((l) => l.id !== 'spread-right-1' && l.id !== 'other'), 'outside')).toBe('both');
    expect(copiedRulers(onPage, onPage[0], 'spread-left-1')?.[0].scope).toBe('layer');
    // Both pages in one folder
    const grouped = [layer('g', null), ...onPage.map((l) => (l.parentId ? l : { ...l, parentId: 'g' }))];
    expect(copiedRulers(grouped, grouped[1], 'g')?.[0].scope).toBe('layer');
    expect(copiedRulers(grouped, grouped[2], 'g')?.[0].scope).toBe('folder');
    expect(copiedRulers(grouped, grouped[2], 'in')?.[0].scope).toBe('all');
    expect(mergedRulers(grouped, new Set(['spread-left-1']), 'g')?.[0].scope).toBe('layer');
    expect(mergedRulers(onPage, new Set(['spread-left-1', 'in']), null)?.map((r) => r.scope)).toEqual(['layer', 'layer']);
    const copy = (from: string) => copiedRulers(spread, spread[1], from)?.map((r) => r.scope);
    expect([copy('spread-left-1'), copy('in')]).toEqual([['folder'], ['all']]);
    const scopeAt = (parent: string | null) => mergedRulers(spread, new Set(['in']), parent)?.[0].scope;
    expect([scopeAt(null), scopeAt('spread-right-1'), scopeAt('spread-left-1')]).toEqual(['layer', 'layer', 'all']);
    const hidden = layers.map((l) => (l.id === 'inner' ? { ...l, visible: false } : l));
    expect(ids(hidden, 'own')).toBe('own root shared');
    const onFrame = rulersForLayer(layers, 'own', { inner: false, root: false, own: true });
    expect(onFrame.map((r) => r.ruler.id)).toEqual(['own', 'shared']);
  });

  it('leaves out hidden rulers and marks locked ones', () => {
    const list = [layer('a', null, [ruler({ visible: false }), ruler({ locked: true }), ruler()])];
    expect(rulersForLayer(list, 'a').map((r) => r.locked)).toEqual([true, false]);
    expect(rulersForLayer([{ ...list[0], locked: true }], 'a').every((r) => r.locked)).toBe(true);
  });
});

// The same cases as `test_merging_down_or_a_folder_keeps_the_rulers` in the engine
describe('merged layers', () => {
  const layers = [
    { ...layer('f', null), type: 'folder' as const },
    layer('a', 'f', [ruler({ id: 'same', scope: 'folder' })]),
    layer('b', 'f', [ruler({ id: 'same', scope: 'all' })]),
    layer('c', null),
  ];
  const summary = (list?: LayerRuler[]) => list?.map((r) => [r.id, r.scope, r.visible]);

  it('keep their rulers without reaching more layers', () => {
    expect(summary(mergedRulers(layers, new Set(['a', 'b']), 'f'))).toEqual([
      ['a-ruler-0', 'folder', true],
      ['b-ruler-0', 'all', true],
    ]);
    const hidden = layers.map((l) => (l.id === 'b' || l.id === 'f' ? { ...l, visible: false } : l));
    const merged = computeMergeFolderLayers(hidden, 'f', 'm')!;
    expect(summary(merged.mergedLayer.rulers)).toEqual([
      ['a-ruler-0', 'layer', true],
      ['b-ruler-0', 'all', false],
    ]);
    const top = layer('top', null, [ruler({ scope: 'folder' })]);
    expect(mergedRulers([top, ...layers], new Set(['top', 'a']), 'f')?.[0].scope).toBe('all');
    expect(mergedRulers(layers, new Set(['c']), null)).toBeUndefined();
  });
});

describe('rulersMissingInClip', () => {
  it('leaves out the perspective ruler that the file came with', () => {
    const vps = [{ id: 'vp1', x: 1, y: 2 }];
    const perspectiveRuler = { type: '1-point', vps, snapEnabled: false } as unknown as PerspectiveRuler;
    const imported = JSON.stringify(vps);
    expect(rulersMissingInClip({ perspectiveRuler }, imported)).toBe('');
    expect(rulersMissingInClip({ perspectiveRuler: { ...perspectiveRuler, snapEnabled: true } }, imported)).toBe('');
    expect(rulersMissingInClip({ perspectiveRuler }, undefined)).toBe('perspective');
    const moved = { ...perspectiveRuler, vps: [{ ...vps[0], x: 5 }] } as PerspectiveRuler;
    expect(rulersMissingInClip({ perspectiveRuler: moved, straightRuler: {} }, imported)).toBe('perspective,straight');
    expect(rulersMissingInClip({}, imported)).toBe('perspective');
    expect(rulersMissingInClip({}, undefined)).toBe('');
  });
});

describe('dragLayerRuler', () => {
  const before = ruler({ kind: 'concentric', x: 100, y: 100, radiusX: 50, radiusY: 20 });

  it('turns and resizes around the center', () => {
    const left = { x: 40, y: 100 };
    expect(dragLayerRuler('rotate', before, left, { x: 100, y: 40 }, false).angle).toBe(90);
    expect(dragLayerRuler('rotate', before, left, { x: 41, y: 90 }, true).angle).toBe(15);
    const wide = dragLayerRuler('radiusX', before, { x: 150, y: 100 }, { x: 180, y: 100 }, false);
    expect([wide.radiusX, wide.radiusY]).toEqual([80, 20]);
    const round = dragLayerRuler('radiusY', before, { x: 100, y: 120 }, { x: 100, y: 130 }, true);
    expect([round.radiusX, round.radiusY]).toEqual([30, 30]);
    const flat = dragLayerRuler('radiusX', before, { x: 150, y: 100 }, { x: 100, y: 100 }, false);
    expect(flat.radiusX).toBeGreaterThan(0);
  });
});

describe('canvas resize', () => {
  it('moves with an extended canvas and scales with the picture', () => {
    const r = ruler({ kind: 'parallel', x: 10, y: 20, angle: 45 });
    expect(transformLayerRulerForResize(r, false, 5, -7, 2, 2)).toEqual({ ...r, x: 15, y: 13 });
    const scaled = transformLayerRulerForResize(r, true, 0, 0, 2, 1);
    expect([scaled.x, scaled.y]).toEqual([20, 20]);
    expect(scaled.angle).toBeCloseTo((Math.atan2(1, 2) * 180) / Math.PI);
  });

  it('keeps every point of an ellipse on it, also when the sides scale differently', () => {
    for (const angle of [0, 30, 90, 200]) {
      const r = ruler({ kind: 'concentric', x: 0, y: 0, angle, radiusX: 60, radiusY: 25 });
      const next = transformLayerRulerForResize(r, true, 0, 0, 2, 0.5);
      const [a, b] = [angle, next.angle].map((deg) => (deg * Math.PI) / 180);
      for (let i = 0; i < 12; i++) {
        const [u, v] = [60 * Math.cos(i), 25 * Math.sin(i)];
        const x = 2 * (u * Math.cos(a) - v * Math.sin(a));
        const y = 0.5 * (u * Math.sin(a) + v * Math.cos(a));
        const p = (x * Math.cos(b) + y * Math.sin(b)) / next.radiusX;
        const q = (y * Math.cos(b) - x * Math.sin(b)) / next.radiusY;
        expect(Math.hypot(p, q)).toBeCloseTo(1, 6);
      }
    }
  });
});

describe('collaboration', () => {
  it('sends changed rulers, and their removal by an undo', () => {
    let theirs = layer('a', null);
    const send = (before: LayerItem, after: LayerItem) => {
      const diff = diffWireLayerTrees([serializeLayerForWire(before)], [serializeLayerForWire(after)]);
      if (diff.kind !== 'single-update') throw new Error(diff.kind);
      theirs = applyRemoteLayerPatch(theirs, diff.patch, diff.clearedFields);
    };
    const mine = layer('a', null, [ruler({ id: 'r' })]);
    send(layer('a', null), mine);
    expect(theirs.rulers).toEqual(mine.rulers);
    send(mine, layer('a', null));
    expect(theirs.rulers).toBeUndefined();
  });

  it('keeps damaged rulers of a peer out', () => {
    const good = ruler();
    const bad = [
      null, 7, {}, { ...good, kind: 'curve' }, { ...good, scope: 'x' }, { ...good, x: NaN },
      { ...good, y: 1e300 }, { ...good, radiusX: '5' }, { ...good, id: 3 },
    ];
    expect(sanitizeLayerRulers([...bad, { ...good, extra: 'x' }])).toEqual([good]);
    expect(sanitizeLayerRulers({ length: 5 })).toEqual([]);
    expect(sanitizeLayerRulers(Array(5000).fill(good))).toHaveLength(1000);
  });
});

describe('layerRulerMenuItems', () => {
  const menu = (target: LayerItem) => {
    let rulers = target.rulers ?? [];
    const change = vi.fn((_id: string, fn: (prev: LayerRuler[]) => LayerRuler[]) => {
      rulers = fn(rulers);
    });
    const items = layerRulerMenuItems(target, size, change, (s) => s);
    const click = (id: string) => items.find((i) => i.id === `ruler-layer-${id}`)!.onClick!();
    return { items, click, get: () => rulers };
  };

  it('adds, switches and removes rulers', () => {
    const m = menu(layer('a', null));
    m.click('add-radial');
    m.click('add-guide-vertical');
    expect(m.get().map((r) => [r.kind, r.angle, r.x, r.y])).toEqual([
      ['radial', 0, 500, 400],
      ['guide', 90, 500, 400],
    ]);
    const next = menu(layer('a', null, m.get()));
    next.click('snap');
    next.click('scope-all');
    expect(next.get().every((r) => !r.snapEnabled && r.scope === 'all' && r.visible)).toBe(true);
    next.click('remove');
    expect(next.get()).toEqual([]);
  });

  it('is off for locked layers, and switches are off without rulers', () => {
    const locked = menu({ ...layer('a', null, [ruler()]), locked: true });
    expect(locked.items.every((i) => i.disabled || i.divider)).toBe(true);
    const full = menu(layer('a', null, Array(MAX_LAYER_RULERS).fill(ruler()))).items;
    expect(full.find((i) => i.id === 'ruler-layer-add-radial')?.disabled).toBe(true);
    const enabled = menu(layer('a', null)).items.filter((i) => !i.disabled && !i.divider);
    expect(enabled.map((i) => i.id).every((id) => id.includes('-add-'))).toBe(true);
  });
});
