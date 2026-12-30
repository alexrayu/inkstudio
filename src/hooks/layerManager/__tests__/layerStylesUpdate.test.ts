import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { LayerItem, LayerStyles } from '../../../types/editor';

vi.mock('react', async (importOriginal) =>
  (await import('../../../utils/__tests__/hookRunner')).mockReact(await importOriginal())
);
const updates = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('../../../utils/nativeEngineBridge', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  updateNativeLayer: async (_doc: string, _layer: string, patch: (typeof updates)[number]) => {
    updates.push(patch);
    return null;
  },
}));

import { renderHook, resetHooks } from '../../../utils/__tests__/hookRunner';
import { useLayerPropertiesAndMasks } from '../useLayerPropertiesAndMasks';

const stroke = (size: number): LayerStyles => ({
  stroke: { enabled: true, size, color: '#ff0000', position: 'outside', opacity: 1 },
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

function mount(patch: Partial<LayerItem>) {
  resetHooks();
  const layersRef = { current: [{ id: 'a', type: 'raster', ...patch }, { id: 'b' }] as LayerItem[] };
  const ctx = {
    layersRef,
    activeLayerIdRef: { current: 'a' },
    activeSessionIdRef: { current: 'doc' },
    selectedLayerIdsRef: { current: [] },
    setLayers: () => {},
    setActiveLayerId: () => {},
  } as unknown as Parameters<typeof useLayerPropertiesAndMasks>[0];
  const { updateLayerStyles } = renderHook(() =>
    useLayerPropertiesAndMasks(ctx, { updateLayerThumbnail: () => {} } as never)
  );
  return { layersRef, updateLayerStyles };
}

beforeEach(() => {
  updates.length = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
});

it('sends a dragged slider as one undo step without the values in between', async () => {
  const api = mount({ styles: stroke(1) });
  for (let size = 2; size <= 30; size++) api.updateLayerStyles('a', stroke(size));
  expect(api.layersRef.current[0].styles).toEqual(stroke(30));
  await settle();
  expect(updates.length).toBeLessThan(5);
  expect(updates[updates.length - 1]).toMatchObject({ styles: stroke(30) });
  for (const update of updates) {
    expect(update).toMatchObject({ recordHistory: true, coalesceKey: 'styles:a:stroke.size' });
  }
});

it('keeps an undo step for every setting, switch and reset', async () => {
  const api = mount({ styles: stroke(1) });
  const edit = (patch: object) => {
    const { stroke: old } = api.layersRef.current[0].styles!;
    api.updateLayerStyles('a', { stroke: { ...old!, ...patch } });
  };
  edit({ size: 20 });
  edit({ opacity: 0.5 });
  edit({ size: 25 });
  edit({ enabled: false });
  edit({ enabled: true });
  edit({ size: 4, opacity: 1 });
  // Nothing changed: no step, and Redo stays
  edit({ size: 4 });
  await settle();
  expect(updates.map((u) => u.coalesceKey)).toEqual([
    'styles:a:stroke.size',
    'styles:a:stroke.opacity',
    'styles:a:stroke.size',
    undefined,
    undefined,
    undefined,
  ]);
});

it('leaves locked layers and folders alone', async () => {
  for (const patch of [{ locked: true }, { type: 'folder' as const }]) {
    const api = mount(patch);
    api.updateLayerStyles('a', stroke(4));
    expect(api.layersRef.current[0].styles).toBeUndefined();
  }
  await settle();
  expect(updates).toEqual([]);
});
