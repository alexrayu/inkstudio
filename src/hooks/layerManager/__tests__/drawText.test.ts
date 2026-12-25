import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DocumentTab, LayerItem, TextLayerData } from '../../../types/editor';

vi.mock('react', async (importOriginal) =>
  (await import('../../../utils/__tests__/hookRunner')).mockReact(await importOriginal())
);
const native = vi.hoisted(() => ({
  calls: [] as string[],
  loadFont: () => {},
  /** Holds the pixels of a drawing back until it resolves. */
  pixels: Promise.resolve(),
}));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (cmd: string, args: { recordHistory?: boolean }) => {
    if (cmd.endsWith('is_active')) return true;
    if (cmd === 'private_fonts_list') {
      return Array.from({ length: 20 }, (_, i) => ({
        id: `f${i}`,
        size: 9,
        faces: [{ index: 0, family: `F${i}`, names: [`F${i}`], weight: '400', stretch: '100%', italic: false, installed: false }],
      }));
    }
    if (cmd === 'private_fonts_read') {
      return new Promise((resolve) => {
        native.loadFont = () => resolve(new ArrayBuffer(4));
      });
    }
    if (cmd.endsWith('clear_layer')) native.calls.push(args.recordHistory ? 'with undo step' : 'draw');
    if (cmd.endsWith('ingest_dirty_rect')) {
      await native.pixels;
      native.calls.push('pixels');
    }
    if (cmd.endsWith('resize_canvas')) native.calls.push('resize');
    return cmd.endsWith('create_document') ? { id: 'doc' } : null;
  },
}));
const drawn = vi.hoisted(() => [] as string[]);
vi.mock('../../../utils/mangaTextEngine', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  computeMangaTextLayout: () => ({ width: 100, height: 40 }),
  renderMangaTextToCanvas: (_ctx: unknown, text: string) => drawn.push(text),
}));

import { useDocumentStore } from '../../../stores';
import {
  initNativeEngineBridge,
  runSerializedNativeCollabOp,
  whenNativeCollabOpsIdle,
} from '../../../utils/nativeEngineBridge';
import { loadPrivateFontList } from '../../../utils/privateFonts';
import { renderHook, resetHooks } from '../../../utils/__tests__/hookRunner';
import { useLayerCollabSync } from '../useLayerCollabSync';
import { useLayerResize } from '../useLayerResize';

let fontIndex = 0;
let ink = 0;
const textData = (text: string, fontFamily = `F${fontIndex}`) =>
  ({ text, x: 0, y: 0, fontSize: 20, fontFamily }) as TextLayerData;
const textLayer = (data: TextLayerData) =>
  ({ id: 't', name: 'T', type: 'text', visible: true, opacity: 1, blendMode: 'normal', textData: data }) as LayerItem;
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

function mount(layers: LayerItem[]) {
  resetHooks();
  const ctx = {
    layersRef: { current: layers },
    activeLayerIdRef: { current: 't' },
    activeSessionIdRef: { current: 'doc' as string | null },
    dimensionsRef: { current: { width: 400, height: 400, dpi: 72 } },
    thumbDebounceTimersRef: { current: new Map() },
    setLayers: (next: unknown) => {
      if (typeof next === 'function') next(ctx.layersRef.current);
    },
    setActiveLayerId: vi.fn(),
    setSelectedLayerIds: vi.fn(),
  };
  const typed = ctx as unknown as Parameters<typeof useLayerCollabSync>[0];
  return { ...ctx, ...renderHook(() => ({ ...useLayerCollabSync(typed), ...useLayerResize(typed) })) };
}

