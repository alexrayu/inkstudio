import type { ComponentProps, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LayerItem, LayerStyles } from '../../types/editor';
import { ALL_DOCK_PANEL_IDS, WorkspaceLayout } from '../../types/workspace';
import { useWorkspaceStore, workspaceStoreActions } from '../../stores';
import {
  WORKSPACE_STORAGE_KEY,
  createDefaultPersistedWorkspace,
  findFloatingPanelLocation,
  findPanelLocation,
  getPresetLayout,
  loadWorkspaceState,
  removePanelFromLayout,
} from '../../utils/workspacePresets';

type Button = { disabled?: boolean; active?: boolean; title?: string; onClick: () => void };
type Slider = { value: number; onChange: (value: number) => void };
const shown = vi.hoisted(() => ({
  effects: {} as Record<string, unknown>,
  sliders: {} as Record<string, unknown>,
  resets: [] as unknown[],
}));
vi.mock('../ui', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  IconButton: (props: Button & { 'data-testid'?: string }): ReactNode => {
    const id = props['data-testid']?.replace('layer-effect-', '');
    if (id) shown.effects[id] = props;
    if (props.title === 'Reset Category') shown.resets.push(props);
    return null;
  },
  ScrubSlider: (props: Slider & { label: string }): ReactNode => {
    shown.sliders[props.label] = props;
    return null;
  },
}));

import { LayerPropertyPanel } from '../LayerPropertyPanel';

const layer = (patch: Partial<LayerItem> = {}): LayerItem => ({
  id: 'layer',
  name: 'layer',
  type: 'raster',
  visible: true,
  opacity: 1,
  blendMode: 'normal',
  locked: false,
  parentId: null,
  ...patch,
});

const sections = (html: string) =>
  [...html.matchAll(/data-testid="layer-property-([a-z-]+)"/g)]
    .map((m) => m[1])
    .filter((id) => id !== 'panel');

function render(patch: Partial<LayerItem>, props: Partial<ComponentProps<typeof LayerPropertyPanel>> = {}) {
  shown.effects = {};
  shown.sliders = {};
  shown.resets = [];
  const html = renderToStaticMarkup(
    <LayerPropertyPanel
      layers={[layer(patch)]}
      activeLayerId="layer"
      onSetToneSettings={vi.fn()}
      {...props}
    />
  );
  return {
    html,
    effects: shown.effects as Record<string, Button>,
    sliders: shown.sliders as Record<string, Slider>,
    resets: shown.resets as Button[],
  };
}

const STYLES: LayerStyles = {
  stroke: { enabled: true, size: 7, color: '#ff0000', position: 'inside', opacity: 0.5 },
  outerGlow: { enabled: false, color: '#ffe600', opacity: 1, blur: 5, spread: 0 },
};

