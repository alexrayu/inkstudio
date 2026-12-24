import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type React from 'react';
import type { LayerItem } from '../../../types/editor';

vi.mock('react', async (importOriginal) =>
  (await import('../../../utils/__tests__/hookRunner')).mockReact(await importOriginal())
);
const easyFill = vi.hoisted(() => vi.fn(async () => ({ modified: false })));
vi.mock('../../../utils/nativeEngineBridge', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  nativeEasyFillDoc: easyFill,
}));

import { toolStoreActions, useToolStore } from '../../../stores';
import { renderHook, resetHooks } from '../../../utils/__tests__/hookRunner';
import { useShapeAndFillTools, type UseShapeAndFillToolsParams } from '../useShapeAndFillTools';

type PtEvent = React.PointerEvent<HTMLElement> & { x: number; y: number };
const ev = (x: number, y: number, type = 'pointermove') =>
  ({ x, y, type, pointerId: 1, preventDefault() {}, currentTarget: {} }) as unknown as PtEvent;

const activeLayer = {
  id: 'flats',
  name: 'Flats',
  type: 'raster',
  visible: true,
  locked: false,
  opacity: 1,
} as LayerItem;

const render = () =>
  renderHook(() =>
    useShapeAndFillTools({
      dimensions: { width: 100, height: 100, dpi: 300 },
      colorMode: 'color',
      layers: [activeLayer],
      activeLayer,
      activeLayerId: activeLayer.id,
      selection: null,
      isLayerEffectivelyVisible: () => true,
      getCanvasCoords: (e: PtEvent) => ({ x: e.x, y: e.y }),
    } as unknown as UseShapeAndFillToolsParams)
  );

function stroke(upType = 'pointerup') {
  render().handleShapeFillPointerDown(ev(10, 10), { x: 10, y: 10 });
  render().handleShapeFillPointerMove(ev(30, 10));
  const preview = render().lassoFillPreview;
  render().handleShapeFillPointerUp(ev(30, 10, upType), { x: 30, y: 10 });
  return preview;
}

describe('Easy Fill Brush', () => {
  const initial = useToolStore.getState();

  beforeEach(() => {
    resetHooks();
    easyFill.mockClear();
    vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {} });
    toolStoreActions.selectTool('easy-fill');
    toolStoreActions.updateFillSettings({ brushSize: 20 });
    useToolStore.setState({ primaryColor: '#ff8800', isTransparentColor: false });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    useToolStore.setState(initial);
  });

  it('shows the trail while dragging and fills once on release', () => {
    const preview = stroke();
    expect(preview).toMatchObject({ mode: 'easy-fill', brushSize: 20, color: '#ff8800' });
    expect(preview!.points).toHaveLength(2);
    expect(render().lassoFillPreview).toBeNull();
    expect(easyFill).toHaveBeenCalledTimes(1);
    expect((easyFill.mock.calls[0] as unknown[])[0]).toMatchObject({
      points: [[10, 10], [30, 10]],
      brushRadius: 10,
      color: '#ff8800',
      layerId: 'flats',
      detail: 8,
    });
  });

  it('erases the crossed areas with transparent ink', () => {
    useToolStore.setState({ isTransparentColor: true });
    expect(stroke()!.isTransparentInk).toBe(true);
    expect((easyFill.mock.calls[0] as unknown[])[0]).toMatchObject({ color: '#00000000' });
  });

  it('does nothing when the stroke is canceled', () => {
    stroke('pointercancel');
    expect(easyFill).not.toHaveBeenCalled();
  });
});