beforeEach(async () => {
  fontIndex += 1;
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
  vi.stubGlobal('FontFace', class {
    load = async () => this;
  });
  const context = {
    ...Object.fromEntries(['clearRect', 'save', 'restore', 'translate'].map((k) => [k, () => {}])),
    // No font differs from its substitute
    measureText: () => ({ width: 5 }),
    getImageData: () => ({ data: new Uint8ClampedArray(4).fill(ink) }),
  };
  vi.stubGlobal('document', { fonts: new Set(), createElement: () => ({ getContext: () => context }) });
  await initNativeEngineBridge();
  await loadPrivateFontList();
  native.calls = [];
  drawn.length = 0;
  ink = 0;
});
afterEach(() => {
  vi.unstubAllGlobals();
  useDocumentStore.reset();
});

it('draws the text of a peer at once and again when its font is loaded', async () => {
  const receive: Array<(api: ReturnType<typeof mount>) => void> = [
    (api) => api.syncRemoteDocument([textLayer(textData('new'))], 't', 'doc'),
    (api) => api.addRemoteLayer(textLayer(textData('new'))),
    (api) => api.applyRemoteLayerUpdate('t', { textData: textData('new') }),
    (api) => api.applyRemoteLayerTree([textLayer(textData('new'))] as never),
  ];
  for (const [i, send] of receive.entries()) {
    fontIndex += 1;
    native.calls = [];
    drawn.length = 0;
    send(mount(i < 2 ? [] : [textLayer(textData('old'))]));
    // What the peer sends next does not wait for the font
    await runSerializedNativeCollabOp(async () => {});
    await settle();
    expect([native.calls, drawn]).toEqual([['draw'], ['new']]);
    native.loadFont();
    await settle();
    expect([native.calls, drawn]).toEqual([['draw', 'draw'], ['new', 'new']]);
  }
});

it('leaves a text alone that is another one by the time its font is loaded', async () => {
  const changed: Array<[string, (api: ReturnType<typeof mount>) => void]> = [
    ['edited', (api) => (api.layersRef.current = [textLayer(textData('newer'))])],
    ['rasterized', (api) => (api.layersRef.current = [{ ...textLayer(textData('new')), type: 'raster' }])],
    ['deleted', (api) => (api.layersRef.current = [])],
    ['closed', (api) => (api.activeSessionIdRef.current = null)],
  ];
  for (const [name, change] of changed) {
    fontIndex += 1;
    native.calls = [];
    const api = mount([]);
    api.addRemoteLayer(textLayer(textData('new')));
    await whenNativeCollabOpsIdle();
    await settle();
    change(api);
    native.loadFont();
    await settle();
    expect(native.calls, name).toEqual(['draw']);
  }
});

it('also draws a text again in a tab that is not the active one', async () => {
  const api = mount([]);
  const layer = textLayer(textData('new'));
  api.addRemoteLayer(layer);
  await settle();
  api.activeSessionIdRef.current = 'other';
  api.layersRef.current = [];
  useDocumentStore.setState({ documents: [{ id: 'doc', layers: [layer] } as unknown as DocumentTab] });
  native.loadFont();
  await settle();
  expect(native.calls).toEqual(['draw', 'draw']);
});

it('keeps the pixels of a text on resize when its font is not here', async () => {
  const size = { width: 800, height: 800, dpi: 72 };
  mount([textLayer(textData('missing', 'Gone'))]).resizeCanvas(size);
  await settle();
  expect(native.calls).toEqual(['resize']);
  mount([textLayer(textData('added'))]).resizeCanvas(size);
  await settle();
  native.loadFont();
  await settle();
  expect([native.calls, drawn]).toEqual([['resize', 'resize', 'draw', 'draw'], ['added', 'added']]);
});

it('draws a text again only after the first drawing is complete', async () => {
  ink = 255;
  let release = () => {};
  native.pixels = new Promise((resolve) => {
    release = resolve;
  });
  mount([]).addRemoteLayer(textLayer(textData('new')));
  await settle();
  native.loadFont();
  await settle();
  expect(native.calls).toEqual(['draw']);
  release();
  await settle();
  expect(native.calls).toEqual(['draw', 'pixels', 'draw', 'pixels']);
});
