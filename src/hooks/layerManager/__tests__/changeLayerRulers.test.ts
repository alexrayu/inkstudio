import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import type { LayerItem } from '../../../types/editor';

vi.mock('react', async (importOriginal) =>
  (await import('../../../utils/__tests__/hookRunner')).mockReact(await importOriginal())
);
const native = vi.hoisted(() => ({ calls: [] as Array<{ cmd: string; args: Record<string, unknown> }> }));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
    native.calls.push({ cmd, args });
    return cmd === 'native_engine_is_active' ? true : null;
  },
}));

import { initNativeEngineBridge, resizeNativeCanvas } from '../../../utils/nativeEngineBridge';
import { createLayerRuler } from '../../../utils/layerRulers';
import { renderHook, resetHooks } from '../../../utils/__tests__/hookRunner';
import { useLayerPropertiesAndMasks } from '../useLayerPropertiesAndMasks';

const size = { width: 400, height: 300 };
const layer = (id: string, locked = false) => ({ id, name: id, type: 'raster', locked }) as LayerItem;

function mount() {
  resetHooks();
  const ctx = {
    layersRef: { current: [layer('a'), layer('locked', true)] },
    activeSessionIdRef: { current: 'doc' },
    setLayers: vi.fn(),
  };
  const api = renderHook(() =>
    useLayerPropertiesAndMasks(ctx as unknown as Parameters<typeof useLayerPropertiesAndMasks>[0], {
      updateLayerThumbnail: vi.fn(),
    })
  );
  return { ...ctx, ...api };
}
const sent = (name: string) => native.calls.filter((c) => c.cmd.endsWith(name));
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

beforeEach(async () => {
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
  await initNativeEngineBridge();
  native.calls = [];
});
afterEach(() => vi.unstubAllGlobals());

it('changes the rulers in the app and in the engine, as an undo step', async () => {
  const { changeLayerRulers, layersRef } = mount();
  const ruler = createLayerRuler('radial', size);
  changeLayerRulers('a', (rulers) => [...rulers, ruler]);
  await settle();
  expect(layersRef.current[0].rulers).toEqual([ruler]);
  const { args } = sent('update_layer')[0];
  expect(args).toMatchObject({ layerId: 'a', patch: { rulers: [ruler], recordHistory: true } });

  // The engine gets an empty list, a missing one would change nothing there
  changeLayerRulers('a', () => []);
  await settle();
  expect(sent('update_layer')[1].args).toMatchObject({ patch: { rulers: [] } });
});

it('leaves locked layers alone and keeps all rulers of a merged layer', async () => {
  const { changeLayerRulers, layersRef } = mount();
  changeLayerRulers('locked', () => [createLayerRuler('radial', size)]);
  changeLayerRulers('a', () => Array(500).fill(createLayerRuler('radial', size)));
  await settle();
  expect(layersRef.current[1].rulers).toBeUndefined();
  expect(layersRef.current[0].rulers).toHaveLength(500);
  expect(sent('update_layer')).toHaveLength(1);
});

it('sends moved rulers with a canvas resize', async () => {
  const rulers = [createLayerRuler('guide', size)];
  await resizeNativeCanvas({ docId: 'doc', dimensions: size, movedLayers: [{ ...layer('a'), rulers }] });
  expect(sent('resize_canvas')[0].args.contents).toMatchObject([{ layerId: 'a', rulers }]);
});
