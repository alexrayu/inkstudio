import React, { useCallback, useState } from 'react';
import {
  Contrast,
  Grip,
  PaintBucket,
  Plus,
  RotateCcw,
  Square,
  SquareStack,
  Sun,
  X,
} from '../icons';
import {
  ExpressionColor,
  LayerItem,
  LayerStyleDropShadow,
  LayerStyleOuterGlow,
  LayerStyleStroke,
  LayerStyles,
  isFolderLikeLayer,
} from '../types/editor';
import type { RightSidebarProps } from './RightSidebar';
import { ToneSettingsPanel } from './tone/ToneSettingsPanel';
import { toggleToneMove, useToneMoveStore } from '../stores/useToneMoveStore';
import {
  LayerTintSwatch,
  addLayerTintSwatch,
  isSameTintSwatchPair,
  loadLayerTintSwatches,
  removeLayerTintSwatch,
  saveLayerTintSwatches,
} from '../utils/layerTintSwatches';
import {
  displayLayerName,
  getEffectiveLockReason,
  getLockToastMessage,
} from '../hooks/layerManager/layerTreeOps';
import { IconButton, ScrubSlider, SegmentedControl } from './ui';
import { useI18n } from '../i18n';

export type LayerPropertyPanelProps = Pick<
  RightSidebarProps,
  | 'layers'
  | 'activeLayerId'
  | 'hasOpenDocument'
  | 'onUpdateLayerStyles'
  | 'onToggleTone'
  | 'onSetToneSettings'
  | 'onToggleLayerColor'
  | 'onSetLayerColor'
  | 'onSetLayerSubColor'
  | 'onSetLayerExpressionColor'
  | 'onSetLayerMonoThreshold'
  | 'onSetLayerMonoExpressMode'
  | 'onApplyExpressionColor'
  | 'onApplyLayerColor'
>;

/** Widest stroke, in pixels. */
export const MAX_STROKE_SIZE = 100;

export const DEFAULT_STROKE: LayerStyleStroke = {
  enabled: false,
  size: 4,
  color: '#ffffff',
  position: 'outside',
  opacity: 1,
};

export const DEFAULT_DROP_SHADOW: LayerStyleDropShadow = {
  enabled: false,
  color: '#000000',
  opacity: 0.75,
  angle: 120,
  distance: 8,
  blur: 10,
  spread: 0,
};

export const DEFAULT_OUTER_GLOW: LayerStyleOuterGlow = {
  enabled: false,
  color: '#ffe600',
  opacity: 0.75,
  blur: 15,
  spread: 10,
};

/** Layers that can have a border, shadow and glow. */
export function canHaveLayerStyles(layer: LayerItem): boolean {
  return !isFolderLikeLayer(layer) && layer.type !== 'adjustment';
}

const ACTION_BUTTON =
  'w-full py-1 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[10px] text-ui-secondary hover:text-ui-primary transition-colors cursor-pointer';

const Section: React.FC<{
  id: string;
  title: string;
  onReset?: () => void;
  children: React.ReactNode;
}> = ({ id, title, onReset, children }) => {
  const { t } = useI18n();
  return (
    <section
      data-testid={`layer-property-${id}`}
      aria-label={title}
      className="px-2 py-1.5 space-y-1.5 border-t border-ui-subtle"
    >
      <div className="flex items-center justify-between gap-1 min-h-5">
        <h3 className="text-[10.5px] font-medium text-ui-secondary truncate">{title}</h3>
        {onReset && (
          <IconButton
            size="xs"
            onClick={onReset}
            title={t('Reset Category')}
            icon={<RotateCcw className="w-2.5 h-2.5" />}
          />
        )}
      </div>
      {children}
    </section>
  );
};

const ColorRow: React.FC<{ label: string; value: string; onChange: (color: string) => void }> = ({
  label,
  value,
  onChange,
}) => {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    const hex = draft?.trim().replace(/^#?/, '#');
    if (hex && /^#[0-9a-f]{6}$/i.test(hex)) onChange(hex);
    setDraft(null);
  };
  return (
    <div className="flex items-center gap-1 text-[10px]">
      <span className="flex-1 min-w-0 truncate text-ui-muted">{label}</span>
      <input
        type="text"
        aria-label={`${label} #`}
        value={draft ?? value.toUpperCase()}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Enter') commit();
          else if (e.key === 'Escape') setDraft(null);
        }}
        className="w-14 h-4 px-1 bg-ui-input border border-ui-subtle rounded-ui-xs font-ui-mono text-[9.5px] text-ui-primary"
      />
      <input
        type="color"
        aria-label={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="w-5 h-4 bg-transparent cursor-pointer shrink-0"
      />
    </div>
  );
};

