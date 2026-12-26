import type { ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';
import type { LayerItem, LayerStyles } from '../../types/editor';

const shown = vi.hoisted(() => ({
  toggle: null as null | { checked: boolean; onChange: () => void },
  width: null as null | { value: number; max: number; onChange: (value: number) => void },
}));
vi.mock('../ui', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  SectionDisclosure: ({ children, summary }: { children: unknown; summary?: string }) => (
    <section data-summary={summary}>{children as never}</section>
  ),
  ToggleSwitch: (props: { label: string } & NonNullable<typeof shown.toggle>) => {
    if (props.label === 'Border Effect') shown.toggle = props;
    return null;
  },
  ScrubSlider: (props: { label?: string } & NonNullable<typeof shown.width>) => {
    if (props.label === 'Width') shown.width = props;
    return null;
  },
}));
const native = vi.hoisted(() => ({ update: vi.fn(async (..._args: unknown[]) => null) }));
vi.mock('../../utils/nativeEngineBridge', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  updateNativeLayer: native.update,
}));

import { useLayerPropertiesAndMasks } from '../../hooks/layerManager/useLayerPropertiesAndMasks';
import { LayerBorderControl } from '../LayerBorderControl';
import { RightSidebar } from '../RightSidebar';

const layer = (type: LayerItem['type'], styles?: LayerStyles): LayerItem => ({
  id: 'layer',
  name: 'layer',
  type,
  visible: true,
  opacity: 1,
  blendMode: 'normal',
  locked: false,
  parentId: null,
  styles,
});

beforeEach(() => {
  shown.toggle = shown.width = null;
  native.update.mockClear();
});

it('changes the stroke and keeps the other styles', () => {
  const onChange = vi.fn();
  const outerGlow = { enabled: true, color: '#ffe600', opacity: 1, blur: 5, spread: 0 };
  renderToStaticMarkup(<LayerBorderControl styles={{ outerGlow }} onChange={onChange} />);
  expect([shown.toggle!.checked, shown.width]).toEqual([false, null]);
  shown.toggle!.onChange();
  const on: LayerStyles = onChange.mock.lastCall![0];
  expect(on).toEqual({
    outerGlow,
    stroke: { enabled: true, size: 4, color: '#ffffff', position: 'outside', opacity: 1 },
  });

  const inside: LayerStyles = { ...on, stroke: { ...on.stroke!, size: 11.8, position: 'inside' } };
  const html = renderToStaticMarkup(<LayerBorderControl styles={inside} onChange={onChange} />);
  expect(html).toContain('data-summary="11.8 px"');
  expect(html).toContain('value="#ffffff"');
  expect([shown.width!.value, shown.width!.max]).toEqual([11.8, 100]);
  shown.width!.onChange(20.04);
  expect(onChange.mock.lastCall![0]).toEqual({ outerGlow, stroke: { ...inside.stroke, size: 20 } });
  shown.toggle!.onChange();
  expect(onChange.mock.lastCall![0].stroke).toEqual({ ...inside.stroke, enabled: false });
});

it.each([
  ['raster', true],
  ['text', true],
  ['folder', true],
  ['frame-folder', true],
  ['adjustment', false],
] as const)('offers the border effect for a %s layer: %s', (type, offered) => {
  const onUpdateLayerStyles = vi.fn();
  const props = {
    embeddedSection: 'layers',
    hasOpenDocument: true,
    layers: [layer(type)],
    activeLayerId: 'layer',
    historyList: [],
    colorHistory: [],
    onUpdateLayerStyles,
  } as unknown as ComponentProps<typeof RightSidebar>;
  const html = renderToStaticMarkup(<RightSidebar {...props} />);
  expect(html.includes('layer-border-control')).toBe(offered);
  shown.toggle?.onChange();
  expect(onUpdateLayerStyles.mock.calls.map(([id, styles]) => [id, styles.stroke.enabled])).toEqual(
    offered ? [['layer', true]] : []
  );
});

it.each([
  ['raster', 1],
  ['folder', 1],
  ['frame-folder', 1],
  ['adjustment', 0],
] as const)('stores the styles of a %s layer', (type, updates) => {
  const layersRef = { current: [layer(type)] };
  let api!: ReturnType<typeof useLayerPropertiesAndMasks>;
  const Harness = () => {
    const context = { layersRef, activeSessionIdRef: { current: 'doc' }, setLayers: vi.fn() };
    api = useLayerPropertiesAndMasks(
      context as unknown as Parameters<typeof useLayerPropertiesAndMasks>[0],
      { updateLayerThumbnail: vi.fn() }
    );
    return null;
  };
  renderToStaticMarkup(<Harness />);
  const styles = { stroke: { enabled: true, size: 4, color: '#ff0000', position: 'outside', opacity: 1 } } as const;
  api.updateLayerStyles('layer', styles);
  expect(layersRef.current[0].styles).toEqual(updates ? styles : undefined);
  expect(native.update).toHaveBeenCalledTimes(updates);
  if (updates) expect(native.update.mock.calls[0][2]).toMatchObject({ styles, recordHistory: true });
});
