import { CanvasDimensions, LayerItem, MenuItem } from '../types/editor';
import { LayerRuler, LayerRulerKind } from '../types/perspective';
import { MAX_LAYER_RULERS, createLayerRuler } from './layerRulers';

/** Menu items that change the rulers of the active layer. */
export function layerRulerMenuItems(
  layer: LayerItem | undefined,
  dimensions: CanvasDimensions,
  changeRulers: (layerId: string, change: (rulers: LayerRuler[]) => LayerRuler[]) => void,
  t: (text: string) => string
): MenuItem[] {
  if (!layer) return [];
  const rulers = layer.rulers ?? [];
  const isLocked = layer.locked;
  const hasNone = isLocked || rulers.length === 0;
  const add = (id: string, label: string, kind: LayerRulerKind, angle = 0): MenuItem => ({
    id: `ruler-layer-add-${id}`,
    label,
    disabled: isLocked || rulers.length >= MAX_LAYER_RULERS,
    onClick: () => {
      const ruler = createLayerRuler(kind, dimensions, angle);
      changeRulers(layer.id, (prev) => [...prev, ruler]);
    },
  });
  const set = (id: string, label: string, patch: Partial<LayerRuler>, checked: boolean): MenuItem => ({
    id: `ruler-layer-${id}`,
    label,
    checked,
    disabled: hasNone,
    onClick: () => changeRulers(layer.id, (prev) => prev.map((r) => ({ ...r, ...patch }))),
  });
  const toggle = (id: string, label: string, key: 'visible' | 'snapEnabled' | 'locked') => {
    const isOn = rulers.some((r) => r[key]);
    return set(id, label, { [key]: !isOn }, isOn);
  };
  const scope = (value: LayerRuler['scope'], label: string) =>
    set(`scope-${value}`, label, { scope: value }, rulers.some((r) => r.scope === value));
  const divider = (id: string): MenuItem => ({
    id: `ruler-layer-div-${id}`,
    label: '',
    divider: true,
  });
  return [
    add('radial', t('Add Radial Ruler'), 'radial'),
    add('parallel', t('Add Parallel Ruler'), 'parallel'),
    add('concentric', t('Add Concentric Ruler'), 'concentric'),
    add('guide-horizontal', t('Add Horizontal Guide'), 'guide'),
    add('guide-vertical', t('Add Vertical Guide'), 'guide', 90),
    divider('state'),
    toggle('visible', t('Show Rulers of Layer'), 'visible'),
    toggle('snap', t('Snap to Rulers of Layer'), 'snapEnabled'),
    toggle('lock', t('Lock Rulers of Layer'), 'locked'),
    divider('scope'),
    scope('layer', t('Use on This Layer')),
    scope('folder', t('Use in the Same Folder')),
    scope('all', t('Use on All Layers')),
    divider('remove'),
    {
      id: 'ruler-layer-remove',
      label: t('Remove Rulers of Layer'),
      danger: true,
      disabled: hasNone,
      onClick: () => changeRulers(layer.id, () => []),
    },
  ];
}