/** Sliders of a layer style. Opacity is stored as 0 to 1 and shown in percent. */
const StyleSliders: React.FC<{
  rows: Array<{
    label: string;
    value: number;
    defaultValue: number;
    min?: number;
    max?: number;
    unit?: string;
    onChange: (value: number) => void;
  }>;
}> = ({ rows }) => (
  <>
    {rows.map(({ min = 0, max = 100, unit = 'px', ...row }) => (
      <ScrubSlider key={row.label} size="xs" min={min} max={max} step={1} unit={unit} {...row} />
    ))}
  </>
);

const LayerColorSettings: React.FC<{ layer: LayerItem } & LayerPropertyPanelProps> = ({
  layer,
  onSetLayerColor,
  onSetLayerSubColor,
  onApplyLayerColor,
}) => {
  const { t } = useI18n();
  const [swatches, setSwatches] = useState<LayerTintSwatch[]>(() => loadLayerTintSwatches());
  const mainColor = layer.layerColor || '#1c73c2';
  const subColor = layer.layerSubColor || '#ffffff';

  const storeSwatches = (next: LayerTintSwatch[]) => {
    setSwatches(next);
    saveLayerTintSwatches(next);
  };

  return (
    <div className="space-y-1.5" data-testid="layer-tint-controls">
      <ColorRow
        label={t('Main')}
        value={mainColor}
        onChange={(color) => onSetLayerColor?.(layer.id, color)}
      />
      <ColorRow
        label={t('Sub')}
        value={subColor}
        onChange={(color) => onSetLayerSubColor?.(layer.id, color)}
      />

      {/* Saved pairs of main and sub color */}
      <div className="flex flex-wrap items-center gap-1" data-testid="layer-tint-swatches">
        {swatches.map((swatch) => {
          const isActive = isSameTintSwatchPair(swatch, mainColor, subColor);
          const title = `${t('Main')}: ${swatch.mainColor.toUpperCase()} / ${t('Sub')}: ${swatch.subColor.toUpperCase()}`;
          return (
            <div
              key={swatch.id}
              data-testid={`layer-tint-swatch-${swatch.id}`}
              className={`inline-flex items-center rounded-ui-xs border transition-colors ${
                isActive
                  ? 'border-ui-accent bg-ui-control-hover ring-1 ring-ui-accent/50'
                  : 'border-ui-subtle bg-ui-control hover:border-ui-default'
              }`}
            >
              <button
                type="button"
                data-testid={`layer-tint-swatch-apply-${swatch.id}`}
                title={title}
                aria-label={title}
                aria-pressed={isActive}
                onClick={() => {
                  onSetLayerColor?.(layer.id, swatch.mainColor);
                  onSetLayerSubColor?.(layer.id, swatch.subColor);
                }}
                className="flex items-center pl-1 pr-0.5 py-0.5 cursor-pointer"
              >
                <span
                  className="w-4 h-3.5 rounded-[2px] border border-black/30 shrink-0"
                  style={{
                    background: `linear-gradient(135deg, ${swatch.mainColor} 50%, ${swatch.subColor} 50%)`,
                  }}
                />
              </button>
              <button
                type="button"
                data-testid={`layer-tint-swatch-remove-${swatch.id}`}
                title={t('Remove swatch')}
                aria-label={t('Remove swatch')}
                onClick={() => storeSwatches(removeLayerTintSwatch(swatches, swatch.id))}
                className="px-0.5 py-0.5 text-ui-muted hover:text-ui-danger transition-colors cursor-pointer"
              >
                <X className="w-2.5 h-2.5" />
              </button>
            </div>
          );
        })}
        <IconButton
          size="xs"
          data-testid="layer-tint-add-swatch"
          disabled={swatches.some((s) => isSameTintSwatchPair(s, mainColor, subColor))}
          onClick={() => storeSwatches(addLayerTintSwatch(swatches, mainColor, subColor))}
          title={t('Add current colors as swatch')}
          icon={<Plus className="w-3 h-3" />}
        />
      </div>

      <button type="button" onClick={() => onApplyLayerColor?.(layer.id)} className={ACTION_BUTTON}>
        {t('Apply Tint')}
      </button>
    </div>
  );
};