describe('LayerPropertyPanel', () => {
  it('shows only the settings of the effects that are on', () => {
    expect(sections(render({}).html)).toEqual([]);
    expect(sections(render({ styles: STYLES }).html)).toEqual(['border']);
    const all = render({
      styles: {
        stroke: STYLES.stroke,
        dropShadow: { enabled: true, color: '#000000', opacity: 1, angle: 0, distance: 1, blur: 1, spread: 0 },
        outerGlow: { ...STYLES.outerGlow!, enabled: true },
      },
      toneEnabled: true,
      layerColorEnabled: true,
      expressionColor: 'gray',
    });
    expect(sections(all.html)).toEqual([
      'border', 'tone', 'layer-color', 'expression-color', 'shadow', 'glow',
    ]);
    expect(Object.values(all.effects).every((e) => e.active !== false)).toBe(true);
  });

  it('changes one style and keeps the others', () => {
    const onUpdateLayerStyles = vi.fn();
    const { effects, sliders, resets } = render({ styles: STYLES }, { onUpdateLayerStyles });
    const last = () => onUpdateLayerStyles.mock.lastCall as [string, LayerStyles];

    sliders.Width.onChange(12);
    expect(last()).toEqual(['layer', { ...STYLES, stroke: { ...STYLES.stroke, size: 12 } }]);
    sliders.Opacity.onChange(25);
    expect(last()[1].stroke!.opacity).toBe(0.25);
    // Switching off keeps the settings for the next time
    effects.border.onClick();
    expect(last()[1]).toEqual({ ...STYLES, stroke: { ...STYLES.stroke, enabled: false } });
    effects.glow.onClick();
    expect(last()[1]).toEqual({ ...STYLES, outerGlow: { ...STYLES.outerGlow, enabled: true } });
    resets[0].onClick();
    expect(last()[1].stroke).toEqual({
      enabled: true, size: 4, color: '#ffffff', position: 'outside', opacity: 1,
    });
  });

  it('cannot be changed while the layer or its folder is locked', () => {
    const open = render({ styles: STYLES });
    expect(open.effects.border.disabled).toBe(false);
    expect(open.html).not.toContain('inert');
    const folder = layer({ id: 'folder', type: 'folder', locked: true });
    for (const locked of [
      render({ styles: STYLES, locked: true }),
      render({}, { layers: [layer({ styles: STYLES, parentId: 'folder' }), folder] }),
    ]) {
      expect(Object.values(locked.effects).every((e) => e.disabled)).toBe(true);
      expect(locked.effects.border.title).not.toBe('Border Effect');
      // The settings stay readable
      expect(sections(locked.html)).toEqual(['border']);
      expect(locked.html).toContain('inert');
    }
  });

  it('switches tone, layer color and expression color', () => {
    const handlers = {
      onToggleTone: vi.fn(),
      onToggleLayerColor: vi.fn(),
      onSetLayerExpressionColor: vi.fn(),
    };
    const off = render({}, handlers).effects;
    off.tone.onClick();
    off['layer-color'].onClick();
    off['expression-color'].onClick();
    render({ expressionColor: 'monochrome' }, handlers).effects['expression-color'].onClick();
    expect(handlers.onToggleTone).toHaveBeenCalledWith('layer');
    expect(handlers.onToggleLayerColor).toHaveBeenCalledWith('layer');
    expect(handlers.onSetLayerExpressionColor.mock.calls).toEqual([
      ['layer', 'gray'],
      ['layer', 'color'],
    ]);
  });

  it.each([
    ['raster', []],
    ['text', []],
    ['adjustment', ['border', 'shadow', 'glow']],
    ['folder', ['border', 'tone', 'layer-color', 'expression-color', 'shadow', 'glow']],
  ] as const)('disables what a %s layer cannot have', (type, disabled) => {
    const { effects, html } = render({ type, styles: STYLES, toneEnabled: true });
    expect(Object.keys(effects).filter((id) => effects[id].disabled)).toEqual(disabled);
    if (type === 'folder') expect(sections(html)).toEqual([]);
  });

  it('is empty without a document', () => {
    expect(render({}, { hasOpenDocument: false }).effects).toEqual({});
  });
});