const ExpressionColorSettings: React.FC<{ layer: LayerItem } & LayerPropertyPanelProps> = ({
  layer,
  onSetLayerExpressionColor,
  onSetLayerMonoThreshold,
  onSetLayerMonoExpressMode,
  onApplyExpressionColor,
}) => {
  const { t, tc } = useI18n();
  const black = layer.monoExpressBlack ?? true;
  const white = layer.monoExpressWhite ?? true;
  return (
    <>
      <SegmentedControl<ExpressionColor>
        size="xs"
        fullWidth
        aria-label={t('Expression Color')}
        value={layer.expressionColor || 'color'}
        onChange={(mode) => onSetLayerExpressionColor?.(layer.id, mode)}
        options={[
          { value: 'color', label: t('Color') },
          { value: 'gray', label: t('Gray') },
          { value: 'monochrome', label: tc('expressionColor', 'Mono') },
        ]}
      />
      {layer.expressionColor === 'monochrome' && (
        <>
          <ScrubSlider
            label={t('Threshold')}
            size="xs"
            min={1}
            max={255}
            step={1}
            defaultValue={128}
            value={layer.monoThreshold ?? 128}
            onChange={(v) => onSetLayerMonoThreshold?.(layer.id, Math.round(v))}
          />
          <div className="flex items-center justify-between gap-1 text-[10px]">
            <span className="text-ui-muted truncate">{t('Express')}</span>
            <div className="flex items-center gap-1">
              <IconButton
                size="xs"
                variant="subtle"
                active={black}
                label={t('Black')}
                onClick={() => onSetLayerMonoExpressMode?.(layer.id, !black, white)}
              />
              <IconButton
                size="xs"
                variant="subtle"
                active={white}
                label={t('White')}
                onClick={() => onSetLayerMonoExpressMode?.(layer.id, black, !white)}
              />
            </div>
          </div>
        </>
      )}
      <button
        type="button"
        onClick={() => onApplyExpressionColor?.(layer.id)}
        className={ACTION_BUTTON}
      >
        {t('Apply Expression Color')}
      </button>
    </>
  );
};

/** Effects of the active layer: one row of switches, below it the settings of those that are on. */
export const LayerPropertyPanel: React.FC<LayerPropertyPanelProps> = React.memo((props) => {
  const {
    layers,
    activeLayerId,
    hasOpenDocument = true,
    onUpdateLayerStyles,
    onToggleTone,
    onSetToneSettings,
    onToggleLayerColor,
    onSetLayerExpressionColor,
  } = props;
  const { t, tc } = useI18n();
  const movingToneLayerId = useToneMoveStore((s) => s.layerId);
  const layer = hasOpenDocument
    ? layers.find((l) => l.id === activeLayerId) || layers[0]
    : undefined;

  const stroke = { ...DEFAULT_STROKE, ...layer?.styles?.stroke };
  const shadow = { ...DEFAULT_DROP_SHADOW, ...layer?.styles?.dropShadow };
  const glow = { ...DEFAULT_OUTER_GLOW, ...layer?.styles?.outerGlow };
  const updateStyles = useCallback(
    (patch: LayerStyles) => {
      if (layer) onUpdateLayerStyles?.(layer.id, { ...layer.styles, ...patch });
    },
    [layer, onUpdateLayerStyles]
  );
  const setStroke = (patch: Partial<LayerStyleStroke>) =>
    updateStyles({ stroke: { ...stroke, ...patch } });
  const setShadow = (patch: Partial<LayerStyleDropShadow>) =>
    updateStyles({ dropShadow: { ...shadow, ...patch } });
  const setGlow = (patch: Partial<LayerStyleOuterGlow>) =>
    updateStyles({ outerGlow: { ...glow, ...patch } });

  if (!layer) {
    return (
      <div
        data-testid="layer-property-panel"
        className="h-full bg-ui-panel p-3 text-center text-[11px] text-ui-muted"
      >
        {t('No canvas open')}
      </div>
    );
  }

  const lockReason = getEffectiveLockReason(layers, layer.id);
  const hasStyles = canHaveLayerStyles(layer);
  const hasEffects = !isFolderLikeLayer(layer);
  const expression = layer.expressionColor || 'color';

  const effects = [
    {
      id: 'border',
      title: t('Border Effect'),
      Icon: Square,
      on: hasStyles && stroke.enabled,
      enabled: hasStyles,
      toggle: () => setStroke({ enabled: !stroke.enabled }),
    },
    {
      id: 'tone',
      title: t('Screentone'),
      Icon: Grip,
      on: hasEffects && Boolean(layer.toneEnabled),
      enabled: hasEffects,
      toggle: () => onToggleTone?.(layer.id),
    },
    {
      id: 'layer-color',
      title: t('Layer Color'),
      Icon: PaintBucket,
      on: hasEffects && Boolean(layer.layerColorEnabled),
      enabled: hasEffects,
      toggle: () => onToggleLayerColor?.(layer.id),
    },
    {
      id: 'expression-color',
      title: t('Expression Color'),
      Icon: Contrast,
      on: hasEffects && expression !== 'color',
      enabled: hasEffects,
      toggle: () =>
        onSetLayerExpressionColor?.(layer.id, expression === 'color' ? 'gray' : 'color'),
    },
    {
      id: 'shadow',
      title: tc('layerStyle', 'Drop Shadow'),
      Icon: SquareStack,
      on: hasStyles && shadow.enabled,
      enabled: hasStyles,
      toggle: () => setShadow({ enabled: !shadow.enabled }),
    },
    {
      id: 'glow',
      title: tc('layerStyle', 'Outer Glow'),
      Icon: Sun,
      on: hasStyles && glow.enabled,
      enabled: hasStyles,
      toggle: () => setGlow({ enabled: !glow.enabled }),
    },
  ];
  const isOn = (id: string) => effects.some((e) => e.id === id && e.on);

  return (
    <div
      data-testid="layer-property-panel"
      className="flex flex-col h-full min-h-0 overflow-hidden bg-ui-panel text-ui-primary text-xs select-none"
    >
      <div
        role="toolbar"
        aria-label={t('Layer Property')}
        className="shrink-0 px-1.5 py-1 flex flex-wrap items-center gap-0.5"
      >
        {effects.map(({ id, title, Icon, on, enabled, toggle }) => (
          <IconButton
            key={id}
            size="sm"
            data-testid={`layer-effect-${id}`}
            active={on}
            disabled={!enabled || Boolean(lockReason)}
            onClick={toggle}
            title={lockReason ? getLockToastMessage(lockReason) : title}
            icon={<Icon className="w-3.5 h-3.5" />}
          />
        ))}
      </div>

      {/* A new layer starts with a fresh swatch list and no half-typed values */}
      <div className="flex-1 min-h-0 overflow-y-auto">
        <div key={layer.id} inert={Boolean(lockReason)} className={lockReason ? 'opacity-50' : ''}>
          {!effects.some((e) => e.on) && (
            <div className="px-2 py-1 text-[10px] text-ui-muted truncate">
              {displayLayerName(layer.name)}
            </div>
          )}

          {isOn('border') && (
            <Section
              id="border"
              title={t('Border Effect')}
              onReset={() => updateStyles({ stroke: { ...DEFAULT_STROKE, enabled: true } })}
            >
              <ColorRow
                label={t('Color')}
                value={stroke.color}
                onChange={(color) => setStroke({ color })}
              />
              <StyleSliders
                rows={[
                  {
                    label: t('Width'),
                    value: stroke.size,
                    defaultValue: DEFAULT_STROKE.size,
                    min: 1,
                    max: MAX_STROKE_SIZE,
                    onChange: (size) => setStroke({ size }),
                  },
                  {
                    label: t('Opacity'),
                    value: Math.round(stroke.opacity * 100),
                    defaultValue: DEFAULT_STROKE.opacity * 100,
                    unit: '%',
                    onChange: (v) => setStroke({ opacity: v / 100 }),
                  },
                ]}
              />
              <SegmentedControl<LayerStyleStroke['position']>
                size="xs"
                fullWidth
                aria-label={t('Position')}
                className="[&_button]:capitalize"
                value={stroke.position}
                onChange={(position) => setStroke({ position })}
                options={(['outside', 'center', 'inside'] as const).map((value) => ({
                  value,
                  label: tc('strokePos', value),
                }))}
              />
            </Section>
          )}

          {isOn('tone') && onSetToneSettings && (
            <Section id="tone" title={t('Screentone')}>
              <ToneSettingsPanel
                value={layer}
                onChange={(patch) => onSetToneSettings(layer.id, patch)}
                onMovePattern={() =>
                  toggleToneMove(layer.id, (toneOffsetX, toneOffsetY, isPreview) =>
                    onSetToneSettings(layer.id, { toneOffsetX, toneOffsetY }, isPreview)
                  )
                }
                isMovingPattern={movingToneLayerId === layer.id}
              />
            </Section>
          )}

          {isOn('layer-color') && (
            <Section id="layer-color" title={t('Layer Color')}>
              <LayerColorSettings {...props} layer={layer} />
            </Section>
          )}

          {isOn('expression-color') && (
            <Section id="expression-color" title={t('Expression Color')}>
              <ExpressionColorSettings {...props} layer={layer} />
            </Section>
          )}

          {isOn('shadow') && (
            <Section
              id="shadow"
              title={tc('layerStyle', 'Drop Shadow')}
              onReset={() => updateStyles({ dropShadow: { ...DEFAULT_DROP_SHADOW, enabled: true } })}
            >
              <ColorRow
                label={t('Color')}
                value={shadow.color}
                onChange={(color) => setShadow({ color })}
              />
              <StyleSliders
                rows={[
                  {
                    label: t('Opacity'),
                    value: Math.round(shadow.opacity * 100),
                    defaultValue: DEFAULT_DROP_SHADOW.opacity * 100,
                    unit: '%',
                    onChange: (v) => setShadow({ opacity: v / 100 }),
                  },
                  {
                    label: t('Angle'),
                    value: shadow.angle,
                    defaultValue: DEFAULT_DROP_SHADOW.angle,
                    max: 360,
                    unit: '°',
                    onChange: (angle) => setShadow({ angle }),
                  },
                  {
                    label: t('Distance'),
                    value: shadow.distance,
                    defaultValue: DEFAULT_DROP_SHADOW.distance,
                    onChange: (distance) => setShadow({ distance }),
                  },
                  {
                    label: t('Spread'),
                    value: shadow.spread,
                    defaultValue: DEFAULT_DROP_SHADOW.spread,
                    unit: '%',
                    onChange: (spread) => setShadow({ spread }),
                  },
                  {
                    label: t('Size (Blur)'),
                    value: shadow.blur,
                    defaultValue: DEFAULT_DROP_SHADOW.blur,
                    onChange: (blur) => setShadow({ blur }),
                  },
                ]}
              />
            </Section>
          )}

          {isOn('glow') && (
            <Section
              id="glow"
              title={tc('layerStyle', 'Outer Glow')}
              onReset={() => updateStyles({ outerGlow: { ...DEFAULT_OUTER_GLOW, enabled: true } })}
            >
              <ColorRow
                label={t('Color')}
                value={glow.color}
                onChange={(color) => setGlow({ color })}
              />
              <StyleSliders
                rows={[
                  {
                    label: t('Opacity'),
                    value: Math.round(glow.opacity * 100),
                    defaultValue: DEFAULT_OUTER_GLOW.opacity * 100,
                    unit: '%',
                    onChange: (v) => setGlow({ opacity: v / 100 }),
                  },
                  {
                    label: t('Spread'),
                    value: glow.spread,
                    defaultValue: DEFAULT_OUTER_GLOW.spread,
                    unit: '%',
                    onChange: (spread) => setGlow({ spread }),
                  },
                  {
                    label: t('Size (Blur)'),
                    value: glow.blur,
                    defaultValue: DEFAULT_OUTER_GLOW.blur,
                    onChange: (blur) => setGlow({ blur }),
                  },
                ]}
              />
            </Section>
          )}
        </div>
      </div>
    </div>
  );
});
LayerPropertyPanel.displayName = 'LayerPropertyPanel';