describe('Layer Property in saved workspaces', () => {
  const storage = new Map<string, string>();
  const stackOf = (layout: WorkspaceLayout) => {
    const loc = findPanelLocation(layout, 'layers')!;
    return [...layout.leftDocks, ...layout.rightDocks].find((c) => c.id === loc.colId)!.groups;
  };
  const without = (layout: WorkspaceLayout) => removePanelFromLayout(layout, 'layer-property');
  const load = (state: object) => {
    storage.set(
      WORKSPACE_STORAGE_KEY,
      JSON.stringify({
        ...createDefaultPersistedWorkspace(),
        migratedPanels: ['info', 'studio-3d', 'materials-3d', 'objects-3d'],
        ...state,
      })
    );
    return loadWorkspaceState();
  };

  beforeEach(() => {
    storage.clear();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
  });

  it('is part of every preset', () => {
    for (const id of ['default-illustration', 'manga-studio', 'clip-studio', 'photoshop-studio', 'minimalist-tablet', 'animate-studio', 'toonz-studio'] as const) {
      expect(findPanelLocation(getPresetLayout(id), 'layer-property'), id).not.toBeNull();
    }
    expect(ALL_DOCK_PANEL_IDS).toContain('layer-property');
  });

  it('comes in above the layers and leaves the rest as it was', () => {
    const old = without(getPresetLayout('clip-studio'));
    const saved = { id: 'mine', name: 'Mine', layout: old };
    const state = load({ layout: old, savedCustomLayout: old, savedWorkspaces: [saved] });
    for (const layout of [state.layout, state.savedCustomLayout!, state.savedWorkspaces![0].layout]) {
      const groups = stackOf(layout);
      expect(groups.map((g) => g.activePanelId)).toEqual(['navigator', 'layer-property', 'layers']);
      expect(groups[0].heightRatio).toBeCloseTo(stackOf(old)[0].heightRatio);
      expect(groups[1].heightRatio + groups[2].heightRatio).toBeCloseTo(stackOf(old)[1].heightRatio);
      expect(layout.leftDocks).toMatchObject(old.leftDocks);
    }
    expect(state.migratedPanels).toContain('layer-property');
  });

  it('gives the height back when it is closed, however often', () => {
    workspaceStoreActions.applyPreset('clip-studio');
    workspaceStoreActions.togglePanelVisibility('layer-property');
    const heights = () => stackOf(useWorkspaceStore.getState().layout).map((g) => g.heightRatio);
    const closed = heights();
    for (let i = 0; i < 5; i++) {
      workspaceStoreActions.focusOrOpenPanel('layer-property');
      expect(heights()).toHaveLength(closed.length + 1);
      workspaceStoreActions.togglePanelVisibility('layer-property');
      heights().forEach((h, n) => expect(h).toBeCloseTo(closed[n]));
    }
  });

  it('becomes a tab behind the layers where these are low or in a closed column', () => {
    for (const id of ['default-illustration', 'photoshop-studio', 'minimalist-tablet'] as const) {
      const { layout } = load({ layout: without(getPresetLayout(id)) });
      const loc = findPanelLocation(layout, 'layer-property')!;
      expect(loc.groupId).toBe(findPanelLocation(layout, 'layers')!.groupId);
      expect(stackOf(layout).find((g) => g.id === loc.groupId)!.activePanelId).toBe('layers');
    }
  });

  it('is not added without the layers, and not a second time after it was closed', () => {
    const noLayers = removePanelFromLayout(without(getPresetLayout('clip-studio')), 'layers');
    expect(findPanelLocation(load({ layout: noLayers }).layout, 'layer-property')).toBeNull();
    const closed = without(getPresetLayout('clip-studio'));
    const { layout } = load({ layout: closed, migratedPanels: ['layer-property'] });
    expect(findPanelLocation(layout, 'layer-property')).toBeNull();
  });

  it('leaves the tab in front and collapsed panels as they were', () => {
    const base = without(getPresetLayout('default-illustration'));
    const { colId, groupId } = findPanelLocation(base, 'layers')!;
    const old = {
      ...base,
      rightDocks: base.rightDocks.map((c) => ({
        ...c,
        groups: c.groups.map((g) =>
          g.id === groupId ? { ...g, activePanelId: 'history' as const, collapsed: true } : g
        ),
      })),
    };
    const { layout } = load({ layout: old });
    expect(findPanelLocation(layout, 'layer-property')).toMatchObject({ colId, groupId });
    expect(stackOf(layout).find((g) => g.id === groupId)).toMatchObject({
      activePanelId: 'history',
      collapsed: true,
    });
  });

  it('opens the closed column of the layers at the first click', () => {
    workspaceStoreActions.applyPreset('clip-studio');
    workspaceStoreActions.togglePanelVisibility('layer-property');
    const { colId } = findPanelLocation(useWorkspaceStore.getState().layout, 'layers')!;
    workspaceStoreActions.toggleColumnCollapsed(colId!, true);
    workspaceStoreActions.focusOrOpenPanel('layer-property');
    const { layout } = useWorkspaceStore.getState();
    const loc = findPanelLocation(layout, 'layer-property')!;
    const col = layout.rightDocks.find((c) => c.id === loc.colId)!;
    expect(col.collapsed).toBe(false);
    expect(col.groups.find((g) => g.id === loc.groupId)!.activePanelId).toBe('layer-property');
  });

  it('comes with workspace files of older versions, but stays closed in new ones', () => {
    workspaceStoreActions.applyPreset('clip-studio');
    workspaceStoreActions.togglePanelVisibility('layer-property');
    const file = workspaceStoreActions.exportWorkspaceBundleJson();
    const old = JSON.parse(file);
    delete old.migratedPanels;
    const open = (json: string) => {
      expect(workspaceStoreActions.importWorkspaceBundleJson(json).ok).toBe(true);
      return findPanelLocation(useWorkspaceStore.getState().layout, 'layer-property');
    };
    expect(open(file)).toBeNull();
    expect(open(JSON.stringify(old))).not.toBeNull();
  });

  it('opens in front from wherever it is', () => {
    const active = () => {
      const { layout } = useWorkspaceStore.getState();
      const loc = findPanelLocation(layout, 'layer-property');
      return stackOf(layout).find((g) => g.id === loc?.groupId)?.activePanelId;
    };
    // Tab behind the layers, then closed, then next to floating layers
    workspaceStoreActions.applyPreset('photoshop-studio');
    workspaceStoreActions.focusOrOpenPanel('layer-property');
    expect(active()).toBe('layer-property');
    workspaceStoreActions.togglePanelVisibility('layer-property');
    expect(active()).toBeUndefined();
    workspaceStoreActions.focusOrOpenPanel('layer-property');
    expect(active()).toBe('layer-property');

    workspaceStoreActions.togglePanelVisibility('layer-property');
    workspaceStoreActions.detachPanel('layers');
    workspaceStoreActions.focusOrOpenPanel('layer-property');
    const { layout } = useWorkspaceStore.getState();
    const { floatingId } = findFloatingPanelLocation(layout, 'layer-property')!;
    expect(layout.floatingPanels!.find((f) => f.id === floatingId)).toMatchObject({
      panelIds: ['layers', 'layer-property'],
      activePanelId: 'layer-property',
    });
  });
});
